import "reflect-metadata";
import { APP_GUARD } from "@nestjs/core";
import { describe, it, expect, vi } from "vitest";
import {
  AppModule,
  RedisThrottlerStorage,
  resolveThrottleTracker,
} from "./app.module";
import type { RedisService } from "./modules/redis/redis.service";
import { resolveTrustProxy } from "./common/config/env";
import { UsersModule } from "./modules/users/users.module";
import { RankingsModule } from "./modules/rankings/rankings.module";
import { GameGateway } from "./gateways/game.gateway";
import { JwtAuthGuard } from "./modules/auth/guards/jwt-auth.guard";
import { RolesGuard } from "./modules/auth/guards/roles.guard";
import { CsrfGuard } from "./modules/auth/guards/csrf.guard";
import { ThrottlerGuard } from "@nestjs/throttler";

describe("AppModule", () => {
  it("includes UsersModule and RankingsModule in @Module imports", () => {
    const imports = Reflect.getMetadata("imports", AppModule) as unknown[];
    expect(imports).toContain(UsersModule);
    expect(imports).toContain(RankingsModule);
  });

  it("registers the global WebSocket gateway as a provider", () => {
    const providers = Reflect.getMetadata("providers", AppModule) as unknown[];
    const providerTokens = providers.map((p) =>
      typeof p === "object" && p !== null && "useClass" in p
        ? (p as { useClass: unknown }).useClass
        : p,
    );
    expect(providerTokens).toContain(GameGateway);
  });

  it("registers JwtAuthGuard, RolesGuard, CsrfGuard and ThrottlerGuard as APP_GUARD", () => {
    const providers = Reflect.getMetadata("providers", AppModule) as Array<
      unknown | { provide: unknown; useClass: unknown }
    >;
    const guardClasses = providers
      .filter(
        (p): p is { provide: unknown; useClass: unknown } =>
          typeof p === "object" &&
          p !== null &&
          "provide" in p &&
          "useClass" in p &&
          p.provide === APP_GUARD,
      )
      .map((p) => p.useClass);
    expect(guardClasses).toContain(JwtAuthGuard);
    expect(guardClasses).toContain(RolesGuard);
    expect(guardClasses).toContain(CsrfGuard);
    expect(guardClasses).toContain(ThrottlerGuard);
  });
});

describe("resolveThrottleTracker", () => {
  it("keys authenticated requests by userId", () => {
    expect(
      resolveThrottleTracker({
        user: { userId: "user-42" },
        ip: "10.0.0.1",
      }),
    ).toBe("user:user-42");
  });

  it("uses Fastify's verified req.ip instead of req.ips[0] (proxy peer) for unauthenticated requests", () => {
    // In Fastify, `req.ips` is `[socketPeer, ...trustedProxies, clientIp]`,
    // so `ips[0]` is Nginx and `req.ip` (`ips[ips.length - 1]`) is the client.
    expect(
      resolveThrottleTracker({
        ips: ["10.0.0.1", "203.0.113.5"],
        ip: "203.0.113.5",
      }),
    ).toBe("ip:203.0.113.5");
    expect(
      resolveThrottleTracker({
        ips: ["10.0.0.1", "203.0.113.5"],
      }),
    ).toBe("ip:unknown");
    expect(resolveThrottleTracker({ ip: "198.51.100.7" })).toBe(
      "ip:198.51.100.7",
    );
    expect(resolveThrottleTracker({ ip: "   " })).toBe("ip:unknown");
    expect(resolveThrottleTracker({})).toBe("ip:unknown");
  });
});

describe("resolveTrustProxy", () => {
  it("defaults to false when TRUST_PROXY is unset or empty", () => {
    expect(resolveTrustProxy(undefined)).toBe(false);
    expect(resolveTrustProxy("")).toBe(false);
    expect(resolveTrustProxy("   ")).toBe(false);
  });

  it("parses booleans and explicit proxy IP/CIDR/subnet lists while rejecting numeric hop counts", () => {
    expect(resolveTrustProxy("true")).toBe(true);
    expect(resolveTrustProxy("FALSE")).toBe(false);
    expect(resolveTrustProxy("0")).toBe(false);
    expect(resolveTrustProxy("1")).toBe(false);
    expect(resolveTrustProxy("2")).toBe(false);
    expect(resolveTrustProxy("loopback")).toBe("loopback");
    expect(resolveTrustProxy(" 127.0.0.1, 10.0.0.0/8 ")).toEqual([
      "127.0.0.1",
      "10.0.0.0/8",
    ]);
    expect(resolveTrustProxy(" , ")).toBe(false);
  });
});

describe("RedisThrottlerStorage", () => {
  it("uses defineCommand when available and maps blocked/unblocked records to seconds", async () => {
    const customCmd = vi
      .fn()
      .mockResolvedValueOnce([3, 45_200, 0, 0])
      .mockResolvedValueOnce([101, 30_000, 1, 12_100]);
    const client: Record<string, unknown> = {
      defineCommand: vi.fn((name: string) => {
        client[name] = customCmd;
      }),
    };
    const redis = {
      getClient: vi.fn().mockReturnValue(client),
      eval: vi.fn(),
    } as unknown as RedisService;

    const storage = new RedisThrottlerStorage(redis);

    const first = await storage.increment(
      "tracker-key",
      60_000,
      100,
      60_000,
      "default",
    );
    expect(first).toEqual({
      totalHits: 3,
      timeToExpire: 46,
      isBlocked: false,
      timeToBlockExpire: 0,
    });

    const second = await storage.increment(
      "tracker-key",
      60_000,
      100,
      60_000,
      "default",
    );
    expect(second).toEqual({
      totalHits: 101,
      timeToExpire: 30,
      isBlocked: true,
      timeToBlockExpire: 13,
    });

    expect(client.defineCommand).toHaveBeenCalledTimes(1);
    expect(client.defineCommand).toHaveBeenCalledWith(
      "throttleIncrement",
      expect.objectContaining({
        numberOfKeys: 2,
        lua: expect.stringContaining("ZREMRANGEBYSCORE"),
      }),
    );
    expect(customCmd).toHaveBeenNthCalledWith(
      1,
      "throttle:v2:default:tracker-key",
      "throttle:v2:default:tracker-key:block",
      "60000",
      "100",
      "60000",
      expect.any(String),
    );
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("falls back to redis.eval when client does not support defineCommand", async () => {
    const redis = {
      getClient: vi.fn().mockReturnValue({}),
      eval: vi.fn().mockResolvedValueOnce([1, 60_000, 0, 0]),
    } as unknown as RedisService;

    const storage = new RedisThrottlerStorage(redis);
    const result = await storage.increment("k", 60_000, 10, 0, "default");

    expect(result).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it("degrades to bounded in-memory limiting during Redis errors and resumes Redis after cooldown", async () => {
    let now = 10_000;
    const redis = {
      getClient: vi.fn().mockReturnValue({}),
      eval: vi
        .fn()
        .mockRejectedValueOnce(new Error("OOM command not allowed"))
        .mockResolvedValueOnce([1, 60_000, 0, 0]),
    } as unknown as RedisService;

    const storage = new RedisThrottlerStorage(redis, () => now);

    // 1st call fails in Redis -> falls back to local counter (hit 1/2 allowed)
    expect(await storage.increment("k", 60_000, 2, 10_000, "default")).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);

    // Within cooldown: Redis is skipped, local counter increments (hit 2/2 allowed)
    now += 1_000;
    expect(await storage.increment("k", 60_000, 2, 10_000, "default")).toEqual({
      totalHits: 2,
      timeToExpire: 59,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);

    // Hit 3/2 is blocked locally
    now += 1_000;
    expect(await storage.increment("k", 60_000, 2, 10_000, "default")).toEqual({
      totalHits: 3,
      timeToExpire: 58,
      isBlocked: true,
      timeToBlockExpire: 10,
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);

    // After cooldown expires (17_000ms), unblocked keys probe Redis again,
    // while the locally blocked key "k" stays blocked until 22_000ms.
    now += 5_000;
    expect(await storage.increment("k", 60_000, 2, 10_000, "default")).toEqual({
      totalHits: 3,
      timeToExpire: 53,
      isBlocked: true,
      timeToBlockExpire: 5,
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);

    // An unblocked key probes Redis immediately after cooldown expires.
    expect(
      await storage.increment("other", 60_000, 2, 10_000, "default"),
    ).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(redis.eval).toHaveBeenCalledTimes(2);

    // Once the local block expires at 22_000ms, "k" resumes on Redis.
    redis.eval = vi.fn().mockResolvedValueOnce([1, 60_000, 0, 0]);
    now += 5_000;
    expect(await storage.increment("k", 60_000, 2, 10_000, "default")).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it("degrades to in-memory fallback on malformed Lua replies and defaults non-positive pttl", async () => {
    const redis = {
      getClient: vi.fn().mockReturnValue({}),
      eval: vi
        .fn()
        .mockResolvedValueOnce("not-an-array")
        .mockResolvedValueOnce([1, 60_000, 2, 0])
        .mockResolvedValueOnce([2, 0, 0, 0]),
    } as unknown as RedisService;

    const storage = new RedisThrottlerStorage(redis);
    const warnSpy = vi.spyOn((storage as any).logger, "warn");

    expect(
      await storage.increment("malformed", 60_000, 10, 0, "default"),
    ).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Unexpected throttleIncrement Lua reply"),
    );

    const storage2 = new RedisThrottlerStorage({
      getClient: vi.fn().mockReturnValue({}),
      eval: vi.fn().mockResolvedValueOnce([1, 60_000, 2, 0]),
    } as unknown as RedisService);
    expect(
      await storage2.increment("bad-flag", 60_000, 10, 0, "default"),
    ).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });

    const storage3 = new RedisThrottlerStorage({
      getClient: vi.fn().mockReturnValue({}),
      eval: vi.fn().mockResolvedValueOnce([2, 0, 0, 0]),
    } as unknown as RedisService);
    expect(
      await storage3.increment("zero-pttl", 60_000, 10, 0, "default"),
    ).toEqual({
      totalHits: 2,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it("logs non-Error Redis failures and keeps enforcing an active local block during fallback", async () => {
    let now = 10_000;
    const redis = {
      getClient: vi.fn().mockReturnValue({}),
      eval: vi.fn().mockRejectedValueOnce("redis down (string)"),
    } as unknown as RedisService;
    const storage = new RedisThrottlerStorage(redis, () => now);
    const warnSpy = vi.spyOn((storage as any).logger, "warn");

    expect(await storage.increment("k", 60_000, 1, 10_000, "default")).toEqual({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("redis down (string)"),
    );

    // Second hit exceeds limit=1 -> locally blocked.
    expect(await storage.increment("k", 60_000, 1, 10_000, "default")).toEqual({
      totalHits: 2,
      timeToExpire: 60,
      isBlocked: true,
      timeToBlockExpire: 10,
    });

    // While blocked and still inside fallback cooldown, the early blocked
    // branch returns the preserved block expiry.
    now += 1_000;
    expect(await storage.increment("k", 60_000, 1, 10_000, "default")).toEqual({
      totalHits: 2,
      timeToExpire: 59,
      isBlocked: true,
      timeToBlockExpire: 9,
    });
  });

  it("drops expired fallback buckets when rebuilding during a Redis outage", async () => {
    let now = 10_000;
    const redis = {
      getClient: vi.fn().mockReturnValue({}),
      eval: vi.fn().mockRejectedValueOnce(new Error("OOM")),
    } as unknown as RedisService;
    const storage = new RedisThrottlerStorage(redis, () => now);

    await storage.increment("k", 10, 5, 0, "default");
    now += 20;
    expect(await storage.increment("k", 10, 5, 0, "default")).toEqual({
      totalHits: 1,
      timeToExpire: 1,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect((storage as any).fallbackBuckets.size).toBe(1);
  });

  it("expires each hit independently in fallback storage at the TTL boundary (sliding window)", async () => {
    let now = 0;
    const redis = {
      getClient: vi.fn().mockReturnValue({}),
      eval: vi.fn().mockRejectedValue(new Error("OOM")),
    } as unknown as RedisService;
    const storage = new RedisThrottlerStorage(redis, () => now);

    // Hit 1 at t=0s (expires at t=60s)
    expect(await storage.increment("k", 60_000, 2, 0, "default")).toMatchObject(
      {
        totalHits: 1,
        isBlocked: false,
      },
    );

    // Hit 2 at t=59s (expires at t=119s)
    now = 59_000;
    expect(await storage.increment("k", 60_000, 2, 0, "default")).toMatchObject(
      {
        totalHits: 2,
        isBlocked: false,
      },
    );

    // At t=60.1s, hit 1 expired but hit 2 is STILL active:
    // - 1st request at t=60.1s is allowed (totalHits=2)
    // - 2nd request at t=60.1s exceeds limit=2 and is blocked (totalHits=3)
    now = 60_100;
    expect(await storage.increment("k", 60_000, 2, 0, "default")).toMatchObject(
      {
        totalHits: 2,
        isBlocked: false,
        timeToExpire: 59,
      },
    );
    expect(await storage.increment("k", 60_000, 2, 0, "default")).toMatchObject(
      {
        totalHits: 3,
        isBlocked: true,
      },
    );
  });

  it("evicts expired entries or the oldest bucket when fallback storage reaches capacity", async () => {
    const MAX_KEYS = 10_000;

    // Scenario A: 10k fresh buckets -> eviction loop finds no expired entries
    // and falls back to deleting the oldest key.
    {
      const now = 10_000;
      const redis = {
        getClient: vi.fn().mockReturnValue({}),
        eval: vi.fn().mockRejectedValueOnce(new Error("OOM")),
      } as unknown as RedisService;
      const storage = new RedisThrottlerStorage(redis, () => now);
      const buckets = (storage as any).fallbackBuckets as Map<string, unknown>;

      await storage.increment("seed", 60_000, 5, 10_000, "default");
      for (let i = 1; i < MAX_KEYS; i++) {
        await storage.increment(`k${i}`, 60_000, 5, 10_000, "default");
      }
      expect(buckets.size).toBe(MAX_KEYS);

      await storage.increment("overflow", 60_000, 5, 10_000, "default");
      expect(buckets.size).toBe(MAX_KEYS);
      expect(buckets.has("throttle:v2:default:seed")).toBe(false);
      expect(buckets.has("throttle:v2:default:overflow")).toBe(true);
    }

    // Scenario B: oldest entry is expired -> eviction deletes it so no extra
    // live bucket needs to be evicted.
    {
      let now = 20_000;
      const redis = {
        getClient: vi.fn().mockReturnValue({}),
        eval: vi.fn().mockRejectedValueOnce(new Error("OOM")),
      } as unknown as RedisService;
      const storage = new RedisThrottlerStorage(redis, () => now);
      const buckets = (storage as any).fallbackBuckets as Map<string, unknown>;

      await storage.increment("short", 1, 5, 0, "default");
      for (let i = 1; i < MAX_KEYS; i++) {
        await storage.increment(`k${i}`, 60_000, 5, 10_000, "default");
      }
      now += 2;
      await storage.increment("overflow", 60_000, 5, 10_000, "default");

      expect(buckets.size).toBe(MAX_KEYS);
      expect(buckets.has("throttle:v2:default:short")).toBe(false);
      expect(buckets.has("throttle:v2:default:k1")).toBe(true);
    }
  });

  it("falls back to redis.eval when getClient is missing or returns null", async () => {
    const redisWithoutGetClient = {
      eval: vi.fn().mockResolvedValueOnce([1, 60_000, 0, 0]),
    } as unknown as RedisService;
    const storage1 = new RedisThrottlerStorage(redisWithoutGetClient);
    await expect(
      storage1.increment("a", 60_000, 10, 0, "default"),
    ).resolves.toMatchObject({ totalHits: 1 });
    expect(redisWithoutGetClient.eval).toHaveBeenCalledTimes(1);

    const redisWithNullClient = {
      getClient: vi.fn().mockReturnValue(null),
      eval: vi.fn().mockResolvedValueOnce([1, 60_000, 0, 0]),
    } as unknown as RedisService;
    const storage2 = new RedisThrottlerStorage(redisWithNullClient);
    await expect(
      storage2.increment("b", 60_000, 10, 0, "default"),
    ).resolves.toMatchObject({ totalHits: 1 });
    expect(redisWithNullClient.eval).toHaveBeenCalledTimes(1);
  });
});

describe("ThrottlerModule configuration", () => {
  it("wires env-tunable throttlers, Redis-backed storage, and the shared tracker", () => {
    const imports = Reflect.getMetadata("imports", AppModule) as any[];
    const throttlerModule = imports.find(
      (mod) =>
        mod &&
        typeof mod === "object" &&
        Array.isArray(mod.providers) &&
        mod.providers.some((p: any) => typeof p?.useFactory === "function"),
    );
    expect(throttlerModule).toBeDefined();
    const factoryProvider = throttlerModule.providers.find(
      (p: any) => typeof p?.useFactory === "function",
    );

    const prevTtl = process.env.THROTTLE_TTL_MS;
    const prevLimit = process.env.THROTTLE_LIMIT;
    delete process.env.THROTTLE_TTL_MS;
    delete process.env.THROTTLE_LIMIT;
    try {
      const redis = {
        getClient: vi.fn(),
        eval: vi.fn(),
      } as unknown as RedisService;
      const options = factoryProvider.useFactory(redis);

      expect(options.throttlers).toEqual([{ ttl: 60_000, limit: 100 }]);
      expect(options.storage).toBeInstanceOf(RedisThrottlerStorage);
      expect(options.getTracker).toBe(resolveThrottleTracker);
    } finally {
      if (prevTtl === undefined) delete process.env.THROTTLE_TTL_MS;
      else process.env.THROTTLE_TTL_MS = prevTtl;
      if (prevLimit === undefined) delete process.env.THROTTLE_LIMIT;
      else process.env.THROTTLE_LIMIT = prevLimit;
    }
  });
});
