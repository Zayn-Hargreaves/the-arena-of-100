// ============================================================
// Arena of 100 - Root Application Module
// Modular Monolith Architecture
// ============================================================

import { randomUUID } from "node:crypto";
import { Logger, Module } from "@nestjs/common";
import { APP_FILTER, APP_INTERCEPTOR, APP_GUARD } from "@nestjs/core";
import { ConfigModule } from "@nestjs/config";
import {
  ThrottlerGuard,
  ThrottlerModule,
  type ThrottlerStorage,
} from "@nestjs/throttler";
import type { ThrottlerStorageRecord } from "@nestjs/throttler/dist/throttler-storage-record.interface";
import { HealthModule } from "./modules/health/health.module";
import { PrismaModule } from "./modules/prisma/prisma.module";
import { RedisModule } from "./modules/redis/redis.module";
import { RedisService } from "./modules/redis/redis.service";
import { ClusterModule } from "./modules/cluster/cluster.module";
import { AuthModule } from "./modules/auth/auth.module";
import { RoomModule } from "./modules/room/room.module";
import { MatchModule } from "./modules/match/match.module";
import { QuestionModule } from "./modules/question/question.module";
import { AdminModule } from "./modules/admin/admin.module";
import { UsersModule } from "./modules/users/users.module";
import { RankingsModule } from "./modules/rankings/rankings.module";
import { DailyModule } from "./modules/daily/daily.module";
import { MatchmakingModule } from "./modules/matchmaking/matchmaking.module";
import { GameGateway } from "./gateways/game.gateway";
import { AuthHandler, RoomHandler, MatchHandler } from "./gateways/handlers";
import { TransformInterceptor } from "./common/interceptors/transform.interceptor";
import { HttpExceptionFilter } from "./common/filters/http-exception.filter";
import { JwtAuthGuard } from "./modules/auth/guards/jwt-auth.guard";
import { RolesGuard } from "./modules/auth/guards/roles.guard";
import { CsrfGuard } from "./modules/auth/guards/csrf.guard";
import { positiveIntEnv } from "./common/config/env";

const THROTTLE_INCREMENT_COMMAND = "throttleIncrement";
const THROTTLE_FALLBACK_COOLDOWN_MS = 5_000;
const THROTTLE_FALLBACK_WARN_COOLDOWN_MS = 15_000;
const THROTTLE_FALLBACK_MAX_KEYS = 10_000;
const THROTTLE_INCREMENT_LUA = `
local ttlMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockMs = tonumber(ARGV[3])
local hitId = ARGV[4]
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local blockPttl = redis.call('PTTL', KEYS[2])
if blockPttl > 0 then
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs)
  local hits = redis.call('ZCARD', KEYS[1])
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local pttl = oldest[2] and math.max(1, tonumber(oldest[2]) - nowMs) or ttlMs
  return { hits, pttl, 1, blockPttl }
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs)
redis.call('ZADD', KEYS[1], nowMs + ttlMs, hitId)
redis.call('PEXPIRE', KEYS[1], ttlMs)
local totalHits = redis.call('ZCARD', KEYS[1])
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local pttl = oldest[2] and math.max(1, tonumber(oldest[2]) - nowMs) or ttlMs
local isBlocked = 0
local timeToBlockExpire = 0
if totalHits > limit then
  isBlocked = 1
  local effectiveBlock = blockMs > 0 and blockMs or ttlMs
  redis.call('SET', KEYS[2], '1', 'PX', effectiveBlock)
  timeToBlockExpire = effectiveBlock
end
return { totalHits, pttl, isBlocked, timeToBlockExpire }
`;

interface ThrottleCommandClient {
  defineCommand?: (
    name: string,
    def: { lua: string; numberOfKeys: number },
  ) => void;
  [commandName: string]: unknown;
}

const registeredThrottleClients = new WeakSet<object>();

/**
 * Keys rate limits by authenticated userId when JwtAuthGuard has populated
 * `req.user`, falling back to Fastify's verified client IP (`req.ip`) for
 * unauthenticated/public routes. Never read `req.ips[0]`: in Fastify,
 * `proxyAddr.all` orders `req.ips` from nearest socket peer to client IP, so
 * `req.ips[0]` is the reverse proxy address behind Nginx/ALB.
 */
export function resolveThrottleTracker(req: Record<string, unknown>): string {
  const user = req?.user as { userId?: unknown } | undefined;
  if (typeof user?.userId === "string" && user.userId.length > 0) {
    return `user:${user.userId}`;
  }

  const ip = typeof req?.ip === "string" ? req.ip.trim() : undefined;
  return `ip:${ip && ip.length > 0 ? ip : "unknown"}`;
}

interface FallbackThrottleBucket {
  hitExpiresAt: number[];
  blockExpiresAt: number;
}

/**
 * Redis-backed ThrottlerStorage reusing the app's shared RedisService so
 * rate-limit counters are shared across all API instances.
 *
 * When Redis cannot execute the increment script (e.g. connection outage or
 * `noeviction` OOM write rejection), it degrades to a bounded in-memory
 * per-instance counter for a short cooldown window instead of failing HTTP
 * requests (including admin recovery operations) with HTTP 500 before the
 * controller runs.
 */
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly fallbackBuckets = new Map<string, FallbackThrottleBucket>();
  private fallbackUntilMs = 0;
  private lastWarnAtMs = -THROTTLE_FALLBACK_WARN_COOLDOWN_MS;

  constructor(
    private readonly redis: RedisService,
    private readonly now: () => number = Date.now,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const safeTtlMs = Math.max(1, Math.floor(ttl));
    const safeBlockMs =
      blockDuration > 0 ? Math.floor(blockDuration) : safeTtlMs;
    // Versioned key namespace (`v2`) avoids WRONGTYPE collisions with legacy
    // STRING `INCR` counters during rolling deployments (60s TTL overlap).
    const hitKey = `throttle:v2:${throttlerName}:${key}`;
    const currentNow = this.now();

    if (currentNow < this.fallbackUntilMs) {
      return this.incrementFallback(
        hitKey,
        safeTtlMs,
        limit,
        safeBlockMs,
        currentNow,
      );
    }

    // Keep enforcing an active local block after the Redis outage cooldown
    // expires so recovery cannot unblock a client before blockDuration ends.
    // Unblocked keys proceed directly to Redis.
    const localBucket = this.fallbackBuckets.get(hitKey);
    if (localBucket && currentNow < localBucket.blockExpiresAt) {
      this.pruneExpiredHits(localBucket, currentNow);
      const oldestExpiresAt = localBucket.hitExpiresAt[0] ?? currentNow;
      return {
        totalHits: localBucket.hitExpiresAt.length,
        timeToExpire: Math.max(
          1,
          Math.ceil(Math.max(0, oldestExpiresAt - currentNow) / 1000),
        ),
        isBlocked: true,
        timeToBlockExpire: Math.max(
          1,
          Math.ceil((localBucket.blockExpiresAt - currentNow) / 1000),
        ),
      };
    }

    const blockKey = `${hitKey}:block`;
    const args = [
      String(safeTtlMs),
      String(limit),
      String(safeBlockMs),
      randomUUID(),
    ];

    try {
      const result = await this.executeIncrement([hitKey, blockKey], args);
      if (
        !Array.isArray(result) ||
        result.length !== 4 ||
        result.some(
          (value) => typeof value !== "number" || !Number.isFinite(value),
        )
      ) {
        throw new Error(
          `Unexpected throttleIncrement Lua reply: ${JSON.stringify(result)}`,
        );
      }
      const [totalHits, pttlMs, isBlockedRaw, blockPttlMs] = result as [
        number,
        number,
        number,
        number,
      ];
      if (totalHits < 0 || (isBlockedRaw !== 0 && isBlockedRaw !== 1)) {
        throw new Error(
          `Unexpected throttleIncrement Lua reply values: ${JSON.stringify(result)}`,
        );
      }
      const isBlocked = isBlockedRaw === 1;

      return {
        totalHits,
        timeToExpire: Math.max(
          1,
          Math.ceil((pttlMs > 0 ? pttlMs : safeTtlMs) / 1000),
        ),
        isBlocked,
        timeToBlockExpire:
          isBlocked && blockPttlMs > 0 ? Math.ceil(blockPttlMs / 1000) : 0,
      };
    } catch (error) {
      const failedAt = this.now();
      this.fallbackUntilMs = failedAt + THROTTLE_FALLBACK_COOLDOWN_MS;
      if (failedAt - this.lastWarnAtMs >= THROTTLE_FALLBACK_WARN_COOLDOWN_MS) {
        this.lastWarnAtMs = failedAt;
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Redis throttler unavailable; degrading to per-instance in-memory limiter for ${THROTTLE_FALLBACK_COOLDOWN_MS}ms: ${message}`,
        );
      }
      return this.incrementFallback(
        hitKey,
        safeTtlMs,
        limit,
        safeBlockMs,
        failedAt,
      );
    }
  }

  private pruneExpiredHits(bucket: FallbackThrottleBucket, now: number): void {
    let firstLiveIndex = 0;
    while (
      firstLiveIndex < bucket.hitExpiresAt.length &&
      bucket.hitExpiresAt[firstLiveIndex] <= now
    ) {
      firstLiveIndex += 1;
    }
    if (firstLiveIndex > 0) {
      bucket.hitExpiresAt.splice(0, firstLiveIndex);
    }
  }

  private incrementFallback(
    bucketKey: string,
    safeTtlMs: number,
    limit: number,
    safeBlockMs: number,
    now: number,
  ): ThrottlerStorageRecord {
    const existing = this.fallbackBuckets.get(bucketKey);
    if (existing) {
      this.pruneExpiredHits(existing, now);
    }
    if (existing && now < existing.blockExpiresAt) {
      const oldestExpiresAt = existing.hitExpiresAt[0] ?? now;
      return {
        totalHits: existing.hitExpiresAt.length,
        timeToExpire: Math.max(
          1,
          Math.ceil(Math.max(0, oldestExpiresAt - now) / 1000),
        ),
        isBlocked: true,
        timeToBlockExpire: Math.max(
          1,
          Math.ceil((existing.blockExpiresAt - now) / 1000),
        ),
      };
    }

    let bucket = existing;
    if (
      !bucket ||
      (bucket.hitExpiresAt.length === 0 && now >= bucket.blockExpiresAt)
    ) {
      if (existing) {
        this.fallbackBuckets.delete(bucketKey);
      } else if (this.fallbackBuckets.size >= THROTTLE_FALLBACK_MAX_KEYS) {
        this.evictFallbackBuckets(now);
      }
      bucket = {
        hitExpiresAt: [],
        blockExpiresAt: 0,
      };
      this.fallbackBuckets.set(bucketKey, bucket);
    }

    bucket.hitExpiresAt.push(now + safeTtlMs);
    const totalHits = bucket.hitExpiresAt.length;
    const isBlocked = totalHits > limit;
    if (isBlocked) {
      bucket.blockExpiresAt = now + safeBlockMs;
    }
    const oldestExpiresAt = bucket.hitExpiresAt[0] ?? now + safeTtlMs;

    return {
      totalHits,
      timeToExpire: Math.max(
        1,
        Math.ceil(Math.max(0, oldestExpiresAt - now) / 1000),
      ),
      isBlocked,
      timeToBlockExpire: isBlocked
        ? Math.max(1, Math.ceil(safeBlockMs / 1000))
        : 0,
    };
  }

  private evictFallbackBuckets(now: number): void {
    for (const [key, entry] of this.fallbackBuckets) {
      this.pruneExpiredHits(entry, now);
      if (entry.hitExpiresAt.length === 0 && now >= entry.blockExpiresAt) {
        this.fallbackBuckets.delete(key);
      }
    }
    if (this.fallbackBuckets.size >= THROTTLE_FALLBACK_MAX_KEYS) {
      const oldestKey = this.fallbackBuckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.fallbackBuckets.delete(oldestKey);
      }
    }
  }

  private async executeIncrement(
    keys: [string, string],
    args: string[],
  ): Promise<unknown> {
    const client =
      typeof this.redis.getClient === "function"
        ? (this.redis.getClient() as unknown as
            | ThrottleCommandClient
            | undefined)
        : undefined;

    if (client && typeof client === "object") {
      if (
        !registeredThrottleClients.has(client) &&
        typeof client.defineCommand === "function"
      ) {
        client.defineCommand(THROTTLE_INCREMENT_COMMAND, {
          lua: THROTTLE_INCREMENT_LUA,
          numberOfKeys: 2,
        });
        if (typeof client[THROTTLE_INCREMENT_COMMAND] === "function") {
          registeredThrottleClients.add(client);
        }
      }
      if (
        registeredThrottleClients.has(client) &&
        typeof client[THROTTLE_INCREMENT_COMMAND] === "function"
      ) {
        return (
          client[THROTTLE_INCREMENT_COMMAND] as (
            ...params: string[]
          ) => Promise<unknown>
        )(...keys, ...args);
      }
    }

    return this.redis.eval(THROTTLE_INCREMENT_LUA, keys, args);
  }
}

@Module({
  imports: [
    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [".env.local", ".env"],
    }),

    // Rate Limiting backed by shared Redis counters across API instances.
    // Authenticated requests are keyed by userId (JwtAuthGuard runs before
    // ThrottlerGuard); unauthenticated/public routes fall back to client IP.
    // Env-tunable so load-test clusters in trusted environments can raise
    // the ceiling above the production defaults.
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [
          {
            ttl: positiveIntEnv(process.env.THROTTLE_TTL_MS, 60000),
            limit: positiveIntEnv(process.env.THROTTLE_LIMIT, 100),
          },
        ],
        storage: new RedisThrottlerStorage(redis),
        getTracker: resolveThrottleTracker,
      }),
    }),

    // Infrastructure
    PrismaModule,
    RedisModule,
    ClusterModule,

    // Feature Modules
    HealthModule,
    AuthModule,
    RoomModule,
    MatchModule,
    MatchmakingModule,
    QuestionModule,
    AdminModule,
    UsersModule,
    RankingsModule,
    DailyModule,
  ],

  providers: [
    GameGateway,
    AuthHandler,
    RoomHandler,
    MatchHandler,
    {
      provide: APP_INTERCEPTOR,
      useClass: TransformInterceptor,
    },
    {
      provide: APP_FILTER,
      useClass: HttpExceptionFilter,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: CsrfGuard,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
  ],
})
export class AppModule {}
