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
      expect.objectContaining({ numberOfKeys: 2 }),
    );
    expect(customCmd).toHaveBeenNthCalledWith(
      1,
      "throttle:default:tracker-key",
      "throttle:default:tracker-key:block",
      "60000",
      "100",
      "60000",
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
});
