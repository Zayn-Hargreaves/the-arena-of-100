import { RoomStatus } from "@arena/shared";
import os from "os";
import {
  NotFoundException,
  VersioningType,
  UnauthorizedException,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { Test } from "@nestjs/testing";
import {
  FastifyAdapter,
  NestFastifyApplication,
} from "@nestjs/platform-fastify";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { IS_PUBLIC_KEY } from "../../common/decorators/public.decorator";
import { ROLES_KEY } from "../../common/decorators/roles.decorator";
import { THROTTLER_SKIP } from "@nestjs/throttler/dist/throttler.constants";
import { TransformInterceptor } from "../../common/interceptors/transform.interceptor";
import { HealthController } from "./health.controller";
import { CpuSamplerService } from "./services/cpu-sampler.service";
import { EventLoopLagService } from "./services/event-loop-lag.service";
import {
  PROMETHEUS_CONTENT_TYPE,
  RuntimeMetricsService,
} from "./services/runtime-metrics.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { AuthService } from "../auth/auth.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { ClusterService } from "../cluster/cluster.service";
import { MatchOwnershipService } from "../match/match-ownership.service";

describe("HealthController", () => {
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
  const ORIGINAL_INSTANCE_ID = process.env.INSTANCE_ID;
  const ORIGINAL_METRICS_PUBLIC = process.env.METRICS_PUBLIC;
  const ORIGINAL_OVERLOAD_LAG = process.env.GATEWAY_OVERLOAD_LAG_MS;

  const createController = () => {
    const prisma = {
      room: {
        count: vi.fn(),
      },
      $queryRaw: vi.fn(),
    };

    const redis = {
      get: vi.fn(),
      set: vi.fn().mockResolvedValue(undefined),
      getClient: vi.fn(),
    };

    const cpuSampler = new CpuSamplerService();

    const eventLoopLag = {
      sample: vi.fn().mockReturnValue(null),
      getCachedLagSnapshot: vi.fn().mockReturnValue(null),
    };

    const cluster = {
      nodeId: "test-node",
      getLocalSocketCount: vi.fn().mockReturnValue(0),
    };

    // B2b: ownedMatches now comes from MatchOwnershipService (sync).
    const matchOwnership = {
      getOwnedMatchIds: vi.fn().mockReturnValue([]),
      computeMaxSkew: vi.fn().mockResolvedValue(0),
    };

    const runtimeMetrics = new RuntimeMetricsService();

    return {
      controller: new HealthController(
        prisma as never,
        redis as never,
        cpuSampler,
        eventLoopLag as never,
        cluster as never,
        matchOwnership as never,
        runtimeMetrics,
      ),
      prisma,
      redis,
      cpuSampler,
      eventLoopLag,
      cluster,
      matchOwnership,
      runtimeMetrics,
    };
  };

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();

    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL_NODE_ENV;

    if (ORIGINAL_INSTANCE_ID === undefined) delete process.env.INSTANCE_ID;
    else process.env.INSTANCE_ID = ORIGINAL_INSTANCE_ID;

    if (ORIGINAL_METRICS_PUBLIC === undefined)
      delete process.env.METRICS_PUBLIC;
    else process.env.METRICS_PUBLIC = ORIGINAL_METRICS_PUBLIC;

    if (ORIGINAL_OVERLOAD_LAG === undefined) {
      delete process.env.GATEWAY_OVERLOAD_LAG_MS;
    } else {
      process.env.GATEWAY_OVERLOAD_LAG_MS = ORIGINAL_OVERLOAD_LAG;
    }
  });

  describe("live", () => {
    beforeEach(() => {
      vi.spyOn(process, "uptime").mockReturnValue(6789);
    });

    it("is marked @Public and @SkipThrottle", () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HealthController.prototype,
        "live",
      );
      expect(descriptor).toBeDefined();
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, descriptor?.value)).toBe(true);
      expect(
        Reflect.getMetadata(`${THROTTLER_SKIP}default`, descriptor?.value),
      ).toBe(true);
    });

    it("returns ok without checking database or redis", () => {
      const { controller, prisma, redis } = createController();

      const result = controller.live();

      expect(result).toEqual({
        status: "ok",
        uptime: 6789,
        timestamp: expect.any(String),
      });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(redis.getClient).not.toHaveBeenCalled();
    });
  });

  describe("check", () => {
    beforeEach(() => {
      vi.spyOn(process, "uptime").mockReturnValue(12345);
    });

    it("is marked @Public and @SkipThrottle so Redis outages never block diagnostics", () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HealthController.prototype,
        "check",
      );
      expect(descriptor).toBeDefined();
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, descriptor?.value)).toBe(true);
      expect(
        Reflect.getMetadata(`${THROTTLER_SKIP}default`, descriptor?.value),
      ).toBe(true);
    });

    it("returns ok with all services connected", async () => {
      const { controller, prisma, redis } = createController();
      prisma.$queryRaw.mockResolvedValue([{ "1": 1 }]);
      redis.getClient.mockReturnValue({
        ping: vi.fn().mockResolvedValue("PONG"),
      });

      const result = await controller.check();

      expect(result.status).toBe("ok");
      expect(result.services.database).toEqual({
        status: "connected",
        latency: expect.any(Number),
      });
      expect(result.services.redis).toEqual({
        status: "connected",
        latency: expect.any(Number),
      });
      expect(result.uptime).toBe(12345);
      expect(result.timestamp).toEqual(expect.any(String));
    });

    it("handles database failure gracefully", async () => {
      const { controller, prisma, redis } = createController();
      prisma.$queryRaw.mockRejectedValue(new Error("db down"));
      redis.getClient.mockReturnValue({
        ping: vi.fn().mockResolvedValue("PONG"),
      });

      const result = await controller.check();

      expect(result.status).toBe("unhealthy");
      expect(result.services.database).toEqual({ status: "disconnected" });
      expect(result.services.redis.status).toBe("connected");
    });

    it("handles redis failure gracefully", async () => {
      const { controller, prisma, redis } = createController();
      prisma.$queryRaw.mockResolvedValue([{ "1": 1 }]);
      redis.getClient.mockReturnValue({
        ping: vi.fn().mockRejectedValue(new Error("redis down")),
      });

      const result = await controller.check();

      expect(result.status).toBe("unhealthy");
      expect(result.services.database.status).toBe("connected");
      expect(result.services.redis).toEqual({ status: "disconnected" });
    });

    it("handles both services failing", async () => {
      const { controller, prisma, redis } = createController();
      prisma.$queryRaw.mockRejectedValue(new Error("db down"));
      redis.getClient.mockReturnValue({
        ping: vi.fn().mockRejectedValue(new Error("redis down")),
      });

      const result = await controller.check();

      expect(result.status).toBe("unhealthy");
      expect(result.services.database).toEqual({ status: "disconnected" });
      expect(result.services.redis).toEqual({ status: "disconnected" });
    });
  });

  describe("monitoring", () => {
    it("returns cached room count when cache has valid value", async () => {
      const { controller, prisma, redis } = createController();
      redis.get.mockResolvedValue("12");

      const result = await controller.monitoring();

      expect(result.roomCount).toBe(12);
      expect(prisma.room.count).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("queries DB and caches when cache is missing", async () => {
      const { controller, prisma, redis } = createController();
      redis.get.mockResolvedValue(null);
      prisma.room.count.mockResolvedValue(7);
      redis.set.mockResolvedValue(undefined);

      const result = await controller.monitoring();

      expect(result.roomCount).toBe(7);
      expect(prisma.room.count).toHaveBeenCalledWith({
        where: {
          status: {
            in: [
              RoomStatus.WAITING,
              RoomStatus.COUNTDOWN,
              RoomStatus.STARTING,
              RoomStatus.IN_GAME,
            ],
          },
        },
      });
      expect(redis.set).toHaveBeenCalledWith(
        "health:active-room-count",
        "7",
        5,
      );
    });

    it("falls back to DB when cached value is invalid", async () => {
      const { controller, prisma, redis } = createController();
      redis.get.mockResolvedValue("not-a-number");
      prisma.room.count.mockResolvedValue(3);

      const result = await controller.monitoring();

      expect(result.roomCount).toBe(3);
      expect(prisma.room.count).toHaveBeenCalledTimes(1);
    });

    it("falls back to DB when cache read fails", async () => {
      const { controller, prisma, redis } = createController();
      redis.get.mockRejectedValue(new Error("redis down"));
      prisma.room.count.mockResolvedValue(9);

      const result = await controller.monitoring();

      expect(result.roomCount).toBe(9);
      expect(prisma.room.count).toHaveBeenCalledTimes(1);
    });

    it("still returns DB count when cache write fails", async () => {
      const { controller, prisma, redis } = createController();
      redis.get.mockResolvedValue(null);
      prisma.room.count.mockResolvedValue(4);
      redis.set.mockRejectedValue(new Error("write failed"));

      const result = await controller.monitoring();

      expect(result.roomCount).toBe(4);
      expect(prisma.room.count).toHaveBeenCalledTimes(1);
    });

    it("returns null cpuUsage on first call (cold start)", async () => {
      const { controller, prisma, redis } = createController();
      prisma.room.count.mockResolvedValue(0);
      redis.get.mockResolvedValue(null);

      const result = await controller.monitoring();

      expect(result.cpuUsage).toBeNull();
    });

    it("calculates delta CPU usage from mocked process.cpuUsage and Date.now", async () => {
      const { controller, prisma, redis } = createController();
      prisma.room.count.mockResolvedValue(0);
      redis.get.mockResolvedValue(null);

      const cpuSpy = vi.spyOn(process, "cpuUsage");
      const nowSpy = vi.spyOn(Date, "now");

      nowSpy.mockReturnValueOnce(1_000_000);
      cpuSpy.mockReturnValueOnce({ user: 1_000_000, system: 500_000 });
      await controller.monitoring();

      nowSpy.mockReturnValueOnce(1_001_000);
      cpuSpy.mockReturnValueOnce({ user: 1_200_000, system: 600_000 });
      const result = await controller.monitoring();

      const deltaCpuMicros = 1_200_000 + 600_000 - (1_000_000 + 500_000);
      const elapsedMs = 1_001_000 - 1_000_000;
      const numCpus = os.cpus().length;
      // Plan A: cpuUsage is reported as "% of 1 core".
      const expected = Math.min(
        100 * numCpus,
        (deltaCpuMicros / 1000 / elapsedMs) * 100,
      );

      expect(result.cpuUsage).not.toBeNull();
      expect(result.cpuUsage).toBeCloseTo(expected, 5);
    });

    it("caps delta CPU usage at 100 * numCpus (fully loaded host)", async () => {
      const { controller, prisma, redis } = createController();
      prisma.room.count.mockResolvedValue(0);
      redis.get.mockResolvedValue(null);

      const cpuSpy = vi.spyOn(process, "cpuUsage");
      const nowSpy = vi.spyOn(Date, "now");

      nowSpy.mockReturnValueOnce(1_000_000);
      cpuSpy.mockReturnValueOnce({ user: 0, system: 0 });
      await controller.monitoring();

      nowSpy.mockReturnValueOnce(1_001_000);
      cpuSpy.mockReturnValueOnce({
        user: 1_000_000_000,
        system: 1_000_000_000,
      });
      const result = await controller.monitoring();

      const numCpus = os.cpus().length;
      expect(result.cpuUsage).toBe(100 * numCpus);
    });

    it("exposes raw rssBytes / totalMemBytes alongside legacy MB fields", async () => {
      const { controller, prisma, redis } = createController();
      prisma.room.count.mockResolvedValue(0);
      redis.get.mockResolvedValue(null);

      const result = await controller.monitoring();

      expect(typeof result.rssBytes).toBe("number");
      expect(result.rssBytes).toBeGreaterThan(0);
      expect(typeof result.totalMemBytes).toBe("number");
      expect(result.totalMemBytes).toBeGreaterThan(0);
      expect(result.memoryUsageMb).toBe(
        Math.round(result.rssBytes / (1024 * 1024)),
      );
      expect(result.totalMemoryMb).toBe(
        Math.round(result.totalMemBytes / (1024 * 1024)),
      );
      expect(result.numCpus).toBe(os.cpus().length);
    });

    it("isolates CPU tracking between sampler instances", async () => {
      // In production all controllers share a single CpuSamplerService
      // (Nest DI singleton). In tests we construct a fresh sampler per
      // controller so this verifies that the sampler — not the
      // controller — owns the baseline state.
      const { controller: c1, prisma: p1, redis: r1 } = createController();
      const { controller: c2, prisma: p2, redis: r2 } = createController();
      p1.room.count.mockResolvedValue(0);
      p2.room.count.mockResolvedValue(0);
      r1.get.mockResolvedValue(null);
      r2.get.mockResolvedValue(null);

      await c1.monitoring();
      await c1.monitoring();

      const r2First = await c2.monitoring();

      expect(r2First.cpuUsage).toBeNull();
    });
  });

  describe("clusterHealth", () => {
    it("is not public and requires admin role metadata", () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HealthController.prototype,
        "clusterHealth",
      );

      expect(descriptor).toBeDefined();
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, descriptor?.value),
      ).toBeUndefined();
      expect(Reflect.getMetadata(ROLES_KEY, descriptor?.value)).toEqual([
        Role.ADMIN,
      ]);
    });

    it("reports node identity, owned matches, and local socket count", async () => {
      process.env.NODE_ENV = "production";
      process.env.INSTANCE_ID = "api-1";

      const { controller, cluster, matchOwnership } = createController();
      matchOwnership.getOwnedMatchIds.mockReturnValue(["match-a", "match-b"]);
      cluster.getLocalSocketCount.mockReturnValue(42);

      const result = await controller.clusterHealth();

      expect(result.nodeId).toBe("test-node");
      expect(result.ownedMatches).toEqual(["match-a", "match-b"]);
      expect(result.socketCount).toBe(42);
      expect(typeof result.uptime).toBe("number");
      expect(result.timestamp).toEqual(expect.any(String));
    });

    it("hides the cluster endpoint in single-node production", async () => {
      process.env.NODE_ENV = "production";
      delete process.env.INSTANCE_ID;

      const { controller } = createController();

      await expect(controller.clusterHealth()).rejects.toThrow(
        NotFoundException,
      );
    });

    describe("clusterHealth Integration/E2E", () => {
      let app: NestFastifyApplication;
      let originalNodeEnv: string | undefined;
      let originalInstanceId: string | undefined;

      const mockPrismaService = {
        room: {
          count: vi.fn(),
        },
        $queryRaw: vi.fn(),
      };

      const mockRedisService = {
        get: vi.fn(),
        set: vi.fn().mockResolvedValue(undefined),
        getClient: vi.fn().mockReturnValue({
          ping: vi.fn().mockResolvedValue("PONG"),
        }),
      };

      const mockCpuSampler = {
        sample: vi.fn().mockReturnValue(12.5),
      };

      const mockEventLoopLag = {
        sample: vi.fn().mockReturnValue(null),
        getCachedLagSnapshot: vi.fn().mockReturnValue(null),
      };

      const mockCluster = {
        nodeId: "test-node",
        getLocalSocketCount: vi.fn().mockReturnValue(0),
      };

      const mockMatchOwnership = {
        getOwnedMatchIds: vi.fn().mockReturnValue([]),
        computeMaxSkew: vi.fn().mockResolvedValue(0),
      };

      const mockAuthService = {
        verifyToken: vi.fn((token: string) => {
          if (token === "valid-admin-token") {
            return { userId: "admin-1", username: "admin", role: Role.ADMIN };
          }
          if (token === "valid-user-token") {
            return { userId: "user-1", username: "user", role: Role.GUEST };
          }
          throw new UnauthorizedException("Invalid or expired token");
        }),
      };

      beforeAll(async () => {
        originalNodeEnv = process.env.NODE_ENV;
        originalInstanceId = process.env.INSTANCE_ID;
        process.env.NODE_ENV = "test";

        const moduleRef = await Test.createTestingModule({
          controllers: [HealthController],
          providers: [
            { provide: PrismaService, useValue: mockPrismaService },
            { provide: RedisService, useValue: mockRedisService },
            { provide: CpuSamplerService, useValue: mockCpuSampler },
            { provide: EventLoopLagService, useValue: mockEventLoopLag },
            { provide: ClusterService, useValue: mockCluster },
            { provide: MatchOwnershipService, useValue: mockMatchOwnership },
            { provide: AuthService, useValue: mockAuthService },
            {
              provide: APP_GUARD,
              useClass: JwtAuthGuard,
            },
            {
              provide: APP_GUARD,
              useClass: RolesGuard,
            },
          ],
        }).compile();

        app = moduleRef.createNestApplication<NestFastifyApplication>(
          new FastifyAdapter(),
        );
        app.setGlobalPrefix("api");
        app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
        await app.init();
      });

      beforeEach(() => {
        // The OUTER afterEach restores NODE_ENV/INSTANCE_ID after EVERY test,
        // which would undo the one-time beforeAll setup above for the second
        // test onward. Re-assert the environment before each test so every
        // test in this block is independent of that restoration.
        process.env.NODE_ENV = "test";
        delete process.env.INSTANCE_ID;
      });

      afterAll(async () => {
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;

        if (originalInstanceId === undefined) delete process.env.INSTANCE_ID;
        else process.env.INSTANCE_ID = originalInstanceId;

        await app.close();
      });

      it("returns 200 OK from /api/v1/health/live without querying dependencies", async () => {
        mockPrismaService.$queryRaw.mockRejectedValueOnce(new Error("db down"));
        mockRedisService.getClient.mockReturnValueOnce({
          ping: vi.fn().mockRejectedValueOnce(new Error("redis down")),
        });

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/live",
        });
        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.status).toBe("ok");
        expect(typeof body.uptime).toBe("number");
        expect(mockPrismaService.$queryRaw).not.toHaveBeenCalled();
      });

      it("returns 200 OK with diagnostics from /api/v1/health when database and redis are connected", async () => {
        mockPrismaService.$queryRaw.mockResolvedValueOnce([{ "1": 1 }]);
        mockRedisService.getClient.mockReturnValueOnce({
          ping: vi.fn().mockResolvedValueOnce("PONG"),
        });

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health",
        });
        expect(res.statusCode).toBe(200);
        const body = JSON.parse(res.body);
        expect(body.status).toBe("ok");
        expect(body.services.database).toEqual({
          status: "connected",
          latency: expect.any(Number),
        });
        expect(body.services.redis).toEqual({
          status: "connected",
          latency: expect.any(Number),
        });
      });

      it("returns 503 with diagnostics from /api/v1/health when database fails", async () => {
        mockPrismaService.$queryRaw.mockRejectedValueOnce(new Error("db down"));
        mockRedisService.getClient.mockReturnValueOnce({
          ping: vi.fn().mockResolvedValueOnce("PONG"),
        });

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health",
        });
        expect(res.statusCode).toBe(503);
        const body = JSON.parse(res.body);
        expect(body.status).toBe("unhealthy");
        expect(body.services.database).toEqual({ status: "disconnected" });
        expect(body.services.redis).toEqual({
          status: "connected",
          latency: expect.any(Number),
        });
      });

      it("returns 503 with diagnostics from /api/v1/health when redis fails", async () => {
        mockPrismaService.$queryRaw.mockResolvedValueOnce([{ "1": 1 }]);
        mockRedisService.getClient.mockReturnValueOnce({
          ping: vi.fn().mockRejectedValueOnce(new Error("redis down")),
        });

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health",
        });
        expect(res.statusCode).toBe(503);
        const body = JSON.parse(res.body);
        expect(body.status).toBe("unhealthy");
        expect(body.services.database).toEqual({
          status: "connected",
          latency: expect.any(Number),
        });
        expect(body.services.redis).toEqual({ status: "disconnected" });
      });

      it("returns 503 with diagnostics from /api/v1/health when both dependencies fail", async () => {
        mockPrismaService.$queryRaw.mockRejectedValueOnce(new Error("db down"));
        mockRedisService.getClient.mockReturnValueOnce({
          ping: vi.fn().mockRejectedValueOnce(new Error("redis down")),
        });

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health",
        });
        expect(res.statusCode).toBe(503);
        const body = JSON.parse(res.body);
        expect(body.status).toBe("unhealthy");
        expect(body.services.database).toEqual({ status: "disconnected" });
        expect(body.services.redis).toEqual({ status: "disconnected" });
      });

      it("returns 401 Unauthorized for anonymous requests", async () => {
        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/cluster",
        });
        expect(res.statusCode).toBe(401);
      });

      it("returns 403 Forbidden for authenticated non-admin requests", async () => {
        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/cluster",
          headers: {
            authorization: "Bearer valid-user-token",
          },
        });
        expect(res.statusCode).toBe(403);
      });

      it("returns 200 OK for admin requests", async () => {
        mockMatchOwnership.getOwnedMatchIds.mockReturnValue(["match-x"]);
        mockCluster.getLocalSocketCount.mockReturnValue(5);

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/cluster",
          headers: {
            authorization: "Bearer valid-admin-token",
          },
        });
        expect(res.statusCode).toBe(200);

        const body = JSON.parse(res.body);
        expect(body.nodeId).toBe("test-node");
        expect(body.ownedMatches).toEqual(["match-x"]);
        expect(body.socketCount).toBe(5);
      });
    });
  });

  describe("metrics", () => {
    it("is marked @SkipThrottle so scrapers are never rate-limited", () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HealthController.prototype,
        "metrics",
      );
      expect(descriptor).toBeDefined();
      expect(
        Reflect.getMetadata(`${THROTTLER_SKIP}default`, descriptor?.value),
      ).toBe(true);
    });

    it("exports Prometheus text format using non-destructive lag snapshot without calling sample()", async () => {
      const { controller, prisma, redis, eventLoopLag, runtimeMetrics } =
        createController();
      redis.get.mockResolvedValue("4");
      eventLoopLag.getCachedLagSnapshot.mockReturnValue({
        maxMs: 42.5,
        meanMs: 6.25,
        p99Ms: 31.0,
      });
      runtimeMetrics.onSocketConnected("s1");
      runtimeMetrics.onSocketConnected("s2");
      runtimeMetrics.recordWsEventHandled();
      runtimeMetrics.recordWsEventRateLimited();
      runtimeMetrics.recordWsEventShed();

      let sentBody = "";
      const reply = {
        header: vi.fn().mockReturnThis(),
        code: vi.fn().mockReturnThis(),
        send: vi.fn((body: string) => {
          sentBody = body;
          return reply;
        }),
      };

      await controller.metrics(reply as never);

      expect(eventLoopLag.sample).not.toHaveBeenCalled();
      expect(eventLoopLag.getCachedLagSnapshot).toHaveBeenCalledTimes(1);
      expect(prisma.room.count).not.toHaveBeenCalled();
      expect(reply.header).toHaveBeenCalledWith(
        "Content-Type",
        PROMETHEUS_CONTENT_TYPE,
      );
      expect(reply.code).toHaveBeenCalledWith(200);
      expect(sentBody).toContain("arena_process_resident_memory_bytes ");
      expect(sentBody).toContain("arena_process_heap_used_bytes ");
      expect(sentBody).toContain("arena_event_loop_lag_max_ms 42.5");
      expect(sentBody).toContain("arena_event_loop_lag_mean_ms 6.25");
      expect(sentBody).toContain("arena_event_loop_lag_p99_ms 31");
      expect(sentBody).toContain("arena_ws_connections_active 2");
      expect(sentBody).toContain("arena_ws_events_handled_total 1");
      expect(sentBody).toContain("arena_ws_events_rate_limited_total 1");
      expect(sentBody).toContain("arena_ws_events_shed_total 1");
      expect(sentBody).toContain("arena_ws_backpressure_active 0");
      expect(sentBody).toContain("arena_active_rooms 4");
    });

    describe("metrics Integration/E2E", () => {
      let app: NestFastifyApplication;
      let originalNodeEnv: string | undefined;

      const mockPrismaService = {
        room: { count: vi.fn().mockResolvedValue(3) },
        $queryRaw: vi.fn(),
      };
      const mockRedisService = {
        get: vi.fn().mockResolvedValue("3"),
        set: vi.fn().mockResolvedValue(undefined),
        getClient: vi.fn().mockReturnValue({
          ping: vi.fn().mockResolvedValue("PONG"),
        }),
      };
      const mockCpuSampler = {
        sample: vi.fn().mockReturnValue(10),
      };
      const mockEventLoopLag = {
        sample: vi.fn().mockReturnValue(null),
        getCachedLagSnapshot: vi.fn().mockReturnValue({
          maxMs: 310,
          meanMs: 25,
          p99Ms: 290,
        }),
      };
      const mockCluster = {
        nodeId: "test-node",
        getLocalSocketCount: vi.fn().mockReturnValue(0),
      };
      const mockMatchOwnership = {
        getOwnedMatchIds: vi.fn().mockReturnValue([]),
        computeMaxSkew: vi.fn().mockResolvedValue(0),
      };
      const runtimeMetrics = new RuntimeMetricsService();
      const mockAuthService = {
        verifyToken: vi.fn((token: string) => {
          if (token === "valid-admin-token") {
            return { userId: "admin-1", username: "admin", role: Role.ADMIN };
          }
          if (token === "valid-user-token") {
            return { userId: "user-1", username: "user", role: Role.GUEST };
          }
          throw new UnauthorizedException("Invalid or expired token");
        }),
      };

      beforeAll(async () => {
        originalNodeEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = "test";

        const moduleRef = await Test.createTestingModule({
          controllers: [HealthController],
          providers: [
            { provide: PrismaService, useValue: mockPrismaService },
            { provide: RedisService, useValue: mockRedisService },
            { provide: CpuSamplerService, useValue: mockCpuSampler },
            { provide: EventLoopLagService, useValue: mockEventLoopLag },
            { provide: ClusterService, useValue: mockCluster },
            { provide: MatchOwnershipService, useValue: mockMatchOwnership },
            { provide: RuntimeMetricsService, useValue: runtimeMetrics },
            { provide: AuthService, useValue: mockAuthService },
            { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
            { provide: APP_GUARD, useClass: JwtAuthGuard },
            { provide: APP_GUARD, useClass: RolesGuard },
          ],
        }).compile();

        app = moduleRef.createNestApplication<NestFastifyApplication>(
          new FastifyAdapter(),
        );
        app.setGlobalPrefix("api");
        app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
        await app.init();
      });

      beforeEach(() => {
        delete process.env.METRICS_PUBLIC;
        delete process.env.GATEWAY_OVERLOAD_LAG_MS;
        mockRedisService.get.mockResolvedValue("3");
        mockEventLoopLag.getCachedLagSnapshot.mockReturnValue({
          maxMs: 310,
          meanMs: 25,
          p99Ms: 290,
        });
        mockAuthService.verifyToken.mockImplementation((token: string) => {
          if (token === "valid-admin-token") {
            return { userId: "admin-1", username: "admin", role: Role.ADMIN };
          }
          if (token === "valid-user-token") {
            return { userId: "user-1", username: "user", role: Role.GUEST };
          }
          throw new UnauthorizedException("Invalid or expired token");
        });
      });

      afterAll(async () => {
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;
        await app.close();
      });

      it("returns 401 for anonymous requests when METRICS_PUBLIC is not enabled", async () => {
        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/metrics",
        });
        expect(res.statusCode).toBe(401);
      });

      it("returns 403 for non-admin users when METRICS_PUBLIC is not enabled", async () => {
        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/metrics",
          headers: { authorization: "Bearer valid-user-token" },
        });
        expect(res.statusCode).toBe(403);
      });

      it("returns raw Prometheus text bypassing TransformInterceptor for admin requests", async () => {
        runtimeMetrics.onSocketConnected("sock-1");
        runtimeMetrics.recordWsEventHandled();

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/metrics",
          headers: { authorization: "Bearer valid-admin-token" },
        });

        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toBe(PROMETHEUS_CONTENT_TYPE);
        expect(res.body.startsWith("# HELP ")).toBe(true);
        expect(res.body).not.toContain('"success":true');
        expect(res.body).toContain("arena_ws_connections_active 1");
        expect(res.body).toContain("arena_ws_backpressure_active 1");
        expect(res.body).toContain("arena_active_rooms 3");
      });

      it("allows unauthenticated Prometheus scraping when METRICS_PUBLIC=true", async () => {
        process.env.METRICS_PUBLIC = "true";

        const res = await app.inject({
          method: "GET",
          url: "/api/v1/health/metrics",
        });

        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toBe(PROMETHEUS_CONTENT_TYPE);
        expect(res.body).toContain("arena_event_loop_lag_p99_ms 290");
      });

      it("falls back to cluster local socket count and runtimeMetrics backpressure when lag snapshot is null", async () => {
        const {
          prisma,
          redis,
          cpuSampler,
          eventLoopLag,
          cluster,
          matchOwnership,
        } = createController();
        const controller = new HealthController(
          prisma as never,
          redis as never,
          cpuSampler,
          eventLoopLag as never,
          cluster as never,
          matchOwnership as never,
        );
        vi.mocked(cluster.getLocalSocketCount).mockReturnValue(7);
        vi.mocked(redis.get).mockResolvedValue("4");
        (
          eventLoopLag as unknown as { getCachedLagSnapshot?: () => unknown }
        ).getCachedLagSnapshot = vi.fn().mockReturnValue(null);

        const sent: { body?: string; status?: number; header?: string } = {};
        const reply = {
          header: vi.fn((_k: string, v: string) => {
            sent.header = v;
            return reply;
          }),
          code: vi.fn((code: number) => {
            sent.status = code;
            return reply;
          }),
          send: vi.fn((body: string) => {
            sent.body = body;
            return reply;
          }),
        };

        await controller.metrics(reply as never);

        expect(sent.status).toBe(200);
        expect(sent.header).toBe(PROMETHEUS_CONTENT_TYPE);
        expect(sent.body).toContain("arena_ws_connections_active 7");
        expect(sent.body).toContain("arena_ws_backpressure_active 0");
        expect(sent.body).toContain("arena_event_loop_lag_p99_ms 0");
        expect(sent.body).toContain("arena_active_rooms 4");

        // With runtimeMetrics present and lag === null, falls back to metricsSnapshot.backpressureActive
        const runtimeMetrics = new RuntimeMetricsService();
        runtimeMetrics.setBackpressureActive(true);
        const controllerWithMetrics = new HealthController(
          prisma as never,
          redis as never,
          cpuSampler,
          eventLoopLag as never,
          cluster as never,
          matchOwnership as never,
          runtimeMetrics,
        );
        vi.mocked(redis.get).mockResolvedValue("4");
        await controllerWithMetrics.metrics(reply as never);
        expect(sent.body).toContain("arena_ws_backpressure_active 1");
      });
    });
  });
});
