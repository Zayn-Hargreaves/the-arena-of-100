// ============================================================
// Auth Service - JWT Authentication
// ============================================================

import { Injectable, UnauthorizedException, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  BOT_GUEST_ID_PREFIX,
  DEFAULT_AVATAR_SEED,
  ErrorCode,
  isValidAvatarSeed,
} from "@arena/shared";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import * as jwt from "jsonwebtoken";
import ms from "ms";
import { nanoid } from "nanoid";
import { Prisma, Role, type User } from "@prisma/client";
import { sanitizeNickname, baseNormalize } from "../../common/moderation";
import crypto from "node:crypto";
import { invalidateLeaderboardCache } from "../rankings/leaderboard-cache.helper";

const FIXED_ADMIN_USERNAME = "admin";

const REJECTED_ADMIN_PASSWORDS: ReadonlySet<string> = new Set([
  "arena100admin",
  "change-me-admin-password",
]);

export function isRejectedAdminPassword(password: string): boolean {
  return REJECTED_ADMIN_PASSWORDS.has(password);
}

function constantTimeCompare(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function generateNonBotGuestSecret(length: number): string {
  let secret = nanoid(length);
  while (secret.startsWith(BOT_GUEST_ID_PREFIX)) {
    secret = nanoid(length);
  }
  return secret;
}

export interface TokenPayload {
  userId: string;
  username: string;
  role: Role;
}

const RESERVED_USERNAMES: ReadonlySet<string> = new Set(["admin"]);

/**
 * `typ` markers separating the two token families. Both are signed with the
 * same secret, so without an explicit type an access token could be replayed
 * as a Daily session token (granting a free speed bonus) and a session token
 * could be replayed as an access token (granting API access).
 */
export const ACCESS_TOKEN_TYP = "access";
export const DAILY_SESSION_TYP = "daily-session";

/** Session-token lifetime. Generous: the Daily Challenge is not a race. */
export const DAILY_SESSION_TTL_SECONDS = 30 * 60;

/**
 * Brief grace window allowing an idempotent retry with a just-rotated refresh
 * token if the client timed out before receiving the new Set-Cookie headers.
 */
export const REFRESH_ROTATION_GRACE_SECONDS = 30;

// Atomically write the grace entry and delete the old refresh token only if
// the old token is still active for the expected user. Prevents both:
// 1. Concurrent rotations from minting two live replacement tokens where grace
//    points to a different token than the one the browser received/logged out.
// 2. A rotation recreating a grace entry after logout(oldRefreshToken) ran.
// KEYS[1] = refresh:<oldRefreshToken>
// KEYS[2] = refresh:grace:<oldRefreshToken>
// KEYS[3] = refresh:<newRefreshToken>
// ARGV[1] = expectedUserId
// ARGV[2] = graceJson (without guestSecret)
// ARGV[3] = graceTtlSeconds
const ROTATE_REFRESH_TOKEN_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current ~= ARGV[1] then
  if current == false and redis.call('GET', KEYS[2]) == ARGV[2] and redis.call('GET', KEYS[3]) == ARGV[1] then
    return 1
  end
  return 0
end
redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3]))
redis.call('DEL', KEYS[1])
return 1
`;

// Atomically delete the presented refresh token, its grace entry, and any
// active replacement refresh token referenced by that grace entry so an
// in-flight grace replay that already read the grace entry cannot validate
// the replacement token and restore auth cookies after logout completes.
// KEYS[1] = refresh:<oldRefreshToken>
// KEYS[2] = refresh:grace:<oldRefreshToken>
// ARGV[1] = fallback refresh key prefix ("refresh:")
// ARGV[2] = fallback grace key prefix ("refresh:grace:")
// ARGV[3] = <oldRefreshToken>
// Derives effective prefixes by stripping ARGV[3] from KEYS[1]/KEYS[2] so
// ioredis keyPrefix namespaces are preserved for subsequent grace reads and
// replacement token deletes.
const LOGOUT_REFRESH_TOKEN_SCRIPT = `
local currentToken = ARGV[3]
local tokenLen = #currentToken
local refreshPrefix = (tokenLen > 0 and string.sub(KEYS[1], -tokenLen) == currentToken)
  and string.sub(KEYS[1], 1, #KEYS[1] - tokenLen)
  or ARGV[1]
local gracePrefix = (tokenLen > 0 and string.sub(KEYS[2], -tokenLen) == currentToken)
  and string.sub(KEYS[2], 1, #KEYS[2] - tokenLen)
  or ARGV[2]
local visited = 0
redis.call('DEL', KEYS[1])
while currentToken and currentToken ~= '' and visited < 5 do
  visited = visited + 1
  local graceKey = (visited == 1) and KEYS[2] or (gracePrefix .. currentToken)
  local graceRaw = redis.call('GET', graceKey)
  redis.call('DEL', graceKey)
  if not graceRaw then
    break
  end
  local ok, parsed = pcall(cjson.decode, graceRaw)
  if not ok or type(parsed) ~= 'table' or type(parsed.refreshToken) ~= 'string' or parsed.refreshToken == '' then
    break
  end
  local nextToken = parsed.refreshToken
  redis.call('DEL', refreshPrefix .. nextToken)
  currentToken = nextToken
end
return 1
`;

function normalizeReservedUsername(value: string): string {
  return baseNormalize(value);
}

export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  guestSecret?: string;
  user: {
    id: string;
    username: string;
    role: Role;
  };
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly jwtSecret: string;
  private readonly jwtExpiresIn: string;
  private readonly accessTokenTtlSeconds: number;
  private readonly refreshExpiresIn: number; // seconds

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configService: ConfigService,
  ) {
    this.jwtSecret = this.configService.get<string>(
      "JWT_SECRET",
      "arena-100-secret-key",
    );
    this.jwtExpiresIn = this.configService.get<string>("JWT_EXPIRES_IN", "24h");
    this.accessTokenTtlSeconds = this.parseExpiresInToSeconds(
      this.jwtExpiresIn,
    );
    this.refreshExpiresIn = this.configService.get<number>(
      "REFRESH_EXPIRES_IN",
      604800,
    ); // 7 days
  }

  // Guest Login (no password, username + optional persistent guest secret + optional avatar)
  async guestLogin(
    username: string,
    guestSecret?: string,
    avatar?: string,
  ): Promise<AuthResult> {
    const safeUsername = sanitizeNickname(username);
    if (safeUsername === null) {
      throw new UnauthorizedException("Invalid guest username");
    }
    if (RESERVED_USERNAMES.has(normalizeReservedUsername(safeUsername))) {
      throw new UnauthorizedException("Cannot use reserved username");
    }

    let user = await this.prisma.user.findUnique({
      where: { username: safeUsername },
    });

    let isNewUser = false;
    if (!user) {
      ({ user, isNewUser } = await this.createNewGuestUser(
        safeUsername,
        avatar,
      ));
    }

    if (user?.role !== Role.GUEST || user.isBot) {
      throw new UnauthorizedException("Cannot use reserved username");
    }

    if (!isNewUser) {
      user = await this.verifyAndSyncExistingGuest(user, guestSecret, avatar);
    }

    const tokens = await this.generateTokens(user.id, user.username, user.role);
    return {
      ...tokens,
      guestSecret: user.guestId ?? undefined,
    };
  }

  private async createNewGuestUser(
    safeUsername: string,
    avatar?: string,
  ): Promise<{ user: User | null; isNewUser: boolean }> {
    // Always server-generate guest secrets — never accept client-chosen values.
    const assignedGuestSecret = generateNonBotGuestSecret(24);
    const chosenAvatar =
      avatar && isValidAvatarSeed(avatar) ? avatar : DEFAULT_AVATAR_SEED;

    try {
      const user = await this.prisma.user.create({
        data: {
          username: safeUsername,
          guestId: assignedGuestSecret,
          avatar: chosenAvatar,
          role: Role.GUEST, // Always create new users as GUEST
        },
      });
      this.logger.log(
        `New guest user created: ${safeUsername} with role ${user.role}`,
      );
      return { user, isNewUser: true };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const user = await this.prisma.user.findUnique({
          where: { username: safeUsername },
        });
        return { user, isNewUser: false };
      }
      throw error;
    }
  }

  private async verifyAndSyncExistingGuest(
    user: User,
    guestSecret?: string,
    avatar?: string,
  ): Promise<User> {
    // Existing user: require matching guest secret. Legacy rows without
    // guestId cannot be claimed (would allow account takeover).
    if (!user.guestId) {
      throw new UnauthorizedException({
        code: ErrorCode.USERNAME_TAKEN,
        message: ErrorCode.USERNAME_TAKEN,
      });
    }
    const trimmedSecret = guestSecret?.trim();
    if (!trimmedSecret || !constantTimeCompare(user.guestId, trimmedSecret)) {
      throw new UnauthorizedException({
        code: ErrorCode.USERNAME_TAKEN,
        message: ErrorCode.USERNAME_TAKEN,
      });
    }

    if (avatar && isValidAvatarSeed(avatar) && user.avatar !== avatar) {
      const updatedUser = await this.prisma.user.update({
        where: { id: user.id },
        data: { avatar },
      });
      await this.invalidateLeaderboardCache();
      return updatedUser;
    }

    return user;
  }

  private async invalidateLeaderboardCache(): Promise<void> {
    await invalidateLeaderboardCache(this.redis, this.logger);
  }

  // Admin Login — fixed identity "admin" only; never promote arbitrary users.
  async adminLogin(password: string): Promise<AuthResult> {
    const adminPassword = this.configService.get<string>("ADMIN_PASSWORD");
    const nodeEnv = this.configService.get<string>("NODE_ENV");

    if (!adminPassword || adminPassword.length < 12) {
      this.logger.error(
        "ADMIN_PASSWORD is missing or shorter than 12 characters",
      );
      throw new UnauthorizedException("Invalid admin credentials");
    }

    // Reject well-known defaults outside local development.
    if (
      nodeEnv !== "development" &&
      nodeEnv !== "test" &&
      isRejectedAdminPassword(adminPassword)
    ) {
      this.logger.error("ADMIN_PASSWORD must not use the default value");
      throw new UnauthorizedException("Invalid admin credentials");
    }

    if (!password || !constantTimeCompare(password, adminPassword)) {
      throw new UnauthorizedException("Invalid admin credentials");
    }

    let adminUser = await this.prisma.user.findUnique({
      where: { username: FIXED_ADMIN_USERNAME },
    });

    if (!adminUser) {
      try {
        adminUser = await this.prisma.user.create({
          data: {
            username: FIXED_ADMIN_USERNAME,
            guestId: generateNonBotGuestSecret(12),
            role: Role.ADMIN,
          },
        });
        this.logger.log(`Created admin user: ${FIXED_ADMIN_USERNAME}`);
      } catch (error: unknown) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          adminUser = await this.prisma.user.findUnique({
            where: { username: FIXED_ADMIN_USERNAME },
          });
        } else {
          throw error;
        }
      }
    }

    if (adminUser?.role !== Role.ADMIN || adminUser.isBot) {
      // Never promote a non-admin account that happens to be named "admin".
      throw new UnauthorizedException("Invalid admin credentials");
    }

    return this.generateTokens(
      adminUser.id,
      adminUser.username,
      adminUser.role,
    );
  }

  private signAccessToken(
    userId: string,
    username: string,
    role: Role,
  ): string {
    const payload: TokenPayload = { userId, username, role };

    return jwt.sign({ ...payload, typ: ACCESS_TOKEN_TYP }, this.jwtSecret, {
      expiresIn: this.accessTokenTtlSeconds,
    } as jwt.SignOptions);
  }

  // Generate JWT tokens
  private async generateTokens(
    userId: string,
    username: string,
    role: Role,
  ): Promise<AuthResult> {
    const accessToken = this.signAccessToken(userId, username, role);

    const refreshToken = nanoid(64);

    // Store refresh token in Redis
    await this.redis.set(
      `refresh:${refreshToken}`,
      userId,
      this.refreshExpiresIn,
    );

    return {
      accessToken,
      refreshToken,
      user: { id: userId, username, role },
    };
  }

  /**
   * Verifies an access token.
   *
   * Rejects any token carrying a foreign `typ` (notably a Daily session
   * token), but deliberately ACCEPTS a token with no `typ` at all: access
   * tokens live for 24h, so refusing untyped ones would sign out every
   * session already in flight when this deploys and break live socket
   * handshakes. The marker can be made mandatory once one full token TTL has
   * elapsed since rollout.
   */
  verifyToken(token: string): TokenPayload {
    let decoded: TokenPayload & { typ?: string };

    try {
      decoded = jwt.verify(token, this.jwtSecret) as TokenPayload & {
        typ?: string;
      };
    } catch {
      throw new UnauthorizedException("Invalid or expired token");
    }

    if (decoded?.typ !== undefined && decoded.typ !== ACCESS_TOKEN_TYP) {
      throw new UnauthorizedException("Not an access token");
    }

    // A token that verifies but carries no identity is unusable downstream:
    // callers read `.userId` straight off it. Two of the three call sites do
    // not re-check, so the guarantee belongs here.
    if (
      typeof decoded?.userId !== "string" ||
      decoded.userId.length === 0 ||
      typeof decoded?.username !== "string"
    ) {
      throw new UnauthorizedException("Invalid token payload");
    }

    return decoded;
  }

  /**
   * Signs a Daily Challenge session token.
   *
   * `startedAtMs` is the authoritative session start, pinned by the caller so
   * it survives token reissuance — re-fetching the questions mints a new token
   * but must NOT reset the clock, or the speed bonus would be free. `iat` is
   * deliberately not used for timing for exactly that reason.
   */
  signDailySession(claims: {
    sub: string;
    dateKey: string;
    dailyQuestionId: string;
    startedAtMs: number | null;
  }): string {
    return jwt.sign({ ...claims, typ: DAILY_SESSION_TYP }, this.jwtSecret, {
      expiresIn: DAILY_SESSION_TTL_SECONDS,
    });
  }

  /** Verifies a Daily session token and rejects tokens of any other type. */
  verifyDailySession(token: string): {
    sub: string;
    dateKey: string;
    dailyQuestionId: string;
    startedAtMs: number | null;
    iat: number;
  } {
    let decoded: {
      typ?: string;
      sub?: string;
      dateKey?: string;
      dailyQuestionId?: string;
      startedAtMs?: number | null;
      iat?: number;
    };

    // Normalised exactly as verifyToken does: jwt throws JsonWebTokenError /
    // TokenExpiredError, which would otherwise escape as a raw library error
    // while every other failure below leaves here as UnauthorizedException.
    try {
      decoded = jwt.verify(token, this.jwtSecret) as typeof decoded;
    } catch {
      throw new UnauthorizedException("Invalid or expired daily session token");
    }

    if (decoded?.typ !== DAILY_SESSION_TYP) {
      throw new UnauthorizedException("Not a daily session token");
    }

    // `startedAtMs` is what the speed bonus is measured from. A missing or
    // non-numeric claim would survive the cast below and be read downstream as
    // if it were a real pin, so it is rejected here rather than trusted.
    // Explicit `null` stays legal: that is how an unpinnable session (anonymous
    // fetch, or the session store being down) forfeits the bonus.
    if (
      decoded.startedAtMs !== null &&
      !Number.isFinite(decoded.startedAtMs as number)
    ) {
      throw new UnauthorizedException("Invalid daily session payload");
    }

    return decoded as {
      sub: string;
      dateKey: string;
      dailyQuestionId: string;
      startedAtMs: number | null;
      iat: number;
    };
  }

  private refreshTokenKey(token: string): string {
    return `refresh:${token}`;
  }

  private refreshGraceKey(token: string): string {
    return `refresh:grace:${token}`;
  }

  private async resolveGraceRefresh(
    oldRefreshToken: string,
  ): Promise<AuthResult | null> {
    const raw = await this.redis.get(this.refreshGraceKey(oldRefreshToken));
    if (!raw) {
      return null;
    }

    let cached: AuthResult;
    try {
      cached = JSON.parse(raw) as AuthResult;
    } catch {
      return null;
    }

    if (
      !cached?.refreshToken ||
      !cached?.accessToken ||
      !cached?.user?.id ||
      typeof cached.user.username !== "string" ||
      !cached.user.role
    ) {
      return null;
    }

    // Only reuse the cached rotation result while the new token is still active.
    const activeUserId = await this.redis.get(
      this.refreshTokenKey(cached.refreshToken),
    );
    if (activeUserId !== cached.user.id) {
      return null;
    }

    // Never return or re-issue long-lived guestSecret on a grace replay.
    const safeCached: AuthResult = {
      accessToken: cached.accessToken,
      refreshToken: cached.refreshToken,
      user: cached.user,
    };

    return this.ensureFreshAccessToken(safeCached);
  }

  private ensureFreshAccessToken(auth: AuthResult): AuthResult {
    try {
      const decoded = this.verifyToken(auth.accessToken);
      if (
        decoded.userId === auth.user.id &&
        decoded.username === auth.user.username &&
        decoded.role === auth.user.role
      ) {
        return auth;
      }
    } catch {
      // Access token expired or invalid; reissue below while keeping the
      // active replacement refresh token (and caller-owned guestSecret).
    }

    return {
      ...auth,
      accessToken: this.signAccessToken(
        auth.user.id,
        auth.user.username,
        auth.user.role,
      ),
    };
  }

  // Refresh token
  async refreshAccessToken(refreshToken: string): Promise<AuthResult> {
    const userId = await this.redis.get(this.refreshTokenKey(refreshToken));

    if (!userId) {
      const graceResult = await this.resolveGraceRefresh(refreshToken);
      if (graceResult) {
        return graceResult;
      }
      throw new UnauthorizedException("Invalid refresh token");
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new UnauthorizedException("User not found");
    }

    const tokens = await this.generateTokens(user.id, user.username, user.role);
    const result: AuthResult = {
      ...tokens,
      guestSecret:
        user.role === Role.GUEST ? (user.guestId ?? undefined) : undefined,
    };
    // Omit long-lived guestSecret from the grace entry stored in Redis so a
    // grace replay cannot re-issue the 30-day guest cookie (and Redis exposure
    // does not leak guest login secrets).
    const graceEntry: AuthResult = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: tokens.user,
    };

    let rotated: unknown;
    try {
      rotated = await this.redis.eval(
        ROTATE_REFRESH_TOKEN_SCRIPT,
        [
          this.refreshTokenKey(refreshToken),
          this.refreshGraceKey(refreshToken),
          this.refreshTokenKey(tokens.refreshToken),
        ],
        [
          userId,
          JSON.stringify(graceEntry),
          String(REFRESH_ROTATION_GRACE_SECONDS),
        ],
      );
    } catch (error) {
      // A timeout or dropped reply does not prove the Lua script aborted.
      // Only delete our replacement token when we can confirm grace does not
      // already point to it; if grace points to our token, the rotation won.
      // If another concurrent rotation won CAS, return its valid grace result
      // (matching the CAS-returned-0 branch below).
      let confirmedNotCommitted = false;
      let winningGraceResult: AuthResult | null = null;
      try {
        const graceResult = await this.resolveGraceRefresh(refreshToken);
        if (graceResult?.refreshToken === tokens.refreshToken) {
          return { ...result, accessToken: graceResult.accessToken };
        }
        winningGraceResult = graceResult;
        confirmedNotCommitted = true;
      } catch {
        // Leave the replacement token intact if we cannot verify grace state.
      }
      if (confirmedNotCommitted) {
        await this.redis
          .del(this.refreshTokenKey(tokens.refreshToken))
          .catch(() => undefined);
      }
      if (winningGraceResult) {
        // Re-verify the winning replacement token is still active after the
        // loser-token delete so a logout(refreshToken) completing in that
        // window cannot cause us to re-issue cookies for a revoked token.
        const stillActiveUserId = await this.redis.get(
          this.refreshTokenKey(winningGraceResult.refreshToken),
        );
        if (stillActiveUserId !== winningGraceResult.user.id) {
          throw new UnauthorizedException("Invalid refresh token");
        }
        return this.ensureFreshAccessToken(winningGraceResult);
      }
      throw error;
    }

    if (Number(rotated) !== 1) {
      // Check grace before deleting our replacement token so we never delete
      // a token that already won CAS before a retry/resend returned 0.
      const graceResult = await this.resolveGraceRefresh(refreshToken);
      if (graceResult?.refreshToken === tokens.refreshToken) {
        return { ...result, accessToken: graceResult.accessToken };
      }
      await this.redis
        .del(this.refreshTokenKey(tokens.refreshToken))
        .catch(() => undefined);
      if (graceResult) {
        const stillActiveUserId = await this.redis.get(
          this.refreshTokenKey(graceResult.refreshToken),
        );
        if (stillActiveUserId !== graceResult.user.id) {
          throw new UnauthorizedException("Invalid refresh token");
        }
        return this.ensureFreshAccessToken(graceResult);
      }
      throw new UnauthorizedException("Invalid refresh token");
    }

    return this.ensureFreshAccessToken(result);
  }

  // Logout
  async logout(refreshToken: string): Promise<void> {
    await this.redis.eval(
      LOGOUT_REFRESH_TOKEN_SCRIPT,
      [this.refreshTokenKey(refreshToken), this.refreshGraceKey(refreshToken)],
      ["refresh:", "refresh:grace:", refreshToken],
    );
  }

  getRefreshTokenTtlSeconds(): number {
    return this.refreshExpiresIn;
  }

  getAccessTokenTtlSeconds(): number {
    return this.accessTokenTtlSeconds;
  }

  private parseExpiresInToSeconds(value: string): number {
    const trimmed = value.trim();

    // Handle pure numbers as seconds (backward compatibility)
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric;
    }

    // Use ms package to parse the time duration. ms throws on empty strings
    // and may return undefined for unrecognized formats.
    let milliseconds: number | string | undefined;
    try {
      milliseconds = ms(trimmed as ms.StringValue);
    } catch {
      return 24 * 60 * 60;
    }

    // Convert milliseconds to seconds and ensure it's a finite positive number
    if (
      typeof milliseconds === "number" &&
      Number.isFinite(milliseconds) &&
      milliseconds > 0
    ) {
      return Math.max(1, Math.ceil(milliseconds / 1000));
    }

    // Fallback to 24 hours (24 * 60 * 60 seconds) on invalid input
    return 24 * 60 * 60;
  }
}
