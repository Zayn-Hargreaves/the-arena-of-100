import { ConfigService } from "@nestjs/config";
import * as jwt from "jsonwebtoken";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { UnauthorizedException } from "@nestjs/common";
import {
  AuthService,
  ACCESS_TOKEN_TYP,
  DAILY_SESSION_TYP,
  isRejectedAdminPassword,
} from "./auth.service";
import { AuthController } from "./auth.controller";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { Prisma, Role } from "@prisma/client";
import Redis from "ioredis";
import { luaEval } from "../redis/redis.core";

const nanoidMock = vi.hoisted(() => ({
  impl: null as null | ((size?: number) => string),
}));

vi.mock("nanoid", async (importOriginal) => {
  const actual = await importOriginal<typeof import("nanoid")>();
  return {
    ...actual,
    nanoid: (size?: number) =>
      nanoidMock.impl ? nanoidMock.impl(size) : actual.nanoid(size),
  };
});

const EXPECTED_REJECTED_ADMIN_PASSWORDS = [
  "arena100admin",
  "change-me-admin-password",
] as const;

type ServiceInternals = {
  parseExpiresInToSeconds: (value: string) => number;
  generateTokens: (
    userId: string,
    username: string,
    role: Role,
  ) => Promise<{
    accessToken: string;
    refreshToken: string;
    user: { id: string; username: string; role: Role };
  }>;
};

function buildService(jwtExpiresIn: string): AuthService {
  const configValues: Record<string, string | number> = {
    NODE_ENV: "test",
    JWT_SECRET: "test-secret",
    JWT_EXPIRES_IN: jwtExpiresIn,
    REFRESH_EXPIRES_IN: 604800,
  };

  const configService = {
    get: vi.fn((key: string, fallback?: string | number) => {
      return key in configValues ? configValues[key] : fallback;
    }),
  } as unknown as ConfigService;

  const prismaService = {} as PrismaService;
  const redisService = {
    set: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    del: vi.fn().mockResolvedValue(undefined),
    eval: vi.fn().mockResolvedValue(1),
  } as unknown as RedisService;

  return new AuthService(prismaService, redisService, configService);
}

function getParse(service: AuthService) {
  return (service as unknown as ServiceInternals).parseExpiresInToSeconds;
}

describe("AuthService.parseExpiresInToSeconds", () => {
  it("treats a numeric string as seconds (backward compatibility)", () => {
    const service = buildService("3600");
    expect(getParse(service)("3600")).toBe(3600);
  });

  it("parses duration strings via ms and converts to seconds", () => {
    const service = buildService("24h");
    expect(getParse(service)("24h")).toBe(86400);
  });

  it("trims surrounding whitespace before parsing", () => {
    const service = buildService("24h");
    expect(getParse(service)("  30m  ")).toBe(1800);
  });

  it("falls back to 24 hours when the value is invalid", () => {
    const service = buildService("invalid");
    expect(getParse(service)("invalid")).toBe(86400);
  });

  it("falls back to 24 hours on empty string", () => {
    const service = buildService("");
    expect(getParse(service)("")).toBe(86400);
  });

  it("falls back to 24 hours on non-positive numeric input", () => {
    const service = buildService("0");
    expect(getParse(service)("0")).toBe(86400);
  });

  it("clamps sub-second durations to at least 1 second so JWT expiresIn is never 0", () => {
    const service = buildService("500ms");
    expect(getParse(service)("500ms")).toBe(1);
  });
});

describe("AuthService.getAccessTokenTtlSeconds", () => {
  it("returns the parsed number of seconds, never null", () => {
    const numeric = buildService("3600");
    expect(numeric.getAccessTokenTtlSeconds()).toBe(3600);
    expect(numeric.getAccessTokenTtlSeconds()).not.toBeNull();

    const duration = buildService("15m");
    expect(duration.getAccessTokenTtlSeconds()).toBe(900);

    const invalid = buildService("not-a-duration");
    expect(invalid.getAccessTokenTtlSeconds()).toBe(86400);
  });
});

describe("AuthService JWT expiration unit alignment", () => {
  it("issues a JWT whose exp equals iat + ttl seconds for numeric JWT_EXPIRES_IN", () => {
    const service = buildService("3600");
    const accessTtl = service.getAccessTokenTtlSeconds();

    const token = jwt.sign(
      { userId: "u1", username: "p1", role: "GUEST" },
      "test-secret",
      { expiresIn: accessTtl },
    );

    const decoded = jwt.verify(token, "test-secret") as {
      iat: number;
      exp: number;
    };

    expect(decoded.exp - decoded.iat).toBe(3600);
  });

  it("issues a JWT whose exp equals iat + ttl seconds for duration JWT_EXPIRES_IN", () => {
    const service = buildService("1h");
    const accessTtl = service.getAccessTokenTtlSeconds();

    const token = jwt.sign(
      { userId: "u1", username: "p1", role: "GUEST" },
      "test-secret",
      { expiresIn: accessTtl },
    );

    const decoded = jwt.verify(token, "test-secret") as {
      iat: number;
      exp: number;
    };

    expect(decoded.exp - decoded.iat).toBe(3600);
  });
});

describe("AuthService.guestLogin", () => {
  function buildServiceWithPrisma() {
    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "24h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;
    const prismaService = {
      user: {
        findUnique: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
    } as unknown as PrismaService;
    const redisService = {
      set: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(null),
      del: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as RedisService;
    const service = new AuthService(prismaService, redisService, configService);
    return { service, prisma: prismaService, redis: redisService };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a new user with role GUEST and guestSecret when username does not exist", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockResolvedValueOnce({
      id: "u-1",
      username: "guest_player",
      guestId: "generated-secret-12345",
      role: Role.GUEST,
    } as never);

    const result = await service.guestLogin("guest_player");

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { username: "guest_player" },
    });
    expect(prisma.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        username: "guest_player",
        role: Role.GUEST,
        guestId: expect.any(String),
      }),
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(result.user).toEqual({
      id: "u-1",
      username: "guest_player",
      role: Role.GUEST,
    });
    expect(result.guestSecret).toBe("generated-secret-12345");
    expect(result.accessToken).toBeTruthy();
    expect(result.refreshToken).toBeTruthy();
  });

  it("sanitizes profanity before creating a guest user", async () => {
    const { service, prisma } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockResolvedValueOnce({
      id: "u-1",
      username: "bad****",
      guestId: "gid",
      role: Role.GUEST,
    } as never);

    const result = await service.guestLogin("badshit");

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { username: "bad****" },
    });
    expect(prisma.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ username: "bad****" }),
    });
    expect(result.user.username).toBe("bad****");
  });

  it("re-reads an existing guest user when create hits a unique race with matching secret", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    const raceError = Object.assign(
      Object.create(Prisma.PrismaClientKnownRequestError.prototype),
      { code: "P2002" },
    );
    vi.mocked(prisma.user.findUnique)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "u-existing",
        username: "regular_user",
        guestId: "gid-123456",
        role: Role.GUEST,
      } as never);
    vi.mocked(prisma.user.create).mockRejectedValueOnce(raceError as never);

    const result = await service.guestLogin("regular_user", "gid-123456");

    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(2);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(result.user.role).toBe(Role.GUEST);
    expect(result.guestSecret).toBe("gid-123456");
  });

  it("returns existing guest user when guestSecret matches", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-existing",
      username: "regular_user",
      guestId: "gid-123456",
      role: Role.GUEST,
    } as never);

    const result = await service.guestLogin("regular_user", "gid-123456");

    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(result.user.role).toBe(Role.GUEST);
    expect(result.guestSecret).toBe("gid-123456");
  });

  it("rejects login when username is taken and guestSecret does not match", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-existing",
      username: "regular_user",
      guestId: "real-secret-123456",
      role: Role.GUEST,
    } as never);

    await expect(
      service.guestLogin("regular_user", "wrong-secret-654321"),
    ).rejects.toThrow("USERNAME_TAKEN");

    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("rejects login when username is taken and guestSecret is omitted", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-existing",
      username: "regular_user",
      guestId: "real-secret-123456",
      role: Role.GUEST,
    } as never);

    await expect(service.guestLogin("regular_user")).rejects.toThrow(
      "USERNAME_TAKEN",
    );

    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("rejects legacy guest user without guestId (no claim/backfill)", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-legacy",
      username: "legacy_user",
      guestId: null,
      role: Role.GUEST,
    } as never);

    await expect(
      service.guestLogin("legacy_user", "any-secret-12345"),
    ).rejects.toThrow(UnauthorizedException);

    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("ignores client-supplied guestSecret when creating a new user", async () => {
    const { service, prisma } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockImplementation((async ({
      data,
    }: Prisma.UserCreateArgs) => {
      return {
        id: "u-1",
        username: "new_player",
        guestId: data.guestId ?? null,
        role: Role.GUEST,
      } as never;
    }) as never);

    const result = await service.guestLogin(
      "new_player",
      "client-chosen-secret",
    );

    expect(prisma.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        username: "new_player",
        guestId: expect.not.stringMatching(/^client-chosen-secret$/),
      }),
    });
    expect(result.guestSecret).toBeTruthy();
    expect(result.guestSecret).not.toBe("client-chosen-secret");
  });

  it("updates avatar and invalidates leaderboard cache for existing user with valid new avatar", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-existing",
      username: "regular_user",
      guestId: "gid-123456",
      role: Role.GUEST,
      avatar: "dario",
    } as never);
    vi.mocked(prisma.user.update).mockResolvedValueOnce({
      id: "u-existing",
      username: "regular_user",
      guestId: "gid-123456",
      role: Role.GUEST,
      avatar: "dentist",
    } as never);

    const result = await service.guestLogin(
      "regular_user",
      "gid-123456",
      "dentist",
    );

    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "u-existing" },
      data: { avatar: "dentist" },
    });
    expect(redis.del).toHaveBeenCalled();
    expect(result.user.role).toBe(Role.GUEST);
  });

  it("rejects existing non-guest users from guest login", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-existing",
      username: "regular_user",
      guestId: "gid",
      role: Role.ADMIN,
    } as never);

    await expect(service.guestLogin("regular_user")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("rejects a unique race when the raced user is missing", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    const raceError = Object.assign(
      Object.create(Prisma.PrismaClientKnownRequestError.prototype),
      { code: "P2002" },
    );
    vi.mocked(prisma.user.findUnique)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockRejectedValueOnce(raceError as never);

    await expect(service.guestLogin("regular_user")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(2);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("rethrows non-unique create errors", async () => {
    const { service, prisma, redis } = buildServiceWithPrisma();
    const error = new Error("database unavailable");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockRejectedValueOnce(error as never);

    await expect(service.guestLogin("regular_user")).rejects.toThrow(error);
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("rejects reserved usernames before user lookup", async () => {
    const inputs = [
      "admin",
      "ad-min",
      "a d m i n",
      "a*dmin",
      "ａｄｍｉｎ",
      "ＡＤＭＩＮ",
      "ádmin",
    ];

    for (const username of inputs) {
      const { service, prisma } = buildServiceWithPrisma();

      await expect(service.guestLogin(username)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    }
  });

  it("rejects fully filtered guest usernames before user lookup", async () => {
    const { service, prisma } = buildServiceWithPrisma();

    await expect(service.guestLogin("!!!")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it("rejects login attempts for bot accounts (isBot=true)", async () => {
    const { service, prisma } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "bot-1",
      username: "Bot_Pro_99",
      guestId: "bot_secret_123",
      isBot: true,
      role: Role.GUEST,
    } as never);

    await expect(
      service.guestLogin("Bot_Pro_99", "bot_secret_123"),
    ).rejects.toThrow(UnauthorizedException);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("retries guest secret generation when nanoid emits a bot-prefixed secret", async () => {
    const { service, prisma } = buildServiceWithPrisma();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockImplementation(async ({ data }: any) => ({
      id: "guest-non-bot",
      username: data.username,
      guestId: data.guestId,
      isBot: false,
      role: Role.GUEST,
    }));
    const calls: string[] = [];
    nanoidMock.impl = () => {
      const next = calls.length === 0 ? "bot_collision_123" : "safe_secret_456";
      calls.push(next);
      return next;
    };
    try {
      const result = await service.guestLogin("FreshPlayer");
      expect(calls.slice(0, 2)).toEqual([
        "bot_collision_123",
        "safe_secret_456",
      ]);
      expect(result.guestSecret).toBe("safe_secret_456");
    } finally {
      nanoidMock.impl = null;
    }
  });
});

describe("AuthService.verifyToken", () => {
  function buildServiceForVerify() {
    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "1h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;
    return new AuthService(
      {} as PrismaService,
      {} as RedisService,
      configService,
    );
  }

  // Signed WITHOUT a `typ` claim on purpose: access tokens live for 24h, so
  // rejecting untyped ones would sign out every session already in flight at
  // deploy time. This is the backward-compatibility guarantee documented on
  // verifyToken — do not "tighten" it into a rejection until one full token
  // TTL has elapsed since the typ marker shipped.
  it("returns the decoded payload when the token is valid", () => {
    const service = buildServiceForVerify();
    const token = jwt.sign(
      { userId: "u-1", username: "p1", role: Role.GUEST },
      "test-secret",
      { expiresIn: 60 },
    );
    const payload = service.verifyToken(token);
    expect(payload).toMatchObject({
      userId: "u-1",
      username: "p1",
      role: Role.GUEST,
    });
  });

  // ---- token-type separation ----
  it("accepts a token carrying the access typ marker", () => {
    const service = buildServiceForVerify();
    const token = jwt.sign(
      {
        userId: "u-1",
        username: "p1",
        role: Role.GUEST,
        typ: ACCESS_TOKEN_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );

    expect(service.verifyToken(token)).toMatchObject({ userId: "u-1" });
  });

  it("rejects a daily session token replayed as an access token", () => {
    const service = buildServiceForVerify();
    // Same secret, different purpose — only `typ` tells them apart.
    const sessionToken = jwt.sign(
      {
        sub: "u-1",
        dateKey: "2026-08-09",
        dailyQuestionId: "dq-1",
        typ: DAILY_SESSION_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );

    expect(() => service.verifyToken(sessionToken)).toThrow(
      UnauthorizedException,
    );
  });

  it("rejects a verifying token whose payload carries no identity", () => {
    const service = buildServiceForVerify();
    // Signed correctly, but unusable: callers read `.userId` straight off it.
    const token = jwt.sign({ role: Role.GUEST }, "test-secret", {
      expiresIn: 60,
    });

    expect(() => service.verifyToken(token)).toThrow(UnauthorizedException);
  });

  it("rejects an access token replayed as a daily session token", () => {
    const service = buildServiceForVerify();
    const accessToken = jwt.sign(
      {
        userId: "u-1",
        username: "p1",
        role: Role.GUEST,
        typ: ACCESS_TOKEN_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );

    expect(() => service.verifyDailySession(accessToken)).toThrow(
      UnauthorizedException,
    );
  });

  it("round-trips a daily session token with its pinned start", () => {
    const service = buildServiceForVerify();
    const token = service.signDailySession({
      sub: "u-1",
      dateKey: "2026-08-09",
      dailyQuestionId: "dq-1",
      startedAtMs: 1_700_000_000_000,
    });

    expect(service.verifyDailySession(token)).toMatchObject({
      sub: "u-1",
      dailyQuestionId: "dq-1",
      startedAtMs: 1_700_000_000_000,
    });
  });

  it("round-trips an unpinned (null) start", () => {
    const service = buildServiceForVerify();
    // Anonymous fetches and session-store outages both mint a null pin; it is
    // a legitimate value meaning "no speed bonus", not a malformed claim.
    const token = service.signDailySession({
      sub: "anon",
      dateKey: "2026-08-09",
      dailyQuestionId: "dq-1",
      startedAtMs: null,
    });

    expect(service.verifyDailySession(token)).toMatchObject({
      sub: "anon",
      startedAtMs: null,
    });
  });

  it("rejects a daily session token carrying no pinned start", () => {
    const service = buildServiceForVerify();
    // Hand-rolled: signDailySession cannot produce this, and jwt.sign drops
    // `undefined`, so an absent claim and an explicitly-undefined one are the
    // same token on the wire.
    const token = jwt.sign(
      {
        sub: "u-1",
        dateKey: "2026-08-09",
        dailyQuestionId: "dq-1",
        typ: DAILY_SESSION_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );

    expect(() => service.verifyDailySession(token)).toThrow(
      UnauthorizedException,
    );
  });

  it("rejects a daily session token whose pinned start is a string", () => {
    const service = buildServiceForVerify();
    // A stringified pin would pass the cast and then be compared numerically
    // downstream, so it must not verify.
    const token = jwt.sign(
      {
        sub: "u-1",
        dateKey: "2026-08-09",
        dailyQuestionId: "dq-1",
        startedAtMs: "1700000000000",
        typ: DAILY_SESSION_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );

    expect(() => service.verifyDailySession(token)).toThrow(
      UnauthorizedException,
    );
  });

  it("throws UnauthorizedException for an invalid token", () => {
    const service = buildServiceForVerify();
    expect(() => service.verifyToken("not-a-real-token")).toThrow(
      UnauthorizedException,
    );
  });
});

describe("AuthService.refreshAccessToken", () => {
  function buildServiceForRefresh(jwtExpiresIn = "1h") {
    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return jwtExpiresIn;
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;
    const prismaService = {
      user: { findUnique: vi.fn() },
    } as unknown as PrismaService;
    const redisService = {
      set: vi.fn().mockResolvedValue(undefined),
      get: vi.fn(),
      del: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as RedisService;
    const service = new AuthService(prismaService, redisService, configService);
    return { service, prisma: prismaService, redis: redisService };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rotates the refresh token and returns new tokens for a valid user", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    vi.mocked(redis.get).mockResolvedValueOnce("u-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);

    const result = await service.refreshAccessToken("old-refresh");

    const createCall = vi.mocked(redis.eval).mock.calls[0];
    expect(createCall?.[1]).toEqual([
      `refresh:${result.refreshToken}`,
      `refresh:family:${result.refreshToken}`,
    ]);
    const familyId = createCall?.[2]?.[1];
    expect(typeof familyId).toBe("string");
    expect(familyId).toBeTruthy();

    const expectedGraceEntry = {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      user: result.user,
      familyId,
    };
    expect(redis.eval).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("redis.call('SET', KEYS[2]"),
      [
        "refresh:old-refresh",
        "refresh:grace:old-refresh",
        `refresh:${result.refreshToken}`,
        "refresh:family:old-refresh",
        `refresh:family:${result.refreshToken}`,
      ],
      [
        "u-1",
        JSON.stringify(expectedGraceEntry),
        "30",
        familyId,
        "604800",
        "old-refresh",
        "refresh:",
      ],
    );
    expect(result.user.id).toBe("u-1");
    expect(result.accessToken).toBeTruthy();
    expect(result.refreshToken).toBeTruthy();
    expect(result.guestSecret).toBe("gid");
  });

  it("registers ROTATE_REFRESH_TOKEN_SCRIPT via defineCommand and calls the generated command", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const rotateCmd = vi.fn().mockResolvedValueOnce(1);
    const client: Record<string, unknown> = {
      defineCommand: vi.fn((name: string) => {
        client[name] = rotateCmd;
      }),
    };
    (redis as unknown as { getClient: ReturnType<typeof vi.fn> }).getClient = vi
      .fn()
      .mockReturnValue(client);
    vi.mocked(redis.get).mockResolvedValueOnce("u-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);

    const result = await service.refreshAccessToken("old-refresh");

    expect(client.defineCommand).toHaveBeenCalledWith(
      "rotateRefreshToken",
      expect.objectContaining({ numberOfKeys: 5 }),
    );
    expect(rotateCmd).toHaveBeenCalledWith(
      "refresh:old-refresh",
      "refresh:grace:old-refresh",
      `refresh:${result.refreshToken}`,
      "refresh:family:old-refresh",
      `refresh:family:${result.refreshToken}`,
      "u-1",
      expect.any(String),
      "30",
      expect.any(String),
      "604800",
      "old-refresh",
      "refresh:",
    );
    // Only CREATE_REFRESH_TOKEN_SCRIPT uses redis.eval; rotation goes through defineCommand.
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it("falls back to redis.eval when defineCommand does not attach rotateRefreshToken", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const noopClient: Record<string, unknown> = {
      defineCommand: vi.fn(),
    };
    (redis as unknown as { getClient: ReturnType<typeof vi.fn> }).getClient = vi
      .fn()
      .mockReturnValue(noopClient);
    vi.mocked(redis.get).mockResolvedValueOnce("u-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);

    const result = await service.refreshAccessToken("old-refresh");

    expect(noopClient.defineCommand).toHaveBeenCalledWith(
      "rotateRefreshToken",
      expect.objectContaining({ numberOfKeys: 5 }),
    );
    // Both rotation and CREATE_REFRESH_TOKEN_SCRIPT fall back to redis.eval.
    expect(redis.eval).toHaveBeenCalledTimes(2);
    expect(result.refreshToken).toBeTruthy();
  });

  it("omits guestSecret on refresh for non-GUEST users", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    vi.mocked(redis.get).mockResolvedValueOnce("admin-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "admin-1",
      username: "admin",
      guestId: "should-not-leak",
      role: Role.ADMIN,
    } as never);

    const result = await service.refreshAccessToken("admin-refresh");

    expect(result.guestSecret).toBeUndefined();
  });

  it("returns the cached rotated token pair during the grace window while active", async () => {
    const { service, redis, prisma } = buildServiceForRefresh();
    const validAccessToken = jwt.sign(
      {
        userId: "u-1",
        username: "p1",
        role: Role.GUEST,
        typ: ACCESS_TOKEN_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );
    const cachedResult = {
      accessToken: validAccessToken,
      refreshToken: "new-refresh",
      guestSecret: "gid",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    };
    vi.mocked(redis.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(JSON.stringify(cachedResult))
      .mockResolvedValueOnce("u-1");

    const result = await service.refreshAccessToken("old-refresh");

    expect(result).toEqual({
      accessToken: validAccessToken,
      refreshToken: "new-refresh",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    });
    expect(result.guestSecret).toBeUndefined();
    expect(redis.del).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it("reissues a fresh access token when the cached grace access token has expired while keeping the active refresh token", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T00:00:00.000Z"));

    const { service, redis, prisma } = buildServiceForRefresh("1s");
    vi.mocked(redis.get).mockResolvedValueOnce("u-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);

    const initial = await service.refreshAccessToken("old-refresh");
    const gracePayload = vi.mocked(redis.eval).mock.calls[1]?.[2]?.[1];
    expect(gracePayload).toBeTruthy();
    expect(JSON.parse(gracePayload as string)).not.toHaveProperty(
      "guestSecret",
    );

    vi.clearAllMocks();
    vi.advanceTimersByTime(2000);

    expect(() => service.verifyToken(initial.accessToken)).toThrow(
      UnauthorizedException,
    );

    vi.mocked(redis.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(gracePayload as string)
      .mockResolvedValueOnce("u-1")
      .mockResolvedValueOnce(null);

    const retried = await service.refreshAccessToken("old-refresh");

    expect(retried.refreshToken).toBe(initial.refreshToken);
    expect(retried.guestSecret).toBeUndefined();
    expect(retried.user).toEqual(initial.user);
    expect(retried.accessToken).not.toBe(initial.accessToken);
    expect(service.verifyToken(retried.accessToken)).toMatchObject({
      userId: "u-1",
      username: "p1",
      role: Role.GUEST,
    });
    expect(redis.del).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it("rejects grace replay when the rotated refresh token is no longer active", async () => {
    const { service, redis } = buildServiceForRefresh();
    const cachedResult = {
      accessToken: "new-access",
      refreshToken: "new-refresh",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    };
    vi.mocked(redis.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(JSON.stringify(cachedResult))
      .mockResolvedValueOnce(null);

    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("keeps the old refresh token valid when writing the grace entry fails", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    vi.mocked(redis.get).mockResolvedValueOnce("u-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("redis unavailable"));

    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      "redis unavailable",
    );

    expect(redis.del).not.toHaveBeenCalledWith("refresh:old-refresh");
    const newTokenKey = vi.mocked(redis.eval).mock.calls[0]?.[1]?.[0];
    const newFamilyKey = vi.mocked(redis.eval).mock.calls[0]?.[1]?.[1];
    expect(redis.del).toHaveBeenCalledWith(newTokenKey);
    expect(redis.del).toHaveBeenCalledWith(newFamilyKey);
  });

  it("keeps the committed replacement token when redis.eval times out after grace was written", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const store = new Map<string, string>([["refresh:old-refresh", "u-1"]]);
    vi.mocked(redis.get).mockImplementation(
      async (key: string) => store.get(key) ?? null,
    );
    vi.mocked(redis.del).mockImplementation(async (key: string) => {
      store.delete(key);
      return 1;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockImplementationOnce(async (_script, keys, args) => {
        store.set(keys[0], args[0]);
        store.set(keys[1], args[1]);
        return 1;
      })
      .mockImplementationOnce(async (_script, keys, args) => {
        // Simulate server committing CAS before client commandTimeout fires.
        store.set(keys[1], args[1]);
        store.delete(keys[0]);
        throw new Error("Command timed out");
      });

    const result = await service.refreshAccessToken("old-refresh");

    expect(store.get(`refresh:${result.refreshToken}`)).toBe("u-1");
    expect(store.has("refresh:old-refresh")).toBe(false);
    expect(redis.del).not.toHaveBeenCalledWith(
      `refresh:${result.refreshToken}`,
    );
  });

  it("returns the reissued accessToken from resolveGraceRefresh when redis.eval times out after a short-TTL token expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T09:00:00Z"));
    const { service, prisma, redis } = buildServiceForRefresh("1");
    const store = new Map<string, string>([["refresh:old-refresh", "u-1"]]);
    let initialAccessToken = "";

    vi.mocked(redis.get).mockImplementation(
      async (key: string) => store.get(key) ?? null,
    );
    vi.mocked(redis.del).mockImplementation(async (key: string) => {
      store.delete(key);
      return 1;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockImplementationOnce(async (_script, keys, args) => {
        store.set(keys[0], args[0]);
        store.set(keys[1], args[1]);
        return 1;
      })
      .mockImplementationOnce(async (_script, keys, args) => {
        const parsed = JSON.parse(args[1]) as { accessToken: string };
        initialAccessToken = parsed.accessToken;
        // Simulate CAS committing before a 5s Redis timeout fires.
        store.set(keys[1], args[1]);
        store.delete(keys[0]);
        vi.advanceTimersByTime(5_000);
        throw new Error("Command timed out");
      });

    const result = await service.refreshAccessToken("old-refresh");

    expect(result.accessToken).not.toBe(initialAccessToken);
    expect(() => jwt.verify(initialAccessToken, "test-secret")).toThrow();
    expect(jwt.verify(result.accessToken, "test-secret")).toMatchObject({
      userId: "u-1",
      username: "p1",
      role: Role.GUEST,
      typ: ACCESS_TOKEN_TYP,
    });
    expect(result.guestSecret).toBe("gid");
    expect(store.get(`refresh:${result.refreshToken}`)).toBe("u-1");
    expect(redis.del).not.toHaveBeenCalledWith(
      `refresh:${result.refreshToken}`,
    );
  });

  it("returns the reissued accessToken from resolveGraceRefresh when CAS returns 0 after our own replacement won and the short-TTL token expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T09:00:00Z"));
    const { service, prisma, redis } = buildServiceForRefresh("1");
    const store = new Map<string, string>([["refresh:old-refresh", "u-1"]]);
    let initialAccessToken = "";

    vi.mocked(redis.get).mockImplementation(
      async (key: string) => store.get(key) ?? null,
    );
    vi.mocked(redis.del).mockImplementation(async (key: string) => {
      store.delete(key);
      return 1;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockImplementationOnce(async (_script, keys, args) => {
        store.set(keys[0], args[0]);
        store.set(keys[1], args[1]);
        return 1;
      })
      .mockImplementationOnce(async (_script, keys, args) => {
        const parsed = JSON.parse(args[1]) as { accessToken: string };
        initialAccessToken = parsed.accessToken;
        // Simulate our own replacement winning CAS and a retry returning 0 after expiry.
        store.set(keys[1], args[1]);
        store.delete(keys[0]);
        vi.advanceTimersByTime(5_000);
        return 0;
      });

    const result = await service.refreshAccessToken("old-refresh");

    expect(result.accessToken).not.toBe(initialAccessToken);
    expect(() => jwt.verify(initialAccessToken, "test-secret")).toThrow();
    expect(jwt.verify(result.accessToken, "test-secret")).toMatchObject({
      userId: "u-1",
      username: "p1",
      role: Role.GUEST,
      typ: ACCESS_TOKEN_TYP,
    });
    expect(result.guestSecret).toBe("gid");
    expect(store.get(`refresh:${result.refreshToken}`)).toBe("u-1");
    expect(redis.del).not.toHaveBeenCalledWith(
      `refresh:${result.refreshToken}`,
    );
  });

  it("returns null from resolveGraceRefresh on corrupted JSON or incomplete grace payload", async () => {
    const { service, redis } = buildServiceForRefresh();
    vi.mocked(redis.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("{not-valid-json");
    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      UnauthorizedException,
    );

    vi.mocked(redis.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        JSON.stringify({ accessToken: "tok", user: { id: "u-1" } }),
      );
    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("throws UnauthorizedException when redis.eval throws and the winning grace token is revoked before returning", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const store = new Map<string, string>([
      ["refresh:old-refresh", "u-1"],
      ["refresh:winner-token", "u-1"],
    ]);
    const winnerGrace = JSON.stringify({
      accessToken: "winner-access",
      refreshToken: "winner-token",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    });
    let winnerChecks = 0;

    vi.mocked(redis.get).mockImplementation(async (key: string) => {
      if (key === "refresh:winner-token") {
        winnerChecks += 1;
        // Active during resolveGraceRefresh, revoked by logout before post-delete re-check.
        return winnerChecks === 1 ? "u-1" : null;
      }
      return store.get(key) ?? null;
    });
    vi.mocked(redis.set).mockImplementation(
      async (key: string, value: string) => {
        store.set(key, value);
      },
    );
    vi.mocked(redis.del).mockImplementation(async (key: string) => {
      store.delete(key);
      return 1;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockResolvedValueOnce(1)
      .mockImplementationOnce(async (_script, keys) => {
        store.set(keys[1], winnerGrace);
        store.delete(keys[0]);
        throw new Error("Command timed out");
      });

    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(winnerChecks).toBe(2);
  });

  it("leaves the replacement token intact and rethrows when resolveGraceRefresh fails after redis.eval throws", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const store = new Map<string, string>([["refresh:old-refresh", "u-1"]]);
    vi.mocked(redis.get).mockImplementation(async (key: string) => {
      if (key === "refresh:grace:old-refresh") {
        throw new Error("grace lookup unavailable");
      }
      return store.get(key) ?? null;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("Command timed out"));

    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      "Command timed out",
    );
    expect(redis.del).not.toHaveBeenCalled();
  });

  it("throws UnauthorizedException when CAS returns 0 and either the winning grace token is revoked or no grace entry exists", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const store = new Map<string, string>([
      ["refresh:old-refresh", "u-1"],
      ["refresh:winner-token", "u-1"],
    ]);
    const winnerGrace = JSON.stringify({
      accessToken: "winner-access",
      refreshToken: "winner-token",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    });
    let winnerChecks = 0;

    vi.mocked(redis.get).mockImplementation(async (key: string) => {
      if (key === "refresh:winner-token") {
        winnerChecks += 1;
        return winnerChecks === 1 ? "u-1" : null;
      }
      return store.get(key) ?? null;
    });
    vi.mocked(redis.del).mockImplementation(async (key: string) => {
      store.delete(key);
      return 1;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockResolvedValueOnce(1)
      .mockImplementationOnce(async (_script, keys) => {
        store.set(keys[1], winnerGrace);
        store.delete(keys[0]);
        return 0;
      });

    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(winnerChecks).toBe(2);

    // No grace entry at all when CAS returns 0
    store.clear();
    store.set("refresh:old-refresh", "u-1");
    vi.mocked(redis.eval).mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("reissues accessToken when a Lua resend returns 1 after a short-TTL token expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T09:00:00Z"));
    const { service, prisma, redis } = buildServiceForRefresh("1");
    const store = new Map<string, string>([["refresh:old-refresh", "u-1"]]);
    let initialAccessToken = "";

    vi.mocked(redis.get).mockImplementation(
      async (key: string) => store.get(key) ?? null,
    );
    vi.mocked(redis.del).mockImplementation(async (key: string) => {
      store.delete(key);
      return 1;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockImplementationOnce(async (_script, keys, args) => {
        store.set(keys[0], args[0]);
        store.set(keys[1], args[1]);
        return 1;
      })
      .mockImplementationOnce(async (_script, keys, args) => {
        const parsed = JSON.parse(args[1]) as { accessToken: string };
        initialAccessToken = parsed.accessToken;
        // Simulate idempotent Lua resend returning 1 after the original JWT expired.
        store.set(keys[1], args[1]);
        store.delete(keys[0]);
        vi.advanceTimersByTime(5_000);
        return 1;
      });

    const result = await service.refreshAccessToken("old-refresh");

    expect(result.accessToken).not.toBe(initialAccessToken);
    expect(() => jwt.verify(initialAccessToken, "test-secret")).toThrow();
    expect(jwt.verify(result.accessToken, "test-secret")).toMatchObject({
      userId: "u-1",
      username: "p1",
      role: Role.GUEST,
      typ: ACCESS_TOKEN_TYP,
    });
    expect(result.guestSecret).toBe("gid");
    expect(store.get(`refresh:${result.refreshToken}`)).toBe("u-1");
    expect(redis.del).not.toHaveBeenCalledWith(
      `refresh:${result.refreshToken}`,
    );
  });

  it("discards orphaned replacement and returns the winning grace token when a concurrent rotation wins CAS", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const winnerAccess = jwt.sign(
      {
        userId: "u-1",
        username: "p1",
        role: Role.GUEST,
        typ: ACCESS_TOKEN_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );
    const winnerGrace = {
      accessToken: winnerAccess,
      refreshToken: "winner-refresh",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    };

    vi.mocked(redis.get)
      .mockResolvedValueOnce("u-1")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(JSON.stringify(winnerGrace))
      .mockResolvedValueOnce("u-1")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("u-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval).mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    const result = await service.refreshAccessToken("old-refresh");

    const loserTokenKey = vi.mocked(redis.eval).mock.calls[0]?.[1]?.[0];
    const loserFamilyKey = vi.mocked(redis.eval).mock.calls[0]?.[1]?.[1];
    expect(redis.del).toHaveBeenCalledWith(loserTokenKey);
    expect(redis.del).toHaveBeenCalledWith(loserFamilyKey);
    expect(result).toEqual(winnerGrace);
    expect(result.guestSecret).toBeUndefined();
  });

  it("rejects with UnauthorizedException when logout revokes the winning grace token while deleting the losing replacement", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const winnerAccess = jwt.sign(
      {
        userId: "u-1",
        username: "p1",
        role: Role.GUEST,
        typ: ACCESS_TOKEN_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );
    const winnerGrace = {
      accessToken: winnerAccess,
      refreshToken: "winner-refresh",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    };
    const store = new Map<string, string>([
      ["refresh:old-refresh", "u-1"],
      ["refresh:grace:old-refresh", JSON.stringify(winnerGrace)],
      ["refresh:winner-refresh", "u-1"],
    ]);

    vi.mocked(redis.get).mockImplementation(
      async (key: string) => store.get(key) ?? null,
    );
    vi.mocked(redis.del).mockImplementation(async (key: string) => {
      store.delete(key);
      // Simulate logout(old-refresh) completing during the loser-token delete.
      store.delete("refresh:old-refresh");
      store.delete("refresh:grace:old-refresh");
      store.delete("refresh:winner-refresh");
      return 1;
    });
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("Command timed out"));

    await expect(service.refreshAccessToken("old-refresh")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(store.has("refresh:winner-refresh")).toBe(false);
  });

  it("returns the winning grace result when redis.eval throws and another rotation won CAS", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    const winnerAccess = jwt.sign(
      {
        userId: "u-1",
        username: "p1",
        role: Role.GUEST,
        typ: ACCESS_TOKEN_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );
    const winnerGrace = {
      accessToken: winnerAccess,
      refreshToken: "winner-refresh",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
    };

    vi.mocked(redis.get)
      .mockResolvedValueOnce("u-1")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(JSON.stringify(winnerGrace))
      .mockResolvedValueOnce("u-1")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("u-1");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-1",
      username: "p1",
      guestId: "gid",
      role: Role.GUEST,
    } as never);
    vi.mocked(redis.eval)
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("Command timed out"));

    const result = await service.refreshAccessToken("old-refresh");

    const loserTokenKey = vi.mocked(redis.eval).mock.calls[0]?.[1]?.[0];
    const loserFamilyKey = vi.mocked(redis.eval).mock.calls[0]?.[1]?.[1];
    expect(redis.del).toHaveBeenCalledWith(loserTokenKey);
    expect(redis.del).toHaveBeenCalledWith(loserFamilyKey);
    expect(result).toEqual(winnerGrace);
    expect(result.guestSecret).toBeUndefined();
  });

  it.each([
    {
      label: "redis.eval throws",
      setupEval: (evalMock: ReturnType<typeof vi.fn>) =>
        evalMock
          .mockResolvedValueOnce(1)
          .mockRejectedValueOnce(new Error("Command timed out")),
    },
    {
      label: "redis.eval returns 0",
      setupEval: (evalMock: ReturnType<typeof vi.fn>) =>
        evalMock.mockResolvedValueOnce(1).mockResolvedValueOnce(0),
    },
  ])(
    "reissues an expired winning grace accessToken before returning on the CAS loser path ($label)",
    async ({ setupEval }) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
        const { service, prisma, redis } = buildServiceForRefresh("1s");
        const winnerAccess = jwt.sign(
          {
            userId: "u-1",
            username: "p1",
            role: Role.GUEST,
            typ: ACCESS_TOKEN_TYP,
          },
          "test-secret",
          { expiresIn: "1s" },
        );
        const winnerGrace = {
          accessToken: winnerAccess,
          refreshToken: "winner-refresh",
          user: { id: "u-1", username: "p1", role: Role.GUEST },
        };

        vi.mocked(redis.get)
          .mockResolvedValueOnce("u-1")
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(JSON.stringify(winnerGrace))
          .mockResolvedValueOnce("u-1")
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce("u-1");
        vi.mocked(redis.del).mockImplementationOnce(async () => {
          // Advance past the 1s JWT TTL between resolveGraceRefresh and return.
          vi.advanceTimersByTime(2000);
          return 1;
        });
        vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
          id: "u-1",
          username: "p1",
          guestId: "gid",
          role: Role.GUEST,
        } as never);
        setupEval(vi.mocked(redis.eval));

        const result = await service.refreshAccessToken("old-refresh");

        expect(result.refreshToken).toBe("winner-refresh");
        expect(result.accessToken).not.toBe(winnerAccess);
        expect(jwt.verify(result.accessToken, "test-secret")).toMatchObject({
          userId: "u-1",
          username: "p1",
          role: Role.GUEST,
          typ: ACCESS_TOKEN_TYP,
        });
        expect(result.guestSecret).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("rejects refresh and grace replay when the session family is revoked", async () => {
    const { service, prisma, redis } = buildServiceForRefresh();
    // Active token whose family is revoked
    vi.mocked(redis.get)
      .mockResolvedValueOnce("u-1")
      .mockResolvedValueOnce("fam-revoked")
      .mockResolvedValueOnce("1");

    await expect(service.refreshAccessToken("tok-in-fam")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.user.findUnique).not.toHaveBeenCalled();

    // Grace replay whose family is revoked even though replacement token key exists
    const graceEntry = JSON.stringify({
      accessToken: "jwt-access",
      refreshToken: "next-tok",
      user: { id: "u-1", username: "p1", role: Role.GUEST },
      familyId: "fam-revoked",
    });
    vi.mocked(redis.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(graceEntry)
      .mockResolvedValueOnce("u-1")
      .mockResolvedValueOnce("1");

    await expect(service.refreshAccessToken("mid-tok")).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("throws UnauthorizedException when the refresh token is unknown", async () => {
    const { service, redis, prisma } = buildServiceForRefresh();
    vi.mocked(redis.get)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    await expect(service.refreshAccessToken("bad")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it("throws UnauthorizedException when the user no longer exists", async () => {
    const { service, redis, prisma } = buildServiceForRefresh();
    vi.mocked(redis.get).mockResolvedValueOnce("u-gone");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);

    await expect(service.refreshAccessToken("orphan")).rejects.toThrow(
      UnauthorizedException,
    );
  });
});

describe("AuthService.logout", () => {
  it("rejects delimiter-bearing refresh tokens before touching Redis in logout and refreshAccessToken", async () => {
    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "1h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;
    const redis = {
      get: vi.fn(),
      del: vi.fn(),
      eval: vi.fn(),
    } as unknown as RedisService;
    const service = new AuthService({} as PrismaService, redis, configService);

    await service.logout("family:tail-token");
    await service.logout("family:revoked:fam-1");
    await expect(
      service.refreshAccessToken("family:tail-token"),
    ).rejects.toThrow(UnauthorizedException);

    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("deletes the refresh token from Redis", async () => {
    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "1h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;
    const redis = {
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as RedisService;
    const service = new AuthService({} as PrismaService, redis, configService);

    await service.logout("rt-xyz");

    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("cjson.decode"),
      ["refresh:rt-xyz", "refresh:grace:rt-xyz"],
      ["refresh:", "refresh:grace:", "rt-xyz", "604800"],
    );
  });

  it("derives keyPrefix-safe prefixes from KEYS[1] and KEYS[2] in the logout Lua script", async () => {
    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "1h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;
    const redis = {
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as RedisService;
    const service = new AuthService({} as PrismaService, redis, configService);

    await service.logout("rt-prefixed");

    const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0];
    expect(keys).toEqual(["refresh:rt-prefixed", "refresh:grace:rt-prefixed"]);
    expect(args).toEqual([
      "refresh:",
      "refresh:grace:",
      "rt-prefixed",
      "604800",
    ]);
    expect(script).toContain("string.sub(KEYS[1], -tokenLen) == currentToken");
    expect(script).toContain("string.sub(KEYS[2], -tokenLen) == currentToken");
    expect(script).toContain("local familyPrefix = refreshPrefix .. 'family:'");
    expect(script).toContain(
      "local revokedPrefix = refreshPrefix .. 'family:revoked:'",
    );
    expect(script).toContain("local seen = {}");
    expect(script).toContain("gracePrefix .. currentToken");
    expect(script).toContain("refreshPrefix .. nextToken");
    expect(script).not.toContain("ARGV[1] .. nextToken");
    expect(script).not.toContain("ARGV[2] .. currentToken");
  });
});

describe("AuthService.getRefreshTokenTtlSeconds", () => {
  it("returns the configured refresh TTL in seconds", () => {
    const service = buildService("1h");
    expect(service.getRefreshTokenTtlSeconds()).toBe(604800);
  });
});

describe("AuthService.adminLogin", () => {
  function buildAdminService(config: Record<string, string | number> = {}) {
    const configValues: Record<string, string | number> = {
      JWT_SECRET: "test-secret-that-is-at-least-32-chars",
      JWT_EXPIRES_IN: "1h",
      REFRESH_EXPIRES_IN: 604800,
      NODE_ENV: "test",
      ADMIN_PASSWORD: "strong-admin-password",
      ...config,
    };
    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        return key in configValues ? configValues[key] : fallback;
      }),
    } as unknown as ConfigService;
    const prismaService = {
      user: {
        findUnique: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
    } as unknown as PrismaService;
    const redisService = {
      set: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(null),
      del: vi.fn().mockResolvedValue(undefined),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as RedisService;
    return {
      service: new AuthService(prismaService, redisService, configService),
      prisma: prismaService,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates the fixed admin user when missing", async () => {
    const { service, prisma } = buildAdminService();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockResolvedValueOnce({
      id: "admin-1",
      username: "admin",
      guestId: "gid",
      role: Role.ADMIN,
    } as never);

    const result = await service.adminLogin("strong-admin-password");

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { username: "admin" },
    });
    expect(prisma.user.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        username: "admin",
        role: Role.ADMIN,
      }),
    });
    expect(result.user.role).toBe(Role.ADMIN);
    expect(result.user.username).toBe("admin");
  });

  it("never promotes a non-admin user named admin", async () => {
    const { service, prisma } = buildAdminService();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "u-guest",
      username: "admin",
      guestId: "gid",
      role: Role.GUEST,
    } as never);

    await expect(service.adminLogin("strong-admin-password")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("rejects wrong password", async () => {
    const { service, prisma } = buildAdminService();
    await expect(service.adminLogin("wrong")).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it("rejects missing or short ADMIN_PASSWORD (< 12 chars)", async () => {
    const { service: serviceEmpty } = buildAdminService({ ADMIN_PASSWORD: "" });
    await expect(serviceEmpty.adminLogin("anything")).rejects.toThrow(
      UnauthorizedException,
    );

    const { service: serviceShort } = buildAdminService({
      ADMIN_PASSWORD: "short-pass",
    });
    await expect(serviceShort.adminLogin("short-pass")).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("logs in successfully when admin user already exists without creating user", async () => {
    const { service, prisma } = buildAdminService();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce({
      id: "admin-existing",
      username: "admin",
      guestId: "gid",
      role: Role.ADMIN,
    } as never);

    const result = await service.adminLogin("strong-admin-password");

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { username: "admin" },
    });
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(result.user.id).toBe("admin-existing");
    expect(result.user.role).toBe(Role.ADMIN);
    expect(result.user.username).toBe("admin");
  });

  it("contains all expected rejected admin passwords in the denylist", () => {
    for (const password of EXPECTED_REJECTED_ADMIN_PASSWORDS) {
      expect(isRejectedAdminPassword(password)).toBe(true);
    }
    expect(isRejectedAdminPassword("a-secure-custom-admin-password-1234")).toBe(
      false,
    );
  });

  it("rejects default password outside development/test", async () => {
    for (const password of EXPECTED_REJECTED_ADMIN_PASSWORDS) {
      const { service } = buildAdminService({
        NODE_ENV: "production",
        ADMIN_PASSWORD: password,
      });
      await expect(service.adminLogin(password)).rejects.toThrow(
        UnauthorizedException,
      );
    }
  });

  it("handles Prisma P2002 on admin create and re-reads the existing admin user", async () => {
    const { service, prisma } = buildAdminService();
    const p2002Error = Object.assign(
      Object.create(Prisma.PrismaClientKnownRequestError.prototype),
      { code: "P2002" },
    );
    vi.mocked(prisma.user.findUnique)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "admin-created-in-race",
        username: "admin",
        guestId: "gid",
        role: Role.ADMIN,
      } as never);
    vi.mocked(prisma.user.create).mockRejectedValueOnce(p2002Error as never);

    const result = await service.adminLogin("strong-admin-password");

    expect(prisma.user.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.user.create).toHaveBeenCalled();
    expect(result.user.id).toBe("admin-created-in-race");
    expect(result.user.role).toBe(Role.ADMIN);
  });

  it("rethrows unexpected non-P2002 errors during admin user creation", async () => {
    const { service, prisma } = buildAdminService();
    const dbError = new Error("connection lost");
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    vi.mocked(prisma.user.create).mockRejectedValueOnce(dbError);

    await expect(service.adminLogin("strong-admin-password")).rejects.toThrow(
      "connection lost",
    );
  });

  it("rejects default password when NODE_ENV is unset or unconfigured", async () => {
    for (const password of EXPECTED_REJECTED_ADMIN_PASSWORDS) {
      const { service } = buildAdminService({
        NODE_ENV: undefined as unknown as string,
        ADMIN_PASSWORD: password,
      });
      await expect(service.adminLogin(password)).rejects.toThrow(
        UnauthorizedException,
      );
    }
  });
});

describe("AuthService.generateTokens", () => {
  it("issues a signed access token and stores the refresh token in Redis", async () => {
    const service = buildService("1h");
    const redis = (
      service as unknown as {
        redis: { eval: ReturnType<typeof vi.fn> };
      }
    ).redis;

    const internal = (
      service as unknown as ServiceInternals
    ).generateTokens.bind(service) as ServiceInternals["generateTokens"];

    const result = await internal("u-1", "p1", Role.GUEST);

    expect(redis.eval).toHaveBeenCalledTimes(1);
    const evalCall = vi.mocked(redis.eval).mock.calls[0];
    expect(evalCall[1][0]).toMatch(/^refresh:/);
    expect(evalCall[1][1]).toMatch(/^refresh:family:/);
    expect(evalCall[2][0]).toBe("u-1");
    expect(evalCall[2][1]).toBeTruthy();
    expect(evalCall[2][2]).toBe("604800");
    expect(result.user).toEqual({
      id: "u-1",
      username: "p1",
      role: Role.GUEST,
    });
    expect(result.accessToken).toBeTruthy();
    expect(result.refreshToken).toBeTruthy();

    const decoded = jwt.verify(result.accessToken, "test-secret") as {
      userId: string;
      username: string;
      role: Role;
    };
    expect(decoded).toMatchObject({
      userId: "u-1",
      username: "p1",
      role: Role.GUEST,
    });
  });
});

describe("AuthService.verifyDailySession", () => {
  it("throws UnauthorizedException when the JWT is invalid or expired", () => {
    const service = buildService("1h");

    expect(() => service.verifyDailySession("not-a-valid-jwt")).toThrow(
      UnauthorizedException,
    );
  });
});

describe("AuthService.refreshAccessToken (real Redis Lua CAS)", () => {
  let client: Redis | null = null;
  let redisAvailable = false;
  let prefix = "";
  const createdKeys = new Set<string>();

  beforeEach(async () => {
    prefix = `test:auth-lua:${Date.now()}:${Math.random().toString(36).slice(2)}:`;
    createdKeys.clear();
    const url = process.env.REDIS_URL || "redis://127.0.0.1:6379";
    client = new Redis(url, {
      keyPrefix: prefix,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      commandTimeout: 2000,
    });
    try {
      await client.connect();
      await client.ping();
      redisAvailable = true;
    } catch {
      redisAvailable = false;
    }
  });

  afterEach(async () => {
    if (client) {
      if (redisAvailable && createdKeys.size > 0) {
        await client.del(...createdKeys).catch(() => undefined);
      }
      client.disconnect();
      client = null;
    }
  });

  function buildRealRedisAuthService(
    findUniqueMock: ReturnType<typeof vi.fn>,
  ): { service: AuthService; redis: RedisService } {
    const activeClient = client!;
    const redisService = {
      get: async (key: string) => activeClient.get(key),
      set: async (key: string, value: string, ttl?: number) => {
        createdKeys.add(key);
        if (ttl) {
          await activeClient.set(key, value, "EX", ttl);
        } else {
          await activeClient.set(key, value);
        }
      },
      del: async (key: string) => {
        await activeClient.del(key);
      },
      eval: async (script: string, keys: string[], args: string[]) => {
        keys.forEach((k) => createdKeys.add(k));
        return luaEval(activeClient, script, keys, args);
      },
    } as unknown as RedisService;

    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "1h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;

    const prismaService = {
      user: { findUnique: findUniqueMock },
    } as unknown as PrismaService;

    return {
      service: new AuthService(prismaService, redisService, configService),
      redis: redisService,
    };
  }

  it("executes real Lua CAS for two concurrent rotations on r0 so both receive the same replacement and only one stays active", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const r0 = "r0-concurrent";
    createdKeys.add(`refresh:${r0}`);
    createdKeys.add(`refresh:grace:${r0}`);
    await client.set(`refresh:${r0}`, "u-1", "EX", 60);

    let arrived = 0;
    let releaseBoth!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    const findUnique = vi.fn().mockImplementation(async () => {
      arrived += 1;
      if (arrived === 2) {
        releaseBoth();
      }
      await barrier;
      return {
        id: "u-1",
        username: "p1",
        guestId: "secret-gid",
        role: Role.GUEST,
      };
    });

    const { service } = buildRealRedisAuthService(findUnique);

    const [res1, res2] = await Promise.all([
      service.refreshAccessToken(r0),
      service.refreshAccessToken(r0),
    ]);

    expect(res1.refreshToken).toBe(res2.refreshToken);
    const secrets = [res1.guestSecret, res2.guestSecret].sort();
    expect(secrets).toEqual(["secret-gid", undefined]);

    expect(await client.get(`refresh:${r0}`)).toBeNull();
    const graceRaw = await client.get(`refresh:grace:${r0}`);
    expect(graceRaw).toBeTruthy();
    expect(JSON.parse(graceRaw as string)).not.toHaveProperty("guestSecret");

    const activeReplacementKeys: string[] = [];
    for (const key of createdKeys) {
      if (
        key.startsWith("refresh:") &&
        !key.startsWith("refresh:grace:") &&
        !key.startsWith("refresh:family:")
      ) {
        if ((await client.get(key)) !== null) {
          activeReplacementKeys.push(key);
        }
      }
    }
    expect(activeReplacementKeys).toEqual([`refresh:${res1.refreshToken}`]);
  });

  it("prevents real Lua CAS from recreating a grace entry when logout(r0) commits before CAS", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const r0 = "r0-logout-race";
    createdKeys.add(`refresh:${r0}`);
    createdKeys.add(`refresh:grace:${r0}`);
    await client.set(`refresh:${r0}`, "u-1", "EX", 60);

    let releaseLookup!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const findUnique = vi.fn().mockImplementation(async () => {
      await gate;
      return {
        id: "u-1",
        username: "p1",
        guestId: "secret-gid",
        role: Role.GUEST,
      };
    });

    const { service } = buildRealRedisAuthService(findUnique);

    const refreshPromise = service.refreshAccessToken(r0);
    await vi.waitFor(() => expect(findUnique).toHaveBeenCalledTimes(1));

    await service.logout(r0);
    releaseLookup();

    await expect(refreshPromise).rejects.toThrow(UnauthorizedException);
    expect(await client.get(`refresh:${r0}`)).toBeNull();
    expect(await client.get(`refresh:grace:${r0}`)).toBeNull();

    for (const key of createdKeys) {
      expect(await client.get(key)).toBeNull();
    }

    await expect(service.refreshAccessToken(r0)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("rejects an in-flight grace replay via real Lua logout script when logout(r0) completes after reading grace", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const r0 = "r0-real-grace-logout";
    const r1 = "r1-real-grace-logout";
    const r1Access = jwt.sign(
      {
        userId: "u-1",
        username: "p1",
        role: Role.GUEST,
        typ: ACCESS_TOKEN_TYP,
      },
      "test-secret",
      { expiresIn: 60 },
    );
    createdKeys.add(`refresh:${r0}`);
    createdKeys.add(`refresh:grace:${r0}`);
    createdKeys.add(`refresh:${r1}`);
    createdKeys.add(`refresh:grace:${r1}`);
    await client.set(
      `refresh:grace:${r0}`,
      JSON.stringify({
        accessToken: r1Access,
        refreshToken: r1,
        user: { id: "u-1", username: "p1", role: Role.GUEST },
      }),
      "EX",
      60,
    );
    await client.set(`refresh:${r1}`, "u-1", "EX", 60);

    const { service, redis } = buildRealRedisAuthService(vi.fn());
    const originalGet = redis.get.bind(redis);
    let releaseReplacementCheck!: () => void;
    const replacementGate = new Promise<void>((resolve) => {
      releaseReplacementCheck = resolve;
    });
    let graceRead!: () => void;
    const graceReadPromise = new Promise<void>((resolve) => {
      graceRead = resolve;
    });

    vi.spyOn(redis, "get").mockImplementation(async (key: string) => {
      if (key === `refresh:grace:${r0}`) {
        const val = await originalGet(key);
        graceRead();
        await replacementGate;
        return val;
      }
      return originalGet(key);
    });

    const replayPromise = service.refreshAccessToken(r0);
    await graceReadPromise;

    await service.logout(r0);
    expect(await client.get(`refresh:${r1}`)).toBeNull();
    expect(await client.get(`refresh:grace:${r0}`)).toBeNull();

    releaseReplacementCheck();
    await expect(replayPromise).rejects.toThrow(UnauthorizedException);
  });

  it("revokes up to 5 hops in the grace chain via real Lua logout script", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const tokens = ["c0", "c1", "c2", "c3", "c4", "c5"];
    for (let i = 0; i < tokens.length; i += 1) {
      createdKeys.add(`refresh:${tokens[i]}`);
      createdKeys.add(`refresh:grace:${tokens[i]}`);
      if (i < tokens.length - 1) {
        await client.set(
          `refresh:grace:${tokens[i]}`,
          JSON.stringify({
            accessToken: "jwt",
            refreshToken: tokens[i + 1],
            user: { id: "u-1", username: "p1", role: Role.GUEST },
          }),
          "EX",
          60,
        );
      }
    }
    await client.set(`refresh:${tokens[tokens.length - 1]}`, "u-1", "EX", 60);

    const { service } = buildRealRedisAuthService(vi.fn());
    await service.logout(tokens[0]);

    for (const token of tokens.slice(0, 5)) {
      expect(await client.get(`refresh:grace:${token}`)).toBeNull();
    }
    expect(await client.get(`refresh:${tokens[5]}`)).toBeNull();
  });

  it("revokes a 6-link rotation chain so intermediate grace replay cannot restore the session via real Lua logout script", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const tokens = ["s0", "s1", "s2", "s3", "s4", "s5", "s6"];
    for (let i = 0; i < tokens.length; i += 1) {
      createdKeys.add(`refresh:${tokens[i]}`);
      createdKeys.add(`refresh:grace:${tokens[i]}`);
      if (i < tokens.length - 1) {
        await client.set(
          `refresh:grace:${tokens[i]}`,
          JSON.stringify({
            accessToken: "jwt",
            refreshToken: tokens[i + 1],
            user: { id: "u-1", username: "p1", role: Role.GUEST },
          }),
          "EX",
          60,
        );
      }
    }
    await client.set(`refresh:${tokens[tokens.length - 1]}`, "u-1", "EX", 60);

    const { service } = buildRealRedisAuthService(vi.fn());
    await service.logout(tokens[0]);

    for (const token of tokens.slice(0, 6)) {
      expect(await client.get(`refresh:grace:${token}`)).toBeNull();
    }
    expect(await client.get(`refresh:${tokens[6]}`)).toBeNull();
    await expect(service.refreshAccessToken(tokens[5])).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("revokes a family-tracked chain deeper than the loop cap in O(1) so intermediate and tip replays are rejected", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const familyId = "fam-deep-chain";
    createdKeys.add(`refresh:family:revoked:${familyId}`);
    const totalLinks = 70;
    const tokens = Array.from({ length: totalLinks + 1 }, (_, i) => `d${i}`);
    for (let i = 0; i < tokens.length; i += 1) {
      createdKeys.add(`refresh:${tokens[i]}`);
      createdKeys.add(`refresh:grace:${tokens[i]}`);
      createdKeys.add(`refresh:family:${tokens[i]}`);
      await client.set(`refresh:family:${tokens[i]}`, familyId, "EX", 60);
      if (i < tokens.length - 1) {
        await client.set(
          `refresh:grace:${tokens[i]}`,
          JSON.stringify({
            accessToken: "jwt",
            refreshToken: tokens[i + 1],
            user: { id: "u-1", username: "p1", role: Role.GUEST },
            familyId,
          }),
          "EX",
          60,
        );
      }
    }
    await client.set(`refresh:${tokens[totalLinks]}`, "u-1", "EX", 60);

    const { service } = buildRealRedisAuthService(vi.fn());
    await service.logout(tokens[0]);

    const controller = new AuthController(service);
    const reply = { header: vi.fn() };
    await expect(
      controller.logout(
        {
          headers: {
            cookie: `arena_refresh_token=family:${tokens[totalLinks]}`,
          },
        } as never,
        reply as never,
      ),
    ).rejects.toThrow(UnauthorizedException);

    expect(await client.get(`refresh:family:${tokens[totalLinks]}`)).toBe(
      familyId,
    );
    expect(await client.get(`refresh:family:revoked:${familyId}`)).toBe("1");
    await expect(service.refreshAccessToken(tokens[65])).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      service.refreshAccessToken(tokens[totalLinks]),
    ).rejects.toThrow(UnauthorizedException);
  });

  it("treats an identical real Lua CAS resend as idempotent success without deleting the replacement token", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const r0 = "r0-resend";
    createdKeys.add(`refresh:${r0}`);
    createdKeys.add(`refresh:grace:${r0}`);
    await client.set(`refresh:${r0}`, "u-1", "EX", 60);

    const findUnique = vi.fn().mockResolvedValue({
      id: "u-1",
      username: "p1",
      guestId: "secret-gid",
      role: Role.GUEST,
    });

    const activeClient = client;
    let firstEvalArgs: {
      script: string;
      keys: string[];
      args: string[];
    } | null = null;
    const redisService = {
      get: async (key: string) => activeClient.get(key),
      set: async (key: string, value: string, ttl?: number) => {
        createdKeys.add(key);
        if (ttl) {
          await activeClient.set(key, value, "EX", ttl);
        } else {
          await activeClient.set(key, value);
        }
      },
      del: async (key: string) => {
        await activeClient.del(key);
      },
      eval: async (script: string, keys: string[], args: string[]) => {
        keys.forEach((k) => createdKeys.add(k));
        firstEvalArgs = { script, keys, args };
        const firstResult = await luaEval(activeClient, script, keys, args);
        // Simulate ioredis autoResendUnfulfilledCommands replaying the exact same EVAL.
        const resentResult = await luaEval(activeClient, script, keys, args);
        expect(firstResult).toBe(1);
        expect(resentResult).toBe(1);
        return resentResult;
      },
    } as unknown as RedisService;

    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "1h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;

    const service = new AuthService(
      { user: { findUnique } } as unknown as PrismaService,
      redisService,
      configService,
    );

    const result = await service.refreshAccessToken(r0);

    expect(firstEvalArgs).not.toBeNull();
    expect(await activeClient.get(`refresh:${result.refreshToken}`)).toBe(
      "u-1",
    );
    expect(await activeClient.get(`refresh:${r0}`)).toBeNull();
    const graceRaw = await activeClient.get(`refresh:grace:${r0}`);
    expect(graceRaw).toBeTruthy();
    expect(JSON.parse(graceRaw as string).refreshToken).toBe(
      result.refreshToken,
    );
  });

  it("rejects an identical real Lua CAS resend when the replacement token R1 was consumed between the two EVAL calls", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const r0 = "r0-r1-consumed";
    createdKeys.add(`refresh:${r0}`);
    createdKeys.add(`refresh:grace:${r0}`);
    await client.set(`refresh:${r0}`, "u-1", "EX", 60);

    const findUnique = vi.fn().mockResolvedValue({
      id: "u-1",
      username: "p1",
      guestId: "secret-gid",
      role: Role.GUEST,
    });

    const activeClient = client;
    let firstResult: unknown;
    let resentResult: unknown;
    const redisService = {
      get: async (key: string) => activeClient.get(key),
      set: async (key: string, value: string, ttl?: number) => {
        createdKeys.add(key);
        if (ttl) {
          await activeClient.set(key, value, "EX", ttl);
        } else {
          await activeClient.set(key, value);
        }
      },
      del: async (key: string) => {
        await activeClient.del(key);
      },
      eval: async (script: string, keys: string[], args: string[]) => {
        keys.forEach((k) => createdKeys.add(k));
        firstResult = await luaEval(activeClient, script, keys, args);
        // Simulate R1 being consumed/revoked before ioredis resends the same EVAL.
        await activeClient.del(keys[2]);
        resentResult = await luaEval(activeClient, script, keys, args);
        return resentResult;
      },
    } as unknown as RedisService;

    const configService = {
      get: vi.fn((key: string, fallback?: string | number) => {
        if (key === "NODE_ENV") return "test";
        if (key === "JWT_SECRET") return "test-secret";
        if (key === "JWT_EXPIRES_IN") return "1h";
        if (key === "REFRESH_EXPIRES_IN") return 604800;
        return fallback;
      }),
    } as unknown as ConfigService;

    const service = new AuthService(
      { user: { findUnique } } as unknown as PrismaService,
      redisService,
      configService,
    );

    await expect(service.refreshAccessToken(r0)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(firstResult).toBe(1);
    expect(resentResult).toBe(0);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
