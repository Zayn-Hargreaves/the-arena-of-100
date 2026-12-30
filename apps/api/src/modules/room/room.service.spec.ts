import {
  RoomService,
  DEFAULT_ACTIVE_ROOMS_LIMIT,
  MAX_ACTIVE_ROOMS_LIMIT,
} from "./room.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { RoomStatus, ErrorCode } from "@arena/shared";

describe("RoomService", () => {
  let service: RoomService;
  let prisma: PrismaService;
  let redis: RedisService;

  beforeEach(() => {
    prisma = {
      room: {
        create: vi.fn(),
        findUnique: vi.fn(),
        findMany: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
        delete: vi.fn(),
      },
      roomPlayer: {
        create: vi.fn(),
        deleteMany: vi.fn(),
        findMany: vi.fn(),
        // Used by the WAITING join branch to count players under the
        // FOR UPDATE row lock.
        count: vi.fn().mockResolvedValue(0),
        // Used by the WAITING join branch to re-check membership under
        // the row lock. Defaults to null (no concurrent insert) so
        // existing tests don't need to mock it unless they want to
        // exercise the double-join no-op-rejoin path.
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      match: {
        count: vi.fn().mockResolvedValue(0),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        // Used by disbandRoom to capture non-FINISHED match IDs before the
        // bulk updateMany (updateMany does not return modified rows).
        findMany: vi.fn().mockResolvedValue([]),
      },
      eventLog: {
        create: vi.fn().mockResolvedValue({}),
      },
      // $transaction supports two forms:
      //   1. Array form (legacy) — used by some tests for disbandRoom.
      //   2. Function form (interactive) — used by joinRoom for atomic
      //      capacity checks. We invoke the function with the same
      //      `prisma` mock so `tx.$queryRaw` and `tx.roomPlayer.count`
      //      resolve through the same vi.fn() instances the test setup
      //      already configures.
      $transaction: vi.fn((arg) =>
        typeof arg === "function" ? arg(prisma) : Promise.all(arg),
      ),
      $queryRaw: vi.fn(),
    } as unknown as PrismaService;
    redis = {
      hget: vi.fn().mockResolvedValue(null),
      hgetall: vi.fn().mockResolvedValue({}),
      hset: vi.fn().mockResolvedValue(undefined),
      hsetnx: vi.fn().mockResolvedValue(true),
      hincrby: vi.fn().mockResolvedValue(1),
      hdel: vi.fn().mockResolvedValue(0),
      setJSON: vi.fn(),
      getJSON: vi.fn(),
      sadd: vi.fn(),
      srem: vi.fn(),
      smembers: vi.fn().mockResolvedValue([]),
      set: vi.fn(),
      get: vi.fn().mockResolvedValue(null),
      mget: vi.fn().mockResolvedValue([]),
      setIfAbsent: vi.fn().mockResolvedValue(true),
      del: vi.fn(),
      exists: vi.fn(),
      incr: vi.fn().mockResolvedValue(1),
      eval: vi.fn().mockResolvedValue(0),
      // Used by disbandRoom via clearPersistedCountdown, which issues a
      // raw ioredis multi().del().srem().exec() pipeline.
      getClient: vi.fn().mockReturnValue({
        multi: vi.fn(() => {
          const chain: any = {};
          chain.del = vi.fn(() => chain);
          chain.srem = vi.fn(() => chain);
          chain.exec = vi.fn().mockResolvedValue([
            [null, 1],
            [null, 1],
          ]);
          return chain;
        }),
      }),
    } as unknown as RedisService;
    service = new RoomService(prisma, redis);
  });

  describe("createRoom", () => {
    it("creates room in DB and caches in Redis", async () => {
      const mockRoom = {
        id: "r1",
        code: "ABC123",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      const result = await service.createRoom("u1", "PUBLIC", 100);

      expect(prisma.room.create).toHaveBeenCalled();
      expect(prisma.roomPlayer.create).toHaveBeenCalledWith({
        data: { roomId: "r1", userId: "u1" },
      });
      expect(redis.sadd).toHaveBeenCalledWith("room:r1:players", "u1");
      expect(redis.hset).toHaveBeenCalledWith(
        "room:r1",
        expect.objectContaining({
          id: "r1",
          code: "ABC123",
          playerCount: "1",
        }),
        3600,
      );
      expect(result).toEqual(mockRoom);
    });

    it.each([NaN, undefined])(
      "falls back to default maxPlayers when maxPlayers is %s",
      async (val) => {
        const mockRoom = {
          id: "r1",
          code: "ABC",
          status: RoomStatus.WAITING,
          maxPlayers: 100,
          players: [],
        };
        vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
        vi.spyOn(service, "getRoom").mockResolvedValue(mockRoom as any);

        const result = await service.createRoom("u1", "PUBLIC", val);

        expect(prisma.room.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              maxPlayers: 100,
            }),
          }),
        );
        expect(result.maxPlayers).toBe(100);
      },
    );

    it("auto-leaves previous active rooms atomically when creating new room", async () => {
      const mockRoom = {
        id: "r2",
        code: "DEF456",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r1" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("u1", "PUBLIC", 100);

      expect(prisma.room.create).toHaveBeenCalled();
      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { userId: "u1", roomId: "r1" },
      });
      expect(redis.srem).toHaveBeenCalledWith("room:r1:players", "u1");
    });

    it("only cleans up rooms whose membership was actually deleted by this transaction", async () => {
      const mockRoom = {
        id: "r3",
        code: "GHI789",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r1" },
        { roomId: "r2" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany)
        .mockResolvedValueOnce({ count: 0 } as any)
        .mockResolvedValueOnce({ count: 1 } as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("u1", "PUBLIC", 100);

      expect(redis.srem).toHaveBeenCalledTimes(1);
      expect(redis.srem).toHaveBeenCalledWith("room:r2:players", "u1");
      expect(redis.srem).not.toHaveBeenCalledWith("room:r1:players", "u1");
    });

    it("transfers hostId when host auto-leaves a PRIVATE WAITING room with remaining players", async () => {
      const mockRoom = {
        id: "r-new",
        code: "NEW123",
        status: RoomStatus.WAITING,
        hostId: "host-1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-priv" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "host-1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce({
        userId: "u-next",
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      const hook = vi.fn().mockResolvedValue(undefined);
      service.setOnAutoLeftRooms(hook);

      await service.createRoom("host-1", "PUBLIC", 100);

      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r-priv" },
        data: { hostId: "u-next", hostVersion: { increment: 1 } },
      });
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("incr"),
        ["room:r-priv", "room:r-priv:snapshot-fence"],
        ["3600"],
      );
      expect(hook).toHaveBeenCalledWith(
        [
          {
            roomId: "r-priv",
            count: 1,
            metadataChanged: true,
            newHostId: "u-next",
          },
        ],
        "host-1",
      );
    });

    it("marks a PRIVATE WAITING room FINISHED when host auto-leaves with no remaining players", async () => {
      const mockRoom = {
        id: "r-new2",
        code: "NEW456",
        status: RoomStatus.WAITING,
        hostId: "host-1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-empty" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "host-1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("host-1", "PUBLIC", 100);

      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r-empty" },
        data: { status: RoomStatus.FINISHED },
      });
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("incr"),
        ["room:r-empty", "room:r-empty:snapshot-fence"],
        ["3600"],
      );
    });

    it("skips Redis cleanup when atomic auto-leave deletes 0 rows", async () => {
      const mockRoom = {
        id: "r2",
        code: "DEF456",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r1" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 0,
      } as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("u1", "PUBLIC", 100);

      expect(redis.srem).not.toHaveBeenCalled();
    });

    it("logs warning and succeeds when Redis cleanup for auto-left room fails", async () => {
      const mockRoom = {
        id: "r2",
        code: "DEF456",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-err" },
        { roomId: "r-str" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany)
        .mockResolvedValueOnce({ count: 1 } as any)
        .mockResolvedValueOnce({ count: 1 } as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);
      vi.mocked(redis.srem)
        .mockRejectedValueOnce(new Error("redis down"))
        .mockRejectedValueOnce("string-redis-error" as any);
      const warnSpy = vi.spyOn((service as any).logger, "warn");

      const result = await service.createRoom("u1", "PUBLIC", 100);

      expect(result.id).toBe("r2");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to clean up Redis state for auto-left room r-err (user u1): redis down",
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to clean up Redis state for auto-left room r-str (user u1): string-redis-error",
        ),
      );
    });

    it("invokes registered auto-leave lifecycle hook for both REST and socket callers", async () => {
      const hook = vi.fn().mockResolvedValue(undefined);
      service.setOnAutoLeftRooms(hook);
      expect(service.hasOnAutoLeftRooms()).toBe(true);

      const mockRoom = {
        id: "r-hook-new",
        code: "HOOK01",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-hook-old" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.IN_GAME, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("u1", "PUBLIC", 100);

      expect(hook).toHaveBeenCalledWith(
        [{ roomId: "r-hook-old", count: 1, metadataChanged: false }],
        "u1",
      );
    });

    it("skips auto-leaving prior rooms when skipAutoLeave is true", async () => {
      const hook = vi.fn().mockResolvedValue(undefined);
      service.setOnAutoLeftRooms(hook);
      const mockRoom = {
        id: "r-mm-new",
        code: "MM0001",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("u1", "PUBLIC", 100, 15, "ALL", {
        skipAutoLeave: true,
      });

      expect(prisma.roomPlayer.findMany).not.toHaveBeenCalled();
      expect(prisma.roomPlayer.deleteMany).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.stringContaining("pg_advisory_xact_lock_shared"),
        ]),
        "system-reset",
      );
      expect(hook).not.toHaveBeenCalled();
    });

    it("acquires a user-level advisory lock before reading prior active rooms", async () => {
      const mockRoom = {
        id: "r-lock-new",
        code: "LCK001",
        status: RoomStatus.WAITING,
        hostId: "u-lock",
        maxPlayers: 100,
        currentMatchId: null,
      };
      const callOrder: string[] = [];
      vi.mocked(prisma.$queryRaw).mockImplementation((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const sql = strings.join(" ");
        if (sql.includes("pg_advisory_xact_lock")) {
          callOrder.push(`lock:${String(values[0])}`);
        }
        return [];
      }) as any);
      vi.mocked(prisma.room.create).mockImplementation((async () => {
        callOrder.push("createRoom");
        return mockRoom;
      }) as any);
      let inTx = false;
      vi.mocked(prisma.$transaction).mockImplementation((async (arg: any) => {
        if (typeof arg !== "function") return Promise.all(arg);
        inTx = true;
        try {
          return await arg(prisma);
        } finally {
          inTx = false;
        }
      }) as any);
      vi.mocked(prisma.roomPlayer.findMany).mockImplementation((async () => {
        callOrder.push(inTx ? "findMany" : "pre-findMany");
        return [];
      }) as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("u-lock", "PUBLIC", 100);

      expect(callOrder).toEqual([
        "pre-findMany",
        "lock:system-reset",
        "lock:room-membership:u-lock",
        "createRoom",
        "findMany",
      ]);
    });

    it("logs a warning and succeeds when onAutoLeftRooms hook throws", async () => {
      const hook = vi
        .fn()
        .mockRejectedValueOnce(new Error("hook boom"))
        .mockRejectedValueOnce("hook string boom");
      service.setOnAutoLeftRooms(hook);
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => undefined);

      const mockRoom = {
        id: "r-hook-fail",
        code: "HF0001",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-old-1" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.IN_GAME, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await expect(
        service.createRoom("u1", "PUBLIC", 100),
      ).resolves.toMatchObject({ id: "r-hook-fail" });
      await expect(
        service.createRoom("u1", "PUBLIC", 100),
      ).resolves.toMatchObject({ id: "r-hook-fail" });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("hook boom"),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("hook string boom"),
      );
    });

    it("locks prior room FOR UPDATE before deleting membership and transfers host using locked metadata", async () => {
      const mockRoom = {
        id: "r-new",
        code: "NEW999",
        status: RoomStatus.WAITING,
        hostId: "host-1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      const callOrder: string[] = [];
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        {
          roomId: "r-priv",
          // Stale metadata from before lock should be ignored.
          room: {
            type: "PUBLIC",
            status: RoomStatus.IN_GAME,
            hostId: "stale-host",
          },
        },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const sql = strings.join(" ");
        if (sql.includes("pg_advisory_xact_lock")) {
          callOrder.push(`user-lock:${String(values[0])}`);
          return [];
        }
        if (sql.includes('FROM "rooms"')) {
          callOrder.push(`room-lock:${String(values[0])}`);
          return [
            { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "host-1" },
          ];
        }
        return [];
      }) as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockImplementation((async () => {
        callOrder.push("deleteMany");
        return { count: 1 };
      }) as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockImplementation((async () => {
        callOrder.push("findNextHost");
        return { userId: "u-next" };
      }) as any);
      vi.mocked(prisma.room.update).mockImplementation((async () => {
        callOrder.push("updateHost");
        return {};
      }) as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("host-1", "PUBLIC", 100);

      expect(callOrder).toEqual([
        "user-lock:system-reset",
        "user-lock:room-membership:host-1",
        "room-lock:r-priv",
        "deleteMany",
        "findNextHost",
        "updateHost",
      ]);
      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r-priv" },
        data: { hostId: "u-next", hostVersion: { increment: 1 } },
      });
    });

    it("skips deleting membership when prior room disappears before FOR UPDATE lock", async () => {
      const mockRoom = {
        id: "r-new",
        code: "NEW998",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-gone" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (
        strings: TemplateStringsArray,
      ) => {
        const sql = strings.join(" ");
        if (sql.includes('FROM "rooms"')) {
          return [];
        }
        return [];
      }) as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("u1", "PUBLIC", 100);

      expect(prisma.roomPlayer.deleteMany).not.toHaveBeenCalled();
      expect(prisma.room.update).not.toHaveBeenCalled();
      expect(redis.srem).not.toHaveBeenCalled();
    });

    it("skips host transfer when locked room metadata is no longer WAITING or host changed", async () => {
      const mockRoom = {
        id: "r-new",
        code: "NEW997",
        status: RoomStatus.WAITING,
        hostId: "host-1",
        maxPlayers: 100,
        currentMatchId: null,
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        {
          roomId: "r-priv",
          room: {
            type: "PRIVATE",
            status: RoomStatus.WAITING,
            hostId: "host-1",
          },
        },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (
        strings: TemplateStringsArray,
      ) => {
        const sql = strings.join(" ");
        if (sql.includes('FROM "rooms"')) {
          return [
            { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "host-2" },
          ];
        }
        return [];
      }) as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.room.create).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);

      await service.createRoom("host-1", "PUBLIC", 100);

      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { userId: "host-1", roomId: "r-priv" },
      });
      expect(prisma.roomPlayer.findFirst).not.toHaveBeenCalled();
      expect(prisma.room.update).not.toHaveBeenCalled();
    });
  });

  describe("joinRoom", () => {
    it("joins WAITING room successfully as PLAYER and auto-leaves prior rooms atomically", async () => {
      const mockRoom = {
        id: "r2",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        players: [],
      };
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r1" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.room.findUnique).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r2", maxPlayers: 100, status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValue(0);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);
      vi.spyOn(service, "getRoom").mockResolvedValue(mockRoom as any);

      const result = await service.joinRoom("ABC", "u2");

      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { userId: "u2", roomId: "r1" },
      });
      expect(redis.srem).toHaveBeenCalledWith("room:r1:players", "u2");
      expect(result.joined).toBe(true);
      expect(result.joinedAs).toBe("PLAYER");
    });

    it("acquires the user-level advisory lock before locking the target room and removing prior rooms", async () => {
      const mockRoom = {
        id: "r2",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        players: [],
      };
      const callOrder: string[] = [];
      vi.mocked(prisma.room.findUnique).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const sql = strings.join(" ");
        if (sql.includes("pg_advisory_xact_lock")) {
          callOrder.push(`user-lock:${String(values[0])}`);
          return [];
        }
        if (sql.includes('FROM "rooms"')) {
          callOrder.push(`room-lock:${String(values[0])}`);
          return [{ id: "r2", maxPlayers: 100, status: RoomStatus.WAITING }];
        }
        return [];
      }) as any);
      let inTx = false;
      vi.mocked(prisma.$transaction).mockImplementation((async (arg: any) => {
        if (typeof arg !== "function") return Promise.all(arg);
        inTx = true;
        try {
          return await arg(prisma);
        } finally {
          inTx = false;
        }
      }) as any);
      vi.mocked(prisma.roomPlayer.findMany).mockImplementation((async () => {
        callOrder.push(inTx ? "findMany" : "pre-findMany");
        return [];
      }) as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValue(0);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);
      vi.spyOn(service, "getRoom").mockResolvedValue(mockRoom as any);

      await service.joinRoom("ABC", "u2");

      expect(callOrder).toEqual([
        "pre-findMany",
        "user-lock:room-membership:u2",
        "findMany",
        "room-lock:r2",
      ]);
    });

    it("locks target room and prior active rooms in ascending ID order to prevent cross-room deadlocks", async () => {
      const mockRoom = {
        id: "r-b",
        code: "BBB",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        players: [],
      };
      const lockOrder: string[] = [];
      vi.mocked(prisma.room.findUnique).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-c" },
        { roomId: "r-a" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const sql = strings.join(" ");
        if (sql.includes('FROM "rooms"')) {
          const roomId = String(values[0]);
          lockOrder.push(roomId);
          return [
            {
              id: roomId,
              maxPlayers: 100,
              status: RoomStatus.WAITING,
              type: "PUBLIC",
              hostId: "other-host",
            },
          ];
        }
        return [];
      }) as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValue(0);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);
      vi.spyOn(service, "getRoom").mockResolvedValue(mockRoom as any);

      await service.joinRoom("BBB", "u1");

      expect(lockOrder).toEqual(["r-a", "r-b", "r-c"]);
    });

    it("joins WAITING room successfully as PLAYER", async () => {
      const mockRoom = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        players: [],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(mockRoom as any);
      // WAITING branch: lock + count + create. The host is the only
      // existing RoomPlayer, so count returns 1.
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r1", maxPlayers: 100, status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValue(1);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);
      vi.mocked(redis.eval).mockResolvedValue(2);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u2");

      // The FOR UPDATE lock must have been acquired as the first
      // statement inside the transaction.
      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(prisma.roomPlayer.count).toHaveBeenCalledWith({
        where: { roomId: "r1" },
      });
      expect(prisma.roomPlayer.create).toHaveBeenCalled();
      expect(redis.sadd).toHaveBeenCalledWith("room:r1:players", "u2");
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("hincrby"),
        ["room:r1"],
        ["3600", expect.any(String), "0", "", "0", ""],
      );
      expect(result).toEqual({ id: "r1", joined: true, joinedAs: "PLAYER" });
    });

    it("joins successfully even if Redis fails to increment player count", async () => {
      const mockRoom = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        players: [],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r1", maxPlayers: 100, status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValue(1);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({} as any);
      vi.mocked(redis.eval).mockRejectedValue(
        new Error("Redis connection lost"),
      );
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u2");

      expect(prisma.roomPlayer.create).toHaveBeenCalled();
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("hincrby"),
        ["room:r1"],
        ["3600", expect.any(String), "0", "", "0", ""],
      );
      expect(result).toEqual({ id: "r1", joined: true, joinedAs: "PLAYER" });
    });

    it("throws ROOM_NOT_FOUND when room does not exist", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue(null);
      await expect(service.joinRoom("INVALID", "u1")).rejects.toMatchObject({
        code: ErrorCode.ROOM_NOT_FOUND,
      });
    });

    it("joins IN_GAME room as SPECTATOR (drop-in spectating baseline)", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.IN_GAME,
        players: [{ userId: "u1" }],
        maxPlayers: 100,
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u9");

      // Spectator must NOT trigger any DB write or playerCount bump —
      // they are a transient read-only viewer.
      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
      expect(redis.sadd).not.toHaveBeenCalled();
      expect(redis.incr).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: "r1",
        joined: false,
        joinedAs: "SPECTATOR",
      });
    });

    it("joins FINISHED room as SPECTATOR (drop-in spectating baseline)", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.FINISHED,
        players: [{ userId: "u1" }],
        maxPlayers: 100,
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u9");

      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
      expect(redis.sadd).not.toHaveBeenCalled();
      expect(redis.incr).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: "r1",
        joined: false,
        joinedAs: "SPECTATOR",
      });
    });

    it("keeps existing player as PLAYER on reconnect to IN_GAME room", async () => {
      // Regression: a player whose socket dropped mid-match must come
      // back as a player, not be demoted to spectator. The user-record
      // check runs before the status check.
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.IN_GAME,
      } as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue({
        id: "rp-1",
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u1");

      // Pre-transaction lookup must not load the entire players relation.
      expect(prisma.room.findUnique).toHaveBeenCalledWith({
        where: { code: "ABC" },
        select: { id: true, code: true, status: true },
      });
      // Reconnect is a no-op for the player table.
      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: "r1",
        joined: false,
        joinedAs: "PLAYER",
      });
    });

    it("keeps existing player as PLAYER on reconnect to FINISHED room", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.FINISHED,
      } as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue({
        id: "rp-1",
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u1");

      expect(result).toEqual({
        id: "r1",
        joined: false,
        joinedAs: "PLAYER",
      });
    });

    it("rejects COUNTDOWN join with ROOM_ALREADY_STARTED", async () => {
      // COUNTDOWN is a transient state right before launch; spectators
      // would arrive too late to be useful so we keep the strict reject
      // that pre-PR behaviour already had.
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.COUNTDOWN,
        players: [],
        maxPlayers: 100,
      } as any);

      await expect(service.joinRoom("ABC", "u9")).rejects.toMatchObject({
        code: ErrorCode.ROOM_ALREADY_STARTED,
      });
    });

    it("rejects STARTING join with ROOM_ALREADY_STARTED", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.STARTING,
        players: [],
        maxPlayers: 100,
      } as any);

      await expect(service.joinRoom("ABC", "u9")).rejects.toMatchObject({
        code: ErrorCode.ROOM_ALREADY_STARTED,
      });
    });

    it("throws ROOM_FULL when at capacity (WAITING)", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        status: RoomStatus.WAITING,
        maxPlayers: 1,
        players: [{ userId: "u1" }],
      } as any);
      // The WAITING branch locks the Room row then counts players
      // under that lock; the count is the source of truth for the
      // capacity check.
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r1", maxPlayers: 1, status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValue(1);

      await expect(service.joinRoom("ABC", "u2")).rejects.toMatchObject({
        code: ErrorCode.ROOM_FULL,
      });
    });

    it("re-validates capacity under the FOR UPDATE row lock so concurrent joins cannot overshoot maxPlayers", async () => {
      // Regression for the TOCTOU race: a plain `tx.room.findUnique`
      // under READ COMMITTED would only issue a regular SELECT, so
      // two concurrent join requests could each read
      // `players.length = maxPlayers - 1`, both pass the check, and
      // both insert — overshooting maxPlayers. The fix wraps the
      // check + insert in a transaction whose first statement is
      // `SELECT ... FOR UPDATE` on the Room row; the second
      // concurrent request blocks at the lock until the first
      // commits, then re-evaluates capacity against the freshly
      // committed count.
      //
      // Here we simulate "another concurrent request filled the room
      // between the initial read and the in-tx count": the initial
      // findUnique shows maxPlayers=2, the FOR UPDATE lock returns
      // the same row, but the subsequent count (taken under the lock,
      // after the concurrent insert committed) returns 2 — so we
      // expect ROOM_FULL and no roomPlayer.create.
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 2,
        players: [{ userId: "u1" }],
      } as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r1", maxPlayers: 2, status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValue(2); // full

      await expect(service.joinRoom("ABC", "u2")).rejects.toMatchObject({
        code: ErrorCode.ROOM_FULL,
      });
      // The lock acquisition must have happened, then the in-tx
      // count read the saturated value, then ROOM_FULL was thrown —
      // and the create must NOT have been called.
      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(prisma.roomPlayer.count).toHaveBeenCalled();
      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
    });

    it("throws ROOM_NOT_FOUND when the room is deleted between the outer read and the FOR UPDATE lock", async () => {
      // Edge case: the outer findUnique returned the row, but the
      // row was deleted by another transaction before this one could
      // acquire the lock. The service should surface a typed
      // ROOM_NOT_FOUND instead of crashing on the empty result.
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        players: [],
      } as any);
      // FOR UPDATE returns no rows.
      vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any);

      await expect(service.joinRoom("ABC", "u2")).rejects.toMatchObject({
        code: ErrorCode.ROOM_NOT_FOUND,
      });
      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
    });

    it("converts a double-join race (same user from two requests) into a no-op rejoin under the lock", async () => {
      // Regression for the P2002 race: two near-simultaneous join
      // requests for the SAME *new* user both pass the outer
      // `isExistingPlayer` check (the second one sees the pre-tx
      // read before the first commits). The FOR UPDATE lock
      // serialises them. The second transaction's in-tx
      // findFirst re-check then sees the row inserted by the first
      // and treats it as a no-op rejoin (same outcome as the
      // early-return reconnect path). Without this, the second
      // create would violate `@@unique([roomId, userId])` and
      // surface as INTERNAL_ERROR.
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        // First request's view: this user is not yet a player
        // (because the first request hasn't committed yet).
        players: [],
      } as any);
      // The lock is acquired.
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r1", maxPlayers: 100, status: RoomStatus.WAITING },
      ] as any);
      // The in-tx membership re-check sees the row inserted by
      // the concurrent (first) request.
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue({
        id: "rp-concurrent",
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u2");

      // The rejoin path: no create, no Redis mutation, returns
      // PLAYER with `joined: false` (same shape as the early-
      // return reconnect path).
      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
      // Early-return from findFirst: the capacity check (count) is
      // intentionally skipped, otherwise the no-op rejoin would
      // touch the DB and could falsely trip ROOM_FULL on a room
      // that's already at capacity from the first request.
      expect(prisma.roomPlayer.count).not.toHaveBeenCalled();
      expect(redis.sadd).not.toHaveBeenCalled();
      expect(redis.incr).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: "r1",
        joined: false,
        joinedAs: "PLAYER",
      });
    });

    it("no-op rejoin for an existing player in WAITING room returns PLAYER", async () => {
      const mockRoom = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(mockRoom as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue({
        id: "rp-1",
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.joinRoom("ABC", "u1");

      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
      expect(result).toEqual({ id: "r1", joined: false, joinedAs: "PLAYER" });
    });

    it.each([RoomStatus.IN_GAME, RoomStatus.FINISHED])(
      "returns SPECTATOR without removing prior rooms when room transitions to %s before lock",
      async (lockedStatus) => {
        vi.mocked(prisma.room.findUnique).mockResolvedValue({
          id: "r2",
          code: "ABC",
          status: RoomStatus.WAITING,
          maxPlayers: 100,
          players: [],
        } as any);
        vi.mocked(prisma.$queryRaw).mockResolvedValue([
          { id: "r2", maxPlayers: 100, status: lockedStatus },
        ] as any);
        vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue(null);
        vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r2" } as any);

        const result = await service.joinRoom("ABC", "u2");

        expect(prisma.roomPlayer.deleteMany).not.toHaveBeenCalled();
        expect(prisma.roomPlayer.count).not.toHaveBeenCalled();
        expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
        expect(redis.sadd).not.toHaveBeenCalled();
        expect(redis.srem).not.toHaveBeenCalled();
        expect(result).toEqual({
          id: "r2",
          joined: false,
          joinedAs: "SPECTATOR",
        });
      },
    );

    it.each([RoomStatus.COUNTDOWN, RoomStatus.STARTING])(
      "throws ROOM_ALREADY_STARTED without removing prior rooms when room transitions to %s before lock",
      async (lockedStatus) => {
        vi.mocked(prisma.room.findUnique).mockResolvedValue({
          id: "r2",
          code: "ABC",
          status: RoomStatus.WAITING,
          maxPlayers: 100,
          players: [],
        } as any);
        vi.mocked(prisma.$queryRaw).mockResolvedValue([
          { id: "r2", maxPlayers: 100, status: lockedStatus },
        ] as any);
        vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue(null);

        await expect(service.joinRoom("ABC", "u2")).rejects.toMatchObject({
          code: ErrorCode.ROOM_ALREADY_STARTED,
        });

        expect(prisma.roomPlayer.deleteMany).not.toHaveBeenCalled();
        expect(prisma.roomPlayer.count).not.toHaveBeenCalled();
        expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
        expect(redis.sadd).not.toHaveBeenCalled();
        expect(redis.srem).not.toHaveBeenCalled();
      },
    );

    it("keeps existing member as PLAYER on double-join race even if room transitioned to IN_GAME before lock", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r2",
        code: "ABC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        players: [],
      } as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r2", maxPlayers: 100, status: RoomStatus.IN_GAME },
      ] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue({
        id: "rp-existing",
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r2" } as any);

      const result = await service.joinRoom("ABC", "u2");

      expect(prisma.roomPlayer.deleteMany).not.toHaveBeenCalled();
      expect(prisma.roomPlayer.create).not.toHaveBeenCalled();
      expect(result).toEqual({
        id: "r2",
        joined: false,
        joinedAs: "PLAYER",
      });
    });
  });

  describe("leaveRoom", () => {
    it("removes player and updates cache", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      const result = await service.leaveRoom("r1", "u2");

      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { roomId: "r1", userId: "u2" },
      });
      expect(redis.srem).toHaveBeenCalledWith("room:r1:players", "u2");
      // Atomic decrement (clamped) directly on the room Hash `playerCount` field
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r1"],
        ["1", "3600", "0", "", "0", expect.any(String)],
      );
      expect(prisma.room.update).not.toHaveBeenCalled();
      expect(redis.del).not.toHaveBeenCalledWith("room:r1");
      expect(result).toEqual({ id: "r1" });
    });

    it("transfers hostId and invalidates snapshot when host leaves a PRIVATE WAITING room with remaining players", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue({
        id: "rp-host",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue({
        userId: "u2",
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        hostId: "u2",
      } as any);

      const result = await service.leaveRoomWithResult("r1", "u1");

      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { id: "rp-host" },
      });
      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: { hostId: "u2", hostVersion: { increment: 1 } },
      });
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("incr"),
        ["room:r1", "room:r1:snapshot-fence"],
        ["3600"],
      );
      expect(result).toEqual({
        room: { id: "r1", hostId: "u2" },
        newHostId: "u2",
      });
    });

    it("returns room.hostId instead of stale removed.newHostId when host changed again before getRoom", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue({
        id: "rp-host",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue({
        userId: "u2",
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        hostId: "u3",
      } as any);

      const result = await service.leaveRoomWithResult("r1", "u1");

      expect(result).toEqual({
        room: { id: "r1", hostId: "u3" },
        newHostId: "u3",
      });
    });

    it("passes skipCache: true to getRoom when invalidateRoomDetails fails in leaveRoomWithResult", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue({
        id: "rp-host",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue({
        userId: "u2",
      } as any);
      vi.spyOn(
        (service as any).cache,
        "invalidateRoomDetails",
      ).mockResolvedValue(false);
      vi.spyOn(
        (service as any).cache,
        "invalidatePublicRooms",
      ).mockResolvedValue(true);
      const getRoomSpy = vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        hostId: "u2",
      } as any);

      const result = await service.leaveRoomWithResult("r1", "u1");

      expect(getRoomSpy).toHaveBeenCalledWith("r1", { skipCache: true });
      expect(result).toEqual({
        room: { id: "r1", hostId: "u2" },
        newHostId: "u2",
      });
    });

    it("passes skipCache: true to getRoom when replaying a pending leave transfer", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u2" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue(null);
      (service as any).pendingLeaveTransfers.set("r1:u1", [
        {
          id: Symbol("pending"),
          newHostId: "u2",
          metadataChanged: true,
          redisCleanupPending: false,
          snapshotInvalidationPending: false,
          removedCount: 0,
          baselineVersion: 0,
          sharedBaseline: null,
        },
      ]);
      const getRoomSpy = vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        hostId: "u2",
        players: [{ userId: "u2" }],
      } as any);

      const result = await service.leaveRoomWithResult("r1", "u1");

      expect(getRoomSpy).toHaveBeenCalledWith("r1", { skipCache: true });
      expect(result).toEqual({
        room: { id: "r1", hostId: "u2", players: [{ userId: "u2" }] },
        newHostId: "u2",
      });
    });

    it("marks PRIVATE WAITING room FINISHED and invalidates snapshot when last host leaves", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue(null);
      vi.mocked(redis.eval).mockResolvedValue(0);
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        status: RoomStatus.FINISHED,
      } as any);

      const result = await service.leaveRoom("r1", "u1");

      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: { status: RoomStatus.FINISHED },
      });
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("incr"),
        ["room:r1", "room:r1:snapshot-fence"],
        ["3600"],
      );
      expect(result).toEqual({ id: "r1", status: RoomStatus.FINISHED });
    });

    it("does not update hostId or status when host leaves a PUBLIC WAITING room", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        hostId: "u1",
      } as any);

      const result = await service.leaveRoom("r1", "u1");

      expect(prisma.room.update).not.toHaveBeenCalled();
      expect(redis.del).not.toHaveBeenCalledWith("room:r1");
      expect(result).toEqual({ id: "r1", hostId: "u1" });
    });

    it("swallows Error instance thrown by clearPresence and logs it as a warning", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      // Force clearPresence to throw an Error
      vi.spyOn(service, "clearPresence").mockRejectedValue(
        new Error("Redis down"),
      );

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      const result = await service.leaveRoom("r1", "u2");

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to clear presence for user u2 in room r1: Redis down",
        ),
      );
      expect(result).toEqual({ id: "r1" });
      warnSpy.mockRestore();
    });

    it("swallows non-Error rejection thrown by clearPresence and logs it as a warning", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);
      vi.spyOn(service, "getRoom").mockResolvedValue({ id: "r1" } as any);

      // Force clearPresence to throw a string
      vi.spyOn(service, "clearPresence").mockRejectedValue(
        "Connection refused",
      );

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      const result = await service.leaveRoom("r1", "u2");

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to clear presence for user u2 in room r1: Connection refused",
        ),
      );
      expect(result).toEqual({ id: "r1" });
      warnSpy.mockRestore();
    });

    it("logs warning and still returns newHostId when Redis cleanup fails after host transfer", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue({
        id: "rp-host",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue({
        userId: "u2",
      } as any);
      vi.mocked(redis.srem).mockRejectedValueOnce(new Error("Redis down"));
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        hostId: "u2",
        players: [{ userId: "u2" }],
      } as any);

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      const result = await service.leaveRoomWithResult("r1", "u1");

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to clean up Redis state for left room r1 (user u1): Redis down",
        ),
      );
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("incr"),
        ["room:r1", "room:r1:snapshot-fence"],
        ["3600"],
      );
      expect(result).toEqual({
        room: {
          id: "r1",
          hostId: "u2",
          players: [{ userId: "u2" }],
        },
        newHostId: "u2",
      });
      warnSpy.mockRestore();
    });

    it("preserves host transfer metadata when getRoom fails and replays current hostId on retry", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique)
        .mockResolvedValueOnce({ id: "rp-host" } as any)
        .mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.deleteMany)
        .mockResolvedValueOnce({ count: 1 } as any)
        .mockResolvedValueOnce({ count: 0 } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValue({
        userId: "u2",
      } as any);
      vi.mocked(redis.eval)
        .mockResolvedValueOnce(1)
        .mockRejectedValueOnce(new Error("Snapshot del failed"))
        .mockResolvedValueOnce(1);

      const getRoomSpy = vi
        .spyOn(service, "getRoom")
        .mockRejectedValueOnce(new Error("DB read timeout"))
        .mockResolvedValueOnce({
          id: "r1",
          hostId: "u3",
          players: [{ userId: "u3" }],
        } as any)
        .mockResolvedValueOnce({
          id: "r1",
          hostId: "u3",
          players: [{ userId: "u3" }],
        } as any);

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      await expect(service.leaveRoomWithResult("r1", "u1")).rejects.toThrow(
        "DB read timeout",
      );

      const retryResult = await service.leaveRoomWithResult("r1", "u1");
      const invalidationCalls = vi
        .mocked(redis.eval)
        .mock.calls.filter(
          ([script, keys]) =>
            script.includes("incr") &&
            keys[0] === "room:r1" &&
            keys[1] === "room:r1:snapshot-fence",
        );
      expect(invalidationCalls).toHaveLength(2);
      expect(retryResult).toEqual({
        room: {
          id: "r1",
          hostId: "u3",
          players: [{ userId: "u3" }],
        },
        newHostId: "u3",
      });

      // Subsequent call after successful replay should not re-emit newHostId
      const thirdResult = await service.leaveRoomWithResult("r1", "u1");
      expect(thirdResult).toEqual({
        room: {
          id: "r1",
          hostId: "u3",
          players: [{ userId: "u3" }],
        },
      });

      expect(getRoomSpy).toHaveBeenCalledTimes(3);
      warnSpy.mockRestore();
    });

    it("keeps redisCleanupPending when decrementPlayerCountClamped fails after srem and reconciles from DB on next leave instead of replaying decrement", async () => {
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([
          { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-host" },
        ] as any)
        .mockResolvedValueOnce([
          { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-host" },
        ] as any)
        .mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.findUnique)
        .mockResolvedValueOnce({ id: "rp-u1" } as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.deleteMany)
        .mockResolvedValueOnce({ count: 1 } as any)
        .mockResolvedValueOnce({ count: 0 } as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.mocked(redis.srem).mockResolvedValue(1 as any);
      vi.mocked(redis.eval).mockRejectedValueOnce(
        new Error("redis eval timeout"),
      );
      const readVersionSpy = vi
        .spyOn((service as any).cache, "readCountVersion")
        .mockResolvedValueOnce({ version: 2, generation: "gen-1" });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockResolvedValueOnce({ status: "reconciled", count: 1 });
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r1",
        hostId: "u-host",
        players: [{ userId: "u-host" }],
      } as any);

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});
      const errorSpy = vi
        .spyOn((service as any).cache.logger, "error")
        .mockImplementation(() => {});

      await service.leaveRoomWithResult("r1", "u1");
      const snapshotEvalCallsAfterFirst = () =>
        vi
          .mocked(redis.eval)
          .mock.calls.filter(([, keys]) => keys[0] === "room:r1");
      expect(redis.srem).toHaveBeenCalledTimes(1);
      expect(snapshotEvalCallsAfterFirst()).toHaveLength(1);
      expect((service as any).pendingJoinReconciles.has("r1")).toBe(true);
      expect((service as any).pendingLeaveTransfers.get("r1:u1")).toEqual([
        expect.objectContaining({
          redisCleanupPending: true,
          removedCount: 1,
        }),
      ]);

      await service.leaveRoomWithResult("r1", "u1");
      // Must NOT replay the decrement script; must reconcile from DB instead.
      expect(snapshotEvalCallsAfterFirst()).toHaveLength(1);
      expect(readVersionSpy).toHaveBeenCalledWith("r1");
      expect(reconcileSpy).toHaveBeenCalledWith("r1", 1, {
        version: 2,
        generation: "gen-1",
      });
      expect((service as any).pendingJoinReconciles.has("r1")).toBe(false);
      expect((service as any).pendingLeaveTransfers.has("r1:u1")).toBe(false);

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("reconciles playerCount under a room row lock (FOR UPDATE) so joins cannot interleave between count and CAS", async () => {
      const order: string[] = [];
      let capturedSql = "";
      const txClient = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
          order.push("lock");
          capturedSql = strings.join("?");
          return [{ id: "r1" }];
        }),
        roomPlayer: {
          count: vi.fn(async () => {
            order.push("count");
            return 2;
          }),
        },
      };
      vi.mocked(prisma.$transaction).mockImplementationOnce(async (cb: any) => {
        const result = await cb(txClient);
        order.push("tx:end");
        return result;
      });
      const readVersionSpy = vi
        .spyOn((service as any).cache, "readCountVersion")
        .mockImplementationOnce(async () => {
          order.push("readCountVersion");
          return { version: 5, generation: "gen-1" };
        });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockImplementationOnce(async () => {
          order.push("reconcilePlayerCount");
          return { status: "reconciled", count: 2 };
        });

      await (service as any).cleanupLeftRoomRedis("r1", "u1", 1, {
        reconcilePlayerCount: true,
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.roomPlayer.count).not.toHaveBeenCalled();
      expect(capturedSql).toContain("FOR UPDATE");
      expect(order).toEqual([
        "readCountVersion",
        "lock",
        "count",
        "reconcilePlayerCount",
        "tx:end",
      ]);
      expect(readVersionSpy).toHaveBeenCalledWith("r1");
      expect(txClient.roomPlayer.count).toHaveBeenCalledWith({
        where: { roomId: "r1" },
      });
      expect(reconcileSpy).toHaveBeenCalledWith("r1", 2, {
        version: 5,
        generation: "gen-1",
      });
    });

    it("reconciles cached playerCount under room lock instead of decrementing when joinRoom fails after cache increment, and retains retry state on reconcile failure", async () => {
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          {
            id: "r1",
            maxPlayers: 10,
            status: RoomStatus.WAITING,
            type: "PUBLIC",
            hostId: "u-host",
          },
        ] as any)
        .mockResolvedValueOnce([{ id: "r1" }] as any)
        .mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.count)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-2",
      } as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);

      const incrSpy = vi
        .spyOn((service as any).cache, "incrementPlayerCount")
        .mockResolvedValueOnce(2);
      const decrSpy = vi.spyOn(
        (service as any).cache,
        "decrementPlayerCountClamped",
      );
      const readBaselineSpy = vi
        .spyOn((service as any).cache, "readSnapshotBaseline")
        .mockResolvedValueOnce({
          exists: true,
          snapshotGen: "gen-a",
          reconcileGen: 0,
        });

      const originalTx = vi.mocked(prisma.$transaction).getMockImplementation();
      vi.mocked(prisma.$transaction).mockImplementationOnce(async (cb: any) => {
        await cb(prisma);
        throw new Error("commit failed");
      });

      try {
        await expect(
          (service as any).joinWaitingRoom({ id: "r1", code: "ABC" }, "u2"),
        ).rejects.toThrow("commit failed");
      } finally {
        if (originalTx) {
          vi.mocked(prisma.$transaction).mockImplementation(originalTx);
        }
      }

      // Redis increment must NOT run while the transaction holds FOR UPDATE
      // locks, so a commit failure never mutates cached playerCount.
      expect(readBaselineSpy).toHaveBeenCalledWith("r1");
      expect(incrSpy).not.toHaveBeenCalled();
      expect(decrSpy).not.toHaveBeenCalled();
      expect((service as any).pendingJoinReconciles.has("r1")).toBe(false);
    });

    it("marks pending and reconciles when a timed-out join increment rejects late", async () => {
      vi.useFakeTimers();
      let rejectLateIncrement!: (err: Error) => void;
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          {
            id: "r1",
            maxPlayers: 10,
            status: RoomStatus.WAITING,
            type: "PUBLIC",
            hostId: "u-host",
          },
        ] as any)
        .mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.count)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-2",
      } as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r1",
        code: "ABC",
        players: [{ userId: "u-host" }, { userId: "u2" }],
      } as any);
      vi.spyOn(
        (service as any).cache,
        "readSnapshotBaseline",
      ).mockResolvedValueOnce({
        exists: true,
        snapshotGen: "gen-late-err",
        reconcileGen: 0,
      });
      vi.spyOn(
        (service as any).cache,
        "incrementPlayerCount",
      ).mockReturnValueOnce(
        new Promise<number>((_resolve, reject) => {
          rejectLateIncrement = reject;
        }),
      );
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce({
        version: 7,
        generation: "gen-late-err",
      });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockResolvedValueOnce({ status: "reconciled", count: 2 });
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      try {
        const joinPromise = (service as any).joinWaitingRoom(
          { id: "r1", code: "ABC" },
          "u2",
        );
        await vi.advanceTimersByTimeAsync(600);
        await joinPromise;

        expect((service as any).pendingJoinReconciles.has("r1")).toBe(true);
        rejectLateIncrement(new Error("Command timed out after Lua ran"));
        await Promise.resolve();
        await vi.waitFor(() => expect(reconcileSpy).toHaveBeenCalledTimes(1));

        expect(reconcileSpy).toHaveBeenCalledWith("r1", 2, {
          version: 7,
          generation: "gen-late-err",
        });
        expect((service as any).pendingJoinReconciles.has("r1")).toBe(false);
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("does not hold the DB transaction lock while awaiting incrementPlayerCount", async () => {
      let insideTx = false;
      let sawIncrementInsideTx = false;
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          {
            id: "r1",
            maxPlayers: 10,
            status: RoomStatus.WAITING,
            type: "PUBLIC",
            hostId: "u-host",
          },
        ] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-2",
      } as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r1",
        code: "ABC",
        players: [{ userId: "u-host" }, { userId: "u2" }],
      } as any);
      vi.spyOn(
        (service as any).cache,
        "readSnapshotBaseline",
      ).mockResolvedValueOnce({
        exists: true,
        snapshotGen: "gen-outside",
        reconcileGen: 0,
        clampGen: 3,
      });
      const incrSpy = vi
        .spyOn((service as any).cache, "incrementPlayerCount")
        .mockImplementationOnce(async () => {
          sawIncrementInsideTx = insideTx;
          return 2;
        });

      const originalTx = vi.mocked(prisma.$transaction).getMockImplementation();
      vi.mocked(prisma.$transaction).mockImplementationOnce(async (cb: any) => {
        insideTx = true;
        try {
          return await cb(prisma);
        } finally {
          insideTx = false;
        }
      });

      try {
        await (service as any).joinWaitingRoom({ id: "r1", code: "ABC" }, "u2");
      } finally {
        if (originalTx) {
          vi.mocked(prisma.$transaction).mockImplementation(originalTx);
        }
      }

      expect(sawIncrementInsideTx).toBe(false);
      expect(incrSpy).toHaveBeenCalledWith("r1", {
        throwOnError: true,
        expectedBaseline: {
          exists: true,
          snapshotGen: "gen-outside",
          reconcileGen: 0,
          clampGen: 3,
        },
      });
    });

    it("defers reconcile without acquiring the room lock and preserves pending marker when readSnapshotBaseline times out", async () => {
      vi.useFakeTimers();
      let rejectReadVersion!: (err: Error) => void;
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          {
            id: "r1",
            maxPlayers: 10,
            status: RoomStatus.WAITING,
            type: "PUBLIC",
            hostId: "u-host",
          },
        ] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-2",
      } as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r1",
        code: "ABC",
        players: [{ userId: "u-host" }, { userId: "u2" }],
      } as any);
      vi.spyOn(
        (service as any).cache,
        "readSnapshotBaseline",
      ).mockReturnValueOnce(new Promise(() => undefined));
      const readVersionSpy = vi
        .spyOn((service as any).cache, "readCountVersion")
        .mockReturnValueOnce(
          new Promise((_, reject) => {
            rejectReadVersion = reject;
          }),
        );
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      try {
        const joinPromise = (service as any).joinWaitingRoom(
          { id: "r1", code: "ABC" },
          "u2",
        );
        await vi.advanceTimersByTimeAsync(600);
        const result = await joinPromise;

        expect(result.joined).toBe(true);
        expect(readVersionSpy).toHaveBeenCalledWith("r1");
        // Only the join transaction ran; real reconcileOrRecordPending did not
        // acquire FOR UPDATE while readCountVersion was pending.
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect((service as any).pendingJoinReconciles.has("r1")).toBe(true);

        rejectReadVersion(new Error("redis read timeout"));
        await Promise.resolve();
        await vi.waitFor(() =>
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining(
              "Failed to reconcile cached playerCount for room r1: redis read timeout",
            ),
          ),
        );
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect((service as any).pendingJoinReconciles.has("r1")).toBe(true);
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("bounds in-lock reconcilePlayerCount CAS wait and preserves pending marker on timeout", async () => {
      vi.useFakeTimers();
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce({ version: 5, generation: "gen-timeout" });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockReturnValueOnce(new Promise(() => undefined));
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      try {
        (service as any).markPendingJoinReconcile("r1");
        const reconcilePromise = (service as any).reconcileOrRecordPending(
          "r1",
          false,
        );
        await vi.advanceTimersByTimeAsync(500);
        await reconcilePromise;

        expect(reconcileSpy).toHaveBeenCalledWith("r1", 2, {
          version: 5,
          generation: "gen-timeout",
        });
        expect((service as any).pendingJoinReconciles.has("r1")).toBe(true);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Timed out after 500ms"),
        );
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("commits joinWaitingRoom even when Redis incrementPlayerCount hangs beyond the short timeout", async () => {
      vi.useFakeTimers();
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          {
            id: "r1",
            maxPlayers: 10,
            status: RoomStatus.WAITING,
            type: "PUBLIC",
            hostId: "u-host",
          },
        ] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-2",
      } as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r1",
        code: "ABC",
        players: [{ userId: "u-host" }, { userId: "u2" }],
      } as any);
      vi.spyOn(
        (service as any).cache,
        "incrementPlayerCount",
      ).mockReturnValueOnce(new Promise(() => undefined));
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      try {
        const joinPromise = (service as any).joinWaitingRoom(
          { id: "r1", code: "ABC" },
          "u2",
        );
        await vi.advanceTimersByTimeAsync(600);
        const result = await joinPromise;

        expect(result.joined).toBe(true);
        expect(prisma.roomPlayer.create).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Timed out incrementing cached playerCount"),
        );
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("reconciles even when a timed-out join increment completes late after tx commit", async () => {
      vi.useFakeTimers();
      let resolveLateIncrement!: (val: number) => void;
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          {
            id: "r1",
            maxPlayers: 10,
            status: RoomStatus.WAITING,
            type: "PUBLIC",
            hostId: "u-host",
          },
        ] as any)
        .mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.count)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-2",
      } as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r1",
        code: "ABC",
        players: [{ userId: "u-host" }, { userId: "u2" }],
      } as any);
      vi.spyOn(
        (service as any).cache,
        "incrementPlayerCount",
      ).mockReturnValueOnce(
        new Promise<number>((resolve) => {
          resolveLateIncrement = resolve;
        }),
      );
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce({
        version: 7,
        generation: "gen-late",
      });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockResolvedValueOnce({ status: "reconciled", count: 2 });
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      try {
        const joinPromise = (service as any).joinWaitingRoom(
          { id: "r1", code: "ABC" },
          "u2",
        );
        await vi.advanceTimersByTimeAsync(600);
        await joinPromise;

        resolveLateIncrement(3);
        await Promise.resolve();
        await vi.waitFor(() => expect(reconcileSpy).toHaveBeenCalledTimes(1));

        expect(reconcileSpy).toHaveBeenCalledWith("r1", 2, {
          version: 7,
          generation: "gen-late",
        });
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("does not rebuild a missing snapshot when a late join reconcile runs after the room is FINISHED", async () => {
      vi.useFakeTimers();
      let resolveLateIncrement!: (val: number) => void;
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          {
            id: "r-fin",
            maxPlayers: 10,
            status: RoomStatus.WAITING,
            type: "PUBLIC",
            hostId: "u-host",
          },
        ] as any)
        .mockResolvedValueOnce([
          {
            id: "r-fin",
            code: "FIN01",
            status: RoomStatus.FINISHED,
            hostId: "u-host",
            currentMatchId: null,
            timeLimit: 15,
            category: "ALL",
          },
        ] as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-2",
      } as any);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r-fin",
        code: "FIN01",
        players: [{ userId: "u-host" }, { userId: "u2" }],
      } as any);
      vi.spyOn(
        (service as any).cache,
        "incrementPlayerCount",
      ).mockReturnValueOnce(
        new Promise<number>((resolve) => {
          resolveLateIncrement = resolve;
        }),
      );
      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        status: RoomStatus.FINISHED,
      } as any);
      const readVersionSpy = vi
        .spyOn((service as any).cache, "readCountVersion")
        .mockResolvedValueOnce(null);
      const readPendingSpy = vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      );
      const rebuildSpy = vi.spyOn(
        (service as any).cache,
        "rebuildMissingSnapshot",
      );
      const reconcileSpy = vi.spyOn(
        (service as any).cache,
        "reconcilePlayerCount",
      );
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      try {
        (service as any).bumpSnapshotBaselineVersion("r-fin");
        const joinPromise = (service as any).joinWaitingRoom(
          { id: "r-fin", code: "FIN01" },
          "u2",
        );
        await vi.advanceTimersByTimeAsync(600);
        await joinPromise;

        resolveLateIncrement(Number.NaN);
        await Promise.resolve();
        await vi.waitFor(() => {
          expect(readVersionSpy).toHaveBeenCalledWith("r-fin");
          expect((service as any).pendingJoinReconciles.has("r-fin")).toBe(
            false,
          );
        });

        expect(readPendingSpy).not.toHaveBeenCalled();
        expect(rebuildSpy).not.toHaveBeenCalled();
        expect(reconcileSpy).not.toHaveBeenCalled();
        expect((service as any).snapshotBaselineVersions.has("r-fin")).toBe(
          false,
        );
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining("Failed to reconcile"),
        );
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it("preserves reconcile marker and baseline when readCountVersion fails on a FINISHED room", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        {
          id: "r-fin-err",
          code: "FINERR",
          status: RoomStatus.FINISHED,
          hostId: "u-host",
          currentMatchId: null,
          timeLimit: 15,
          category: "ALL",
        },
      ] as any);
      const readError = new Error("redis read timeout");
      vi.mocked(redis.hgetall).mockRejectedValueOnce(readError);
      const readPendingSpy = vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      );
      const rebuildSpy = vi.spyOn(
        (service as any).cache,
        "rebuildMissingSnapshot",
      );
      const reconcileSpy = vi.spyOn(
        (service as any).cache,
        "reconcilePlayerCount",
      );

      (service as any).bumpSnapshotBaselineVersion("r-fin-err");
      (service as any).markPendingJoinReconcile("r-fin-err");

      await expect(
        (service as any).reconcileRoomPlayerCount("r-fin-err"),
      ).rejects.toThrow(readError);

      expect(readPendingSpy).not.toHaveBeenCalled();
      expect(rebuildSpy).not.toHaveBeenCalled();
      expect(reconcileSpy).not.toHaveBeenCalled();
      expect((service as any).pendingJoinReconciles.has("r-fin-err")).toBe(
        true,
      );
      expect((service as any).getSnapshotBaselineVersion("r-fin-err")).toBe(1);
    });

    it("retains pendingLeaveTransfers cleanup state and still reads DB via getRoom when readCountVersion fails for a FINISHED room", async () => {
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([
          { type: "PUBLIC", status: RoomStatus.FINISHED, hostId: "u-host" },
        ] as any)
        .mockResolvedValueOnce([
          { type: "PUBLIC", status: RoomStatus.FINISHED, hostId: "u-host" },
        ] as any)
        .mockResolvedValueOnce([
          {
            id: "r-fin-leave",
            code: "FINLV",
            status: RoomStatus.FINISHED,
            hostId: "u-host",
            currentMatchId: null,
            timeLimit: 15,
            category: "ALL",
          },
        ] as any);
      vi.mocked(prisma.roomPlayer.findUnique)
        .mockResolvedValueOnce({ id: "rp-u1" } as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.deleteMany)
        .mockResolvedValueOnce({ count: 1 } as any)
        .mockResolvedValueOnce({ count: 0 } as any);
      vi.mocked(redis.srem).mockResolvedValue(1 as any);
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("eval timeout"));
      vi.mocked(redis.hgetall)
        .mockResolvedValueOnce({
          id: "r-fin-leave",
          snapshotGen: "gen-1",
          reconcileGen: "0",
        })
        .mockResolvedValueOnce({
          id: "r-fin-leave",
          snapshotGen: "gen-1",
          reconcileGen: "0",
        })
        .mockRejectedValueOnce(new Error("redis read timeout"));
      const getRoomSpy = vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r-fin-leave",
        status: RoomStatus.FINISHED,
        hostId: "u-host",
        players: [{ userId: "u-host" }],
      } as any);
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});
      const errorSpy = vi
        .spyOn((service as any).cache.logger, "error")
        .mockImplementation(() => {});

      await service.leaveRoomWithResult("r-fin-leave", "u1");
      expect((service as any).pendingJoinReconciles.has("r-fin-leave")).toBe(
        true,
      );

      await service.leaveRoomWithResult("r-fin-leave", "u1");

      expect((service as any).pendingJoinReconciles.has("r-fin-leave")).toBe(
        true,
      );
      expect(
        (service as any).pendingLeaveTransfers.get("r-fin-leave:u1"),
      ).toEqual([
        expect.objectContaining({
          redisCleanupPending: true,
          removedCount: 1,
        }),
      ]);
      expect(getRoomSpy).toHaveBeenCalledTimes(2);

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("still deletes room snapshot in cleanupAutoLeftRooms when decrementPlayerCountClamped fails", async () => {
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce(null);
      vi.mocked(redis.srem).mockResolvedValueOnce(1 as any);
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("eval failed"));
      vi.mocked(redis.del).mockResolvedValue(1 as any);
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});
      const errorSpy = vi
        .spyOn((service as any).cache.logger, "error")
        .mockImplementation(() => {});

      await (service as any).cleanupAutoLeftRooms(
        [{ roomId: "r-prior", count: 1, metadataChanged: true }],
        "u1",
        new Map([["r-prior", 0]]),
        new Map([
          ["r-prior", { exists: false, snapshotGen: "", reconcileGen: 0 }],
        ]),
      );

      const snapshotEvalCalls = vi
        .mocked(redis.eval)
        .mock.calls.filter(([, keys]) => keys[0] === "room:r-prior");
      expect(snapshotEvalCalls).toHaveLength(2);
      expect(snapshotEvalCalls[1]).toEqual([
        expect.stringContaining("incr"),
        ["room:r-prior", "room:r-prior:snapshot-fence"],
        ["3600"],
      ]);
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("preserves a newer pendingJoinReconciles marker when an earlier reconcile completes before a late increment reconcile fails", async () => {
      let releaseFirstTx!: () => void;
      const firstTxGate = new Promise<void>((resolve) => {
        releaseFirstTx = resolve;
      });
      let firstLockedResolve!: () => void;
      const firstLocked = new Promise<void>((resolve) => {
        firstLockedResolve = resolve;
      });

      let txCall = 0;
      vi.mocked(prisma.$transaction).mockImplementation(async (cb: any) => {
        txCall += 1;
        if (txCall === 1) {
          const txClient = {
            $queryRaw: vi.fn(async () => {
              firstLockedResolve();
              return [{ id: "r1" }];
            }),
            roomPlayer: {
              count: vi.fn(async () => {
                await firstTxGate;
                return 3;
              }),
            },
          };
          return cb(txClient);
        }
        throw new Error("DB unavailable for late reconcile B");
      });

      vi.spyOn((service as any).cache, "readCountVersion")
        .mockResolvedValueOnce({
          version: 2,
          generation: "gen-1",
        })
        .mockResolvedValueOnce({
          version: 2,
          generation: "gen-1",
        });
      vi.spyOn(
        (service as any).cache,
        "reconcilePlayerCount",
      ).mockResolvedValueOnce({ status: "reconciled", count: 3 });

      (service as any).markPendingJoinReconcile("r1");
      const reconcileA = (service as any).reconcileRoomPlayerCount("r1");
      await firstLocked;

      // Late increment B marks a newer generation while A is still in flight.
      (service as any).markPendingJoinReconcile("r1");
      const reconcileB = (service as any).reconcileRoomPlayerCount("r1");

      releaseFirstTx();
      await reconcileA;
      await expect(reconcileB).rejects.toThrow(
        "DB unavailable for late reconcile B",
      );

      expect((service as any).pendingJoinReconciles.has("r1")).toBe(true);
    });
  });

  describe("getRoom", () => {
    it("returns room when found and caches it in Redis with generation guard", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce([null, "2"]);
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
      } as any);
      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      const result = await service.getRoom("r1");
      expect(result).toEqual({ id: "r1", code: "ABC" });
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("curGen ~= ARGV[1]"),
        ["room:details:r1", "room:details:gen:r1"],
        [
          "2",
          JSON.stringify({ gen: "2", data: { id: "r1", code: "ABC" } }),
          "30",
        ],
      );
    });

    it("returns cached room without querying Prisma on cache hit", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({ gen: "1", data: { id: "r1", code: "ABC" } }),
        "1",
      ]);
      const result = await service.getRoom("r1");
      expect(result).toEqual({ id: "r1", code: "ABC" });
      expect(prisma.room.findUnique).not.toHaveBeenCalled();
    });

    it("bypasses cache when skipCache is true", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        id: "r1",
        code: "ABC",
      } as any);
      const result = await service.getRoom("r1", { skipCache: true });
      expect(result).toEqual({ id: "r1", code: "ABC" });
      expect(redis.mget).not.toHaveBeenCalled();
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it("throws ROOM_NOT_FOUND when not found", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue(null);
      await expect(service.getRoom("r1")).rejects.toMatchObject({
        code: ErrorCode.ROOM_NOT_FOUND,
      });
    });
  });

  describe("getRoomByCode", () => {
    it("returns room when found and caches code index with generation guard", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce([null, "4"]);
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        code: "ABC",
      } as any);
      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      const result = await service.getRoomByCode("ABC");
      expect(result).toEqual({ id: "r1", code: "ABC" });
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("curGen ~= ARGV[1]"),
        ["room:code:ABC", "room:code:gen:ABC"],
        ["4", JSON.stringify({ gen: "4", data: "r1" }), "60"],
      );
    });

    it("serves room from code index + details cache without querying Prisma", async () => {
      vi.mocked(redis.mget)
        .mockResolvedValueOnce([JSON.stringify({ gen: "1", data: "r1" }), "1"])
        .mockResolvedValueOnce([
          JSON.stringify({ gen: "2", data: { id: "r1", code: "ABC" } }),
          "2",
        ]);
      const result = await service.getRoomByCode("ABC");
      expect(result).toEqual({ id: "r1", code: "ABC" });
      expect(prisma.room.findUnique).not.toHaveBeenCalled();
    });

    it("invalidates stale code index and falls back to DB when cached roomId is not found", async () => {
      vi.mocked(redis.mget)
        .mockResolvedValueOnce([
          JSON.stringify({ gen: "1", data: "r-stale" }),
          "1",
        ])
        .mockResolvedValueOnce([null, "1"]);
      vi.mocked(prisma.room.findUnique)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "r-fresh", code: "ABC" } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);

      const result = await service.getRoomByCode("ABC");
      expect(result).toEqual({ id: "r-fresh", code: "ABC" });
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("INCR"),
        ["room:code:ABC", "room:code:gen:ABC"],
        [expect.any(String)],
      );
    });

    it("rethrows non-ROOM_NOT_FOUND errors thrown while reading room from cached code index", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({ gen: "1", data: "r1" }),
        "1",
      ]);
      vi.spyOn(service, "getRoom").mockRejectedValueOnce(
        new Error("DB connection lost"),
      );

      await expect(service.getRoomByCode("ABC")).rejects.toThrow(
        "DB connection lost",
      );
    });

    it("throws ROOM_NOT_FOUND when not found", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue(null);
      await expect(service.getRoomByCode("INVALID")).rejects.toMatchObject({
        code: ErrorCode.ROOM_NOT_FOUND,
      });
    });
  });

  describe("getUserActiveRoomIds", () => {
    it("returns lightweight active room ids for user", async () => {
      const mockRooms = [
        { roomId: "r1", room: { id: "r1", currentMatchId: "m1" } },
      ];
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue(mockRooms as any);
      const result = await service.getUserActiveRoomIds("u1");
      expect(prisma.roomPlayer.findMany).toHaveBeenCalledWith({
        where: {
          userId: "u1",
          room: { status: { not: RoomStatus.FINISHED } },
        },
        select: {
          roomId: true,
          room: {
            select: {
              id: true,
              currentMatchId: true,
            },
          },
        },
      });
      expect(result).toEqual(mockRooms);
    });
  });

  describe("getUserActiveRooms", () => {
    it("returns active rooms for user", async () => {
      const mockRooms = [{ room: { id: "r1", status: "WAITING" } }];
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue(mockRooms as any);
      const result = await service.getUserActiveRooms("u1");
      expect(prisma.roomPlayer.findMany).toHaveBeenCalledWith({
        where: {
          userId: "u1",
          room: { status: { not: RoomStatus.FINISHED } },
        },
        include: {
          room: {
            include: {
              players: {
                include: { user: { select: { id: true, username: true } } },
              },
            },
          },
        },
      });
      expect(result).toEqual(mockRooms);
    });
  });

  describe("listPublicRooms", () => {
    it("returns public waiting rooms and caches the result with generation guard", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce([null, "7"]);
      vi.mocked(prisma.room.findMany).mockResolvedValue([]);
      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      const result = await service.listPublicRooms();
      expect(result).toEqual([]);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("curGen ~= ARGV[1]"),
        ["rooms:public:list", "rooms:public:gen"],
        ["7", JSON.stringify({ gen: "7", data: [] }), "5"],
      );
    });

    it("returns cached public rooms without querying Prisma on cache hit", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({ gen: "3", data: [{ id: "r1", type: "PUBLIC" }] }),
        "3",
      ]);
      const result = await service.listPublicRooms();
      expect(result).toEqual([{ id: "r1", type: "PUBLIC" }]);
      expect(prisma.room.findMany).not.toHaveBeenCalled();
    });
  });

  describe("updateRoomStatus", () => {
    it("updates status in DB and Redis", async () => {
      const room = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.IN_GAME,
        hostId: "u1",
        players: [{ userId: "u1" }],
      };
      vi.mocked(prisma.room.update).mockResolvedValue(room as any);

      const result = await service.updateRoomStatus(
        "r1",
        RoomStatus.IN_GAME,
        "m1",
      );

      expect(prisma.room.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: RoomStatus.IN_GAME, currentMatchId: "m1" },
        }),
      );
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r1"],
        expect.any(Array),
      );
      expect(result).toEqual(room);
    });

    it("atomically updates only when the expected room state still matches", async () => {
      const room = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
        hostId: "u1",
        currentMatchId: null,
        players: [{ userId: "u1" }],
      };
      vi.mocked(prisma.room.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);

      const result = await service.updateRoomStatus(
        "r1",
        RoomStatus.WAITING,
        null,
        {
          expectedStatus: RoomStatus.COUNTDOWN,
          expectedCurrentMatchId: null,
        },
      );

      expect(prisma.room.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "r1",
            status: RoomStatus.COUNTDOWN,
            currentMatchId: null,
          },
          data: { status: RoomStatus.WAITING, currentMatchId: null },
        }),
      );
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r1"],
        expect.arrayContaining(["r1", "ABC", RoomStatus.WAITING, "u1", ""]),
      );
      expect(result).toEqual(room);
    });

    it("omits optional atomic predicates that were not provided", async () => {
      const room = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.WAITING,
        hostId: "u1",
        currentMatchId: null,
        players: [{ userId: "u1" }],
      };
      vi.mocked(prisma.room.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);

      await service.updateRoomStatus("r1", RoomStatus.WAITING, undefined, {
        expectedStatus: RoomStatus.COUNTDOWN,
      });

      expect(prisma.room.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "r1", status: RoomStatus.COUNTDOWN },
          data: { status: RoomStatus.WAITING },
        }),
      );
    });

    it("returns null when the guarded atomic update no longer matches", async () => {
      vi.mocked(prisma.room.updateMany).mockResolvedValue({ count: 0 } as any);

      const result = await service.updateRoomStatus(
        "r1",
        RoomStatus.WAITING,
        null,
        {
          expectedStatus: RoomStatus.COUNTDOWN,
          expectedCurrentMatchId: null,
        },
      );

      expect(result).toBeNull();
      expect(prisma.room.findUnique).not.toHaveBeenCalled();
      expect(redis.eval).not.toHaveBeenCalled();
    });

    // Regression for the cache-overwrite and post-eviction delta races:
    // updateRoomStatus checks pendingDelta before the DB read and passes it as
    // consumedDelta into the atomic Lua script, which keeps live `playerCount`
    // for initialized Hashes (HEXISTS id == 1) and reconciles DB baseline +
    // unconsumed pending deltas for post-eviction delta-only Hashes.
    it("atomically updates room metadata while coordinating post-eviction pendingDelta", async () => {
      const room = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.IN_GAME,
        hostId: "u1",
        currentMatchId: "m1",
        timeLimit: 15,
        category: "ALL",
        players: [{ userId: "u1" }, { userId: "u2" }],
      };
      vi.mocked(redis.hgetall).mockResolvedValueOnce({ pendingDelta: "1" });
      vi.mocked(prisma.room.update).mockResolvedValue(room as any);

      await service.updateRoomStatus("r1", RoomStatus.IN_GAME, "m1");

      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("hexists"),
        ["room:r1"],
        [
          "r1",
          "ABC",
          RoomStatus.IN_GAME,
          "u1",
          "m1",
          "15",
          "ALL",
          "2",
          "3600",
          "1",
          expect.any(String),
        ],
      );
      expect(redis.hset).not.toHaveBeenCalled();
    });

    it("supports expectedCurrentMatchId without expectedStatus in options", async () => {
      const room = {
        id: "r1",
        code: "ABC",
        status: RoomStatus.IN_GAME,
        hostId: "u1",
        players: [{ userId: "u1" }],
      };
      vi.mocked(prisma.$transaction).mockImplementation(async (cb) =>
        cb(prisma),
      );
      vi.mocked(prisma.room.updateMany).mockResolvedValue({ count: 1 });
      vi.mocked(prisma.room.update).mockResolvedValue(room as any);

      await service.updateRoomStatus("r1", RoomStatus.FINISHED, null, {
        expectedCurrentMatchId: "m1",
      });

      expect(prisma.room.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "r1",
            currentMatchId: "m1",
          }),
        }),
      );
    });
  });

  describe("getRoomPlayerIds", () => {
    it("returns player ids from Redis", async () => {
      vi.mocked(redis.smembers).mockResolvedValue(["u1", "u2"]);
      const result = await service.getRoomPlayerIds("r1");
      expect(result).toEqual(["u1", "u2"]);
    });
  });

  describe("getActiveRooms", () => {
    it("returns rooms in WAITING, COUNTDOWN, STARTING or IN_GAME status (excludes FINISHED)", async () => {
      const mockRooms = [
        { id: "r1", status: "WAITING", players: [{ userId: "u1" }] },
        { id: "r2", status: "COUNTDOWN", players: [{ userId: "u2" }] },
      ];
      vi.mocked(prisma.room.findMany).mockResolvedValue(mockRooms as any);

      const result = await service.getActiveRooms();

      expect(prisma.room.findMany).toHaveBeenCalledWith({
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
        include: {
          players: {
            include: {
              user: { select: { isBot: true, guestId: true } },
            },
          },
        },
        orderBy: { id: "asc" },
        take: DEFAULT_ACTIVE_ROOMS_LIMIT,
      });
      expect(result).toEqual(mockRooms);
    });

    it("caps limit at MAX_ACTIVE_ROOMS_LIMIT and forwards cursor pagination", async () => {
      vi.mocked(prisma.room.findMany).mockResolvedValue([]);

      await service.getActiveRooms({ limit: 9999, cursor: "r200" });

      expect(prisma.room.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { gt: "r200" } }),
          orderBy: { id: "asc" },
          take: MAX_ACTIVE_ROOMS_LIMIT,
        }),
      );
    });

    it("returns an empty array when no rooms are active", async () => {
      vi.mocked(prisma.room.findMany).mockResolvedValue([]);

      const result = await service.getActiveRooms();

      expect(result).toEqual([]);
    });
  });

  describe("disbandRoom", () => {
    it("deletes room and players in db transaction when there is no match history", async () => {
      vi.mocked(prisma.match.count).mockResolvedValue(0);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: "r1" }] as any);

      await service.disbandRoom("r1");
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(prisma.room.delete).toHaveBeenCalledWith({ where: { id: "r1" } });
      expect(redis.del).toHaveBeenCalledWith("room:r1:players");
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("'disbanded'"),
        ["room:r1", "room:r1:snapshot-fence"],
        ["3600"],
      );
    });

    it("skips disband and Redis cleanup when expectedHostId no longer matches locked host", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { id: "r1", hostId: "host-new" },
      ] as any);

      const result = await service.disbandRoom("r1", {
        expectedHostId: "host-old",
      });

      expect(result).toEqual({ safetyNetMatchIds: [], disbanded: false });
      expect(prisma.room.delete).not.toHaveBeenCalled();
      expect(prisma.room.update).not.toHaveBeenCalled();
      expect(prisma.roomPlayer.deleteMany).not.toHaveBeenCalled();
      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it("transitions room to FINISHED and clears currentMatchId when match history exists", async () => {
      vi.mocked(prisma.match.count).mockResolvedValue(1);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (query: any) => {
        const sql =
          query.text || (Array.isArray(query) ? query[0] : String(query));
        if (sql.includes('"rooms"')) {
          return [{ id: "r1" }];
        }
        if (sql.includes('"matches"')) {
          return [];
        }
        return [];
      }) as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 2,
      } as any);

      await service.disbandRoom("r1");

      expect(prisma.room.delete).not.toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalled();
      const txArg = vi.mocked(prisma.$transaction).mock.calls[0][0];
      expect(typeof txArg).toBe("function");
      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: {
          status: RoomStatus.FINISHED,
          currentMatchId: null,
        },
      });
      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { roomId: "r1" },
      });
    });

    it("forces non-FINISHED matches for the room to FINISHED when match history exists", async () => {
      vi.mocked(prisma.match.count).mockResolvedValue(1);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (query: any) => {
        const sql =
          query.text || (Array.isArray(query) ? query[0] : String(query));
        if (sql.includes('"rooms"')) {
          return [{ id: "r1" }];
        }
        if (sql.includes('"matches"')) {
          return [{ id: "m-active" }];
        }
        return [];
      }) as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      vi.mocked(prisma.match.updateMany).mockResolvedValue({ count: 1 } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);

      const result = await service.disbandRoom("r1");

      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["m-active"] } },
        data: {
          status: "FINISHED",
          endedAt: expect.any(Date),
        },
      });
      // The audit log must record the terminalized match IDs.
      expect(prisma.eventLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            eventType: "MATCH_FORCE_FINISHED",
            payload: expect.objectContaining({ matchIds: ["m-active"] }),
          }),
        }),
      );
      // safetyNetMatchIds is returned to PresenceService for socket emissions.
      expect(result.safetyNetMatchIds).toEqual(["m-active"]);
    });

    it("handles Redis smembers failure gracefully and proceeds with DB transaction", async () => {
      vi.mocked(redis.smembers).mockRejectedValue(
        new Error("Redis connection lost"),
      );
      vi.mocked(prisma.match.count).mockResolvedValue(0);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: "r1" }] as any);

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      await service.disbandRoom("r1");

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to fetch userIds from Redis for disbanding room r1: Redis connection lost",
        ),
      );
      expect(prisma.room.delete).toHaveBeenCalledWith({ where: { id: "r1" } });
      warnSpy.mockRestore();
    });

    it("skips DB teardown when the room row is already gone under the lock", async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any);

      await service.disbandRoom("r1");

      expect(prisma.match.count).not.toHaveBeenCalled();
      expect(prisma.room.delete).not.toHaveBeenCalled();
      expect(prisma.room.update).not.toHaveBeenCalled();
    });

    it("clears presence keys for every player that was in the room", async () => {
      vi.mocked(redis.smembers).mockResolvedValue(["u1", "u2"]);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: "r1" }] as any);

      await service.disbandRoom("r1");

      expect(redis.del).toHaveBeenCalledWith("room:presence:r1:u1");
      expect(redis.del).toHaveBeenCalledWith("room:presence:r1:u2");
    });

    it("clears the persisted lobby countdown key and index membership", async () => {
      const chain: any = {};
      chain.del = vi.fn(() => chain);
      chain.srem = vi.fn(() => chain);
      chain.exec = vi.fn().mockResolvedValue([
        [null, 1],
        [null, 1],
      ]);
      const client = { multi: vi.fn(() => chain) };
      vi.mocked(redis.getClient).mockReturnValue(client as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: "r1" }] as any);

      await service.disbandRoom("r1");

      expect(client.multi).toHaveBeenCalled();
      expect(chain.del).toHaveBeenCalledWith("room:countdown:r1");
      expect(chain.srem).toHaveBeenCalledWith("room:countdowns", "r1");
    });

    it("logs an error when any of the Redis cleanup operations reject (allSettled catch path)", async () => {
      vi.mocked(redis.smembers).mockResolvedValue(["u1"]);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: "r1" }] as any);

      // Force one of the Redis operations to reject
      vi.mocked(redis.del).mockImplementation(async (key: string) => {
        if (key === "room:r1:players") {
          throw new Error("Simulated Redis deletion failure");
        }
      });

      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      await service.disbandRoom("r1");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "disbandRoom Redis cleanup failed for room r1: Simulated Redis deletion failure",
        ),
        expect.any(String),
      );
      errorSpy.mockRestore();
    });

    it("logs a warning when any of the Redis cleanup operations reject with a non-Error object", async () => {
      vi.mocked(redis.smembers).mockResolvedValue(["u1"]);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([{ id: "r1" }] as any);

      // Force one of the Redis operations to reject with a string
      vi.mocked(redis.del).mockImplementation(async (key: string) => {
        if (key === "room:r1:players") {
          throw "Redis connection timed out";
        }
      });

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      await service.disbandRoom("r1");

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "disbandRoom Redis cleanup failed for room r1: Redis connection timed out",
        ),
      );
      warnSpy.mockRestore();
    });
  });

  describe("presence methods", () => {
    it("updates presence in Redis", async () => {
      await service.updatePresence("r1", "u1");
      expect(redis.set).toHaveBeenCalledWith("room:presence:r1:u1", "1", 40);
    });

    it("clears presence in Redis", async () => {
      await service.clearPresence("r1", "u1");
      expect(redis.del).toHaveBeenCalledWith("room:presence:r1:u1");
    });

    it("checks presence in Redis", async () => {
      vi.mocked(redis.exists).mockResolvedValue(true);
      const isPresent = await service.checkPresence("r1", "u1");
      expect(redis.exists).toHaveBeenCalledWith("room:presence:r1:u1");
      expect(isPresent).toBe(true);
    });

    it("batch-checks presence with a single deduplicated Redis MGET", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce(["1", null]);
      const result = await service.checkPresenceBatch("r1", ["u1", "u2", "u1"]);
      expect(redis.mget).toHaveBeenCalledWith(
        "room:presence:r1:u1",
        "room:presence:r1:u2",
      );
      expect(result).toEqual(
        new Map([
          ["u1", true],
          ["u2", false],
        ]),
      );
    });

    it("returns an empty map without calling Redis for checkPresenceBatch([])", async () => {
      const result = await service.checkPresenceBatch("r1", []);
      expect(result.size).toBe(0);
      expect(redis.mget).not.toHaveBeenCalled();
    });
  });

  describe("removePlayer", () => {
    it("removes player, clears presence, and updates room Hash playerCount atomically", async () => {
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      // eval() runs the atomic Lua script and returns the new clamped count
      vi.mocked(redis.eval).mockResolvedValue(1);

      await service.removePlayer("r1", "u2");

      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { roomId: "r1", userId: "u2" },
      });
      expect(redis.srem).toHaveBeenCalledWith("room:r1:players", "u2");
      expect(redis.del).toHaveBeenCalledWith("room:presence:r1:u2");
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r1"],
        ["1", "3600", "0", "", "0", expect.any(String)],
      );
    });
  });

  describe("removePlayerBatch", () => {
    it("does nothing if list of players is empty", async () => {
      await service.removePlayerBatch("r1", []);
      expect(prisma.roomPlayer.deleteMany).not.toHaveBeenCalled();
      expect(redis.srem).not.toHaveBeenCalled();
    });

    it("removes multiple players, clears presence, and updates room Hash playerCount atomically", async () => {
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(3);

      await service.removePlayerBatch("r1", ["u2", "u3"]);

      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { roomId: "r1", userId: { in: ["u2", "u3"] } },
      });
      expect(redis.srem).toHaveBeenCalledWith("room:r1:players", "u2", "u3");
      expect(redis.del).toHaveBeenCalledWith("room:presence:r1:u2");
      expect(redis.del).toHaveBeenCalledWith("room:presence:r1:u3");
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r1"],
        ["2", "3600", "0", "", "0", expect.any(String)],
      );
    });
  });

  describe("cleanupAutoLeftRooms", () => {
    it("skips Redis SREM and presence deletion when the user already rejoined the prior room", async () => {
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce({
        id: "rp-rejoined",
      } as any);
      vi.mocked(redis.eval).mockResolvedValue(1);

      await (service as any).cleanupAutoLeftRooms(
        [{ roomId: "r-prior", count: 1 }],
        "u1",
        new Map([["r-prior", 0]]),
        new Map([
          ["r-prior", { exists: false, snapshotGen: "", reconcileGen: 0 }],
        ]),
      );

      expect(redis.srem).not.toHaveBeenCalledWith("room:r-prior:players", "u1");
      expect(redis.del).not.toHaveBeenCalledWith("room:presence:r-prior:u1");
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r-prior"],
        ["1", "3600", "0", "", "0", expect.any(String)],
      );
    });

    it("deletes auto-left membership by exact id and passes membershipId to onAutoLeftRooms", async () => {
      const hook = vi.fn().mockResolvedValue(undefined);
      service.setOnAutoLeftRooms(hook);
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-old" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-other" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce({
        id: "rp-old-1",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.mocked(prisma.room.create).mockResolvedValueOnce({
        id: "r-new-id",
        code: "NEW999",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      } as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
        id: "rp-new-host",
      } as any);

      const { room, hostMembershipId } = await service.createRoomWithMembership(
        "u1",
        "PUBLIC",
        100,
      );

      expect(room.id).toBe("r-new-id");
      expect(hostMembershipId).toBe("rp-new-host");
      expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { id: "rp-old-1" },
      });
      expect(hook).toHaveBeenCalledWith(
        [
          {
            roomId: "r-old",
            count: 1,
            metadataChanged: false,
            membershipId: "rp-old-1",
          },
        ],
        "u1",
      );
    });

    it("reconciles instead of decrementing in cleanupAutoLeftRooms when baseline advanced after deletion", async () => {
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce(null);
      vi.mocked(redis.srem).mockResolvedValueOnce(1 as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-prior" },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);
      const readVersionSpy = vi
        .spyOn((service as any).cache, "readCountVersion")
        .mockResolvedValueOnce({ version: 9, generation: "gen-rec" });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockResolvedValueOnce({ status: "reconciled", count: 2 });
      const decrSpy = vi.spyOn(
        (service as any).cache,
        "decrementPlayerCountClamped",
      );

      // Simulate reconcileRoomPlayerCount bumping baseline from 0 -> 1 after delete.
      (service as any).bumpSnapshotBaselineVersion("r-prior");

      await (service as any).cleanupAutoLeftRooms(
        [{ roomId: "r-prior", count: 1 }],
        "u1",
        new Map([["r-prior", 0]]),
      );

      expect(decrSpy).not.toHaveBeenCalled();
      expect(readVersionSpy).toHaveBeenCalledWith("r-prior");
      expect(reconcileSpy).toHaveBeenCalledWith("r-prior", 2, {
        version: 9,
        generation: "gen-rec",
      });
    });

    it("reconciles instead of decrementing in removePlayer and removePlayerBatch when baseline advances during delete", async () => {
      const readVersionSpy = vi
        .spyOn((service as any).cache, "readCountVersion")
        .mockResolvedValueOnce({ version: 3, generation: "gen-1" })
        .mockResolvedValueOnce({ version: 4, generation: "gen-2" });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockResolvedValueOnce({ status: "reconciled", count: 2 })
        .mockResolvedValueOnce({ status: "reconciled", count: 1 });
      const decrSpy = vi.spyOn(
        (service as any).cache,
        "decrementPlayerCountClamped",
      );

      vi.mocked(prisma.roomPlayer.deleteMany).mockImplementationOnce(
        (async () => {
          (service as any).bumpSnapshotBaselineVersion("r1");
          return { count: 1 };
        }) as any,
      );
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);

      await service.removePlayer("r1", "u2");

      vi.mocked(prisma.roomPlayer.deleteMany).mockImplementationOnce(
        (async () => {
          (service as any).bumpSnapshotBaselineVersion("r1");
          return { count: 2 };
        }) as any,
      );
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);

      await service.removePlayerBatch("r1", ["u3", "u4"]);

      expect(decrSpy).not.toHaveBeenCalled();
      expect(readVersionSpy).toHaveBeenCalledTimes(2);
      expect(reconcileSpy).toHaveBeenNthCalledWith(1, "r1", 2, {
        version: 3,
        generation: "gen-1",
      });
      expect(reconcileSpy).toHaveBeenNthCalledWith(2, "r1", 1, {
        version: 4,
        generation: "gen-2",
      });
    });

    it("reconciles instead of double-decrementing on cross-instance Redis baseline conflict across auto-leave, leave, removePlayer, and removePlayerBatch", async () => {
      const sharedBaseline = {
        exists: true,
        snapshotGen: "gen-1",
        reconcileGen: 0,
      };
      vi.spyOn(
        (service as any).cache,
        "readSnapshotBaseline",
      ).mockResolvedValue(sharedBaseline);
      const decrSpy = vi
        .spyOn((service as any).cache, "decrementPlayerCountClamped")
        .mockResolvedValue(-1);
      const readVersionSpy = vi
        .spyOn((service as any).cache, "readCountVersion")
        .mockResolvedValue({ version: 10, generation: "gen-1" });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockResolvedValue({ status: "reconciled", count: 2 });

      // 1. auto-leave
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce(null);
      vi.mocked(redis.srem).mockResolvedValue(1 as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-auto" },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);
      await (service as any).cleanupAutoLeftRooms(
        [{ roomId: "r-auto", count: 1 }],
        "u1",
        new Map([["r-auto", 0]]),
        new Map([["r-auto", sharedBaseline]]),
      );

      // 2. leaveRoomWithResult (must also capture baseline BEFORE $transaction)
      const order: string[] = [];
      vi.spyOn(
        (service as any).cache,
        "readSnapshotBaseline",
      ).mockImplementationOnce(async () => {
        order.push("readBaseline");
        return sharedBaseline;
      });
      vi.mocked(prisma.$transaction).mockImplementationOnce(async (cb: any) => {
        order.push("tx");
        return cb(prisma);
      });
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([
          { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-host" },
        ] as any)
        .mockResolvedValueOnce([{ id: "r-leave" }] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce({
        id: "rp-u1",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r-leave",
        hostId: "u-host",
        players: [{ userId: "u-host" }],
      } as any);
      await service.leaveRoomWithResult("r-leave", "u1");
      expect(order).toEqual(["readBaseline", "tx"]);

      // 3. removePlayer
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-rem" },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);
      await service.removePlayer("r-rem", "u2");

      // 4. removePlayerBatch
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 2,
      } as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-batch" },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);
      await service.removePlayerBatch("r-batch", ["u3", "u4"]);

      expect(decrSpy).toHaveBeenCalledTimes(4);
      expect(decrSpy).toHaveBeenNthCalledWith(1, "r-auto", 1, {
        throwOnError: true,
        expectedBaseline: sharedBaseline,
      });
      expect(decrSpy).toHaveBeenNthCalledWith(2, "r-leave", 1, {
        throwOnError: true,
        expectedBaseline: sharedBaseline,
      });
      expect(decrSpy).toHaveBeenNthCalledWith(3, "r-rem", 1, {
        throwOnError: true,
        expectedBaseline: sharedBaseline,
      });
      expect(decrSpy).toHaveBeenNthCalledWith(4, "r-batch", 2, {
        throwOnError: true,
        expectedBaseline: sharedBaseline,
      });
      expect(readVersionSpy).toHaveBeenCalledTimes(4);
      expect(reconcileSpy).toHaveBeenCalledTimes(4);
    });

    it("reconciles instead of decrementing when reading the shared baseline fails before removal", async () => {
      vi.spyOn(
        (service as any).cache,
        "readSnapshotBaseline",
      ).mockResolvedValueOnce(null);
      const decrSpy = vi.spyOn(
        (service as any).cache,
        "decrementPlayerCountClamped",
      );
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce({
        version: 4,
        generation: "gen-fallback",
      });
      const reconcileSpy = vi
        .spyOn((service as any).cache, "reconcilePlayerCount")
        .mockResolvedValueOnce({ status: "reconciled", count: 2 });
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([{ id: "r1" }] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);

      await service.removePlayer("r1", "u2");

      expect(decrSpy).not.toHaveBeenCalled();
      expect(reconcileSpy).toHaveBeenCalledWith("r1", 2, {
        version: 4,
        generation: "gen-fallback",
      });
    });

    it("falls back to null baseline and completes DB deletion when readSnapshotBaseline hangs in leaveRoomWithResult, removePlayer, and removePlayerBatch", async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(
          (service as any).cache,
          "readSnapshotBaseline",
        ).mockImplementation(() => new Promise(() => {}));
        const decrSpy = vi.spyOn(
          (service as any).cache,
          "decrementPlayerCountClamped",
        );
        vi.spyOn((service as any).cache, "readCountVersion").mockResolvedValue({
          version: 4,
          generation: "gen-timeout",
        });
        const reconcileSpy = vi
          .spyOn((service as any).cache, "reconcilePlayerCount")
          .mockResolvedValue({ status: "reconciled", count: 1 });

        // 1. leaveRoomWithResult
        vi.mocked(prisma.$queryRaw)
          .mockResolvedValueOnce([
            { type: "PUBLIC", status: RoomStatus.WAITING, hostId: "u-host" },
          ] as any)
          .mockResolvedValueOnce([{ id: "r-leave" }] as any);
        vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce({
          id: "rp-u1",
        } as any);
        vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
          count: 1,
        } as any);
        vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
        vi.spyOn(service, "getRoom").mockResolvedValueOnce({
          id: "r-leave",
          hostId: "u-host",
          players: [{ userId: "u-host" }],
        } as any);
        const leavePromise = service.leaveRoomWithResult("r-leave", "u1");
        await vi.advanceTimersByTimeAsync(500);
        await leavePromise;

        // 2. removePlayer
        vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
          count: 1,
        } as any);
        vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
          { id: "r-rem" },
        ] as any);
        vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
        const removePromise = service.removePlayer("r-rem", "u2");
        await vi.advanceTimersByTimeAsync(500);
        await removePromise;

        // 3. removePlayerBatch
        vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
          count: 2,
        } as any);
        vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
          { id: "r-batch" },
        ] as any);
        vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
        const batchPromise = service.removePlayerBatch("r-batch", ["u3", "u4"]);
        await vi.advanceTimersByTimeAsync(500);
        await batchPromise;

        expect(prisma.roomPlayer.deleteMany).toHaveBeenCalledTimes(3);
        expect(decrSpy).not.toHaveBeenCalled();
        expect(reconcileSpy).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("rebuilds the missing snapshot under room lock instead of failing or replaying decrement when retrying after host leave deleted the snapshot", async () => {
      const rebuiltRoomRow = {
        id: "r-priv",
        code: "PRIV01",
        status: RoomStatus.WAITING,
        hostId: "u2",
        currentMatchId: null,
        timeLimit: 15,
        category: "ALL",
      };
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([
          { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
        ] as any)
        .mockResolvedValueOnce([
          { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u2" },
        ] as any)
        .mockResolvedValueOnce([rebuiltRoomRow] as any);
      vi.mocked(prisma.roomPlayer.findUnique)
        .mockResolvedValueOnce({ id: "rp-host" } as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce({
        userId: "u2",
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValueOnce({} as any);
      vi.mocked(prisma.roomPlayer.deleteMany)
        .mockResolvedValueOnce({ count: 1 } as any)
        .mockResolvedValueOnce({ count: 0 } as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.mocked(redis.srem).mockResolvedValue(1 as any);
      vi.mocked(redis.del).mockResolvedValue(1 as any);
      vi.mocked(redis.eval).mockRejectedValueOnce(
        new Error("decrement timeout"),
      );
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce(null);
      const missingBaseline = {
        exists: false,
        uninitGen: "",
        countVer: 0,
        pendingDelta: 0,
      };
      vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      ).mockResolvedValueOnce(missingBaseline);
      const rebuildSpy = vi
        .spyOn((service as any).cache, "rebuildMissingSnapshot")
        .mockResolvedValueOnce({ status: "rebuilt", count: 1 });
      const reconcileSpy = vi.spyOn(
        (service as any).cache,
        "reconcilePlayerCount",
      );
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r-priv",
        hostId: "u2",
        players: [{ userId: "u2" }],
      } as any);

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});
      const errorSpy = vi
        .spyOn((service as any).cache.logger, "error")
        .mockImplementation(() => {});

      await service.leaveRoomWithResult("r-priv", "u1");
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("incr"),
        ["room:r-priv", "room:r-priv:snapshot-fence"],
        ["3600"],
      );
      expect((service as any).pendingJoinReconciles.has("r-priv")).toBe(true);
      expect((service as any).pendingLeaveTransfers.get("r-priv:u1")).toEqual([
        expect.objectContaining({
          redisCleanupPending: true,
          snapshotInvalidationPending: false,
        }),
      ]);

      await service.leaveRoomWithResult("r-priv", "u1");
      // Must NOT replay decrement; must rebuild missing snapshot from DB under lock.
      expect(
        vi
          .mocked(redis.eval)
          .mock.calls.filter(([, keys]) => keys[0] === "room:r-priv"),
      ).toHaveLength(2);
      expect(reconcileSpy).not.toHaveBeenCalled();
      expect(rebuildSpy).toHaveBeenCalledWith(
        rebuiltRoomRow,
        1,
        missingBaseline,
      );
      expect((service as any).pendingJoinReconciles.has("r-priv")).toBe(false);
      expect((service as any).pendingLeaveTransfers.has("r-priv:u1")).toBe(
        false,
      );

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("recovers via rebuildMissingSnapshot after cleanupAutoLeftRooms failed decrement and deleted the snapshot", async () => {
      const rebuiltRoomRow = {
        id: "r-auto-priv",
        code: "AUTO01",
        status: RoomStatus.WAITING,
        hostId: "u2",
        currentMatchId: null,
        timeLimit: 20,
        category: "SCIENCE",
      };
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce(null);
      vi.mocked(redis.srem).mockResolvedValueOnce(1 as any);
      vi.mocked(redis.del).mockResolvedValue(1 as any);
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("eval failed"));
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        rebuiltRoomRow,
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(2);
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce(null);
      const missingBaseline = {
        exists: true,
        uninitGen: "uninit-auto",
        countVer: 1,
        pendingDelta: 0,
      };
      vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      ).mockResolvedValueOnce(missingBaseline);
      const rebuildSpy = vi
        .spyOn((service as any).cache, "rebuildMissingSnapshot")
        .mockResolvedValueOnce({ status: "rebuilt", count: 2 });

      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});
      const errorSpy = vi
        .spyOn((service as any).cache.logger, "error")
        .mockImplementation(() => {});

      await (service as any).cleanupAutoLeftRooms(
        [{ roomId: "r-auto-priv", count: 1, metadataChanged: true }],
        "u1",
        new Map([["r-auto-priv", 0]]),
        new Map([
          ["r-auto-priv", { exists: false, snapshotGen: "", reconcileGen: 0 }],
        ]),
      );
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("incr"),
        ["room:r-auto-priv", "room:r-auto-priv:snapshot-fence"],
        ["3600"],
      );
      expect((service as any).pendingJoinReconciles.has("r-auto-priv")).toBe(
        true,
      );

      // Next removal/cleanup reconciles via rebuild instead of failing or replaying delta.
      await (service as any).applyMembershipRemovalCacheDelta(
        "r-auto-priv",
        1,
        0,
      );
      expect(
        vi
          .mocked(redis.eval)
          .mock.calls.filter(([, keys]) => keys[0] === "room:r-auto-priv"),
      ).toHaveLength(2);
      expect(rebuildSpy).toHaveBeenCalledWith(
        rebuiltRoomRow,
        2,
        missingBaseline,
      );
      expect((service as any).pendingJoinReconciles.has("r-auto-priv")).toBe(
        false,
      );

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("blocks late rebuildMissingSnapshot EVAL after withRedisTimeout and disbandRoom teardown", async () => {
      vi.useFakeTimers();
      const snapshots = new Map<string, Record<string, string>>();
      const fences = new Map<string, string>();
      let releaseLateRebuild!: () => void;
      const lateRebuildGate = new Promise<void>((resolve) => {
        releaseLateRebuild = resolve;
      });
      const events: string[] = [];

      vi.mocked(redis.get).mockImplementation(async (key: string) => {
        return fences.get(key) ?? null;
      });
      vi.mocked(redis.hgetall).mockImplementation(async (key: string) => {
        return snapshots.get(key) ?? {};
      });
      vi.mocked(redis.eval).mockImplementation(
        async (script: string, keys: string[], args: string[]) => {
          const [snapKey, fenceKey] = keys;
          if (script.includes("set', KEYS[2], 'disbanded'")) {
            events.push("tombstone");
            snapshots.delete(snapKey);
            fences.set(fenceKey, "disbanded");
            return 1;
          }
          if (script.includes("curFence == 'disbanded'")) {
            await lateRebuildGate;
            events.push("late-rebuild-eval");
            const curFence = fences.get(fenceKey) ?? "0";
            if (curFence === "disbanded") {
              return -2;
            }
            const expectedFence = args[14] ?? "0";
            if (curFence !== expectedFence) {
              return -1;
            }
            if (snapshots.get(snapKey)?.id) {
              return -1;
            }
            snapshots.set(snapKey, {
              id: args[0],
              code: args[1],
              status: args[2],
              hostId: args[3],
              playerCount: args[7],
            });
            return Number(args[7]);
          }
          return 0;
        },
      );

      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        status: RoomStatus.WAITING,
      } as any);
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([
          {
            id: "r-late-disband",
            code: "LATE01",
            status: RoomStatus.WAITING,
            hostId: "u1",
            currentMatchId: null,
            timeLimit: 15,
            category: "ALL",
          },
        ] as any)
        .mockResolvedValueOnce([{ id: "r-late-disband" }] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.mocked(prisma.match.count).mockResolvedValueOnce(0);

      try {
        (service as any).markPendingJoinReconcile("r-late-disband");
        const reconcilePromise = (service as any).reconcileRoomPlayerCount(
          "r-late-disband",
        );
        const caught = reconcilePromise.catch((err: unknown) => {
          events.push("rebuild-timeout");
          return err;
        });

        await vi.advanceTimersByTimeAsync(600);
        const timeoutErr = await caught;
        expect(timeoutErr).toBeInstanceOf(Error);
        expect((timeoutErr as Error).message).toContain("Timed out after");

        // Teardown completes after timeout released the DB lock.
        await service.disbandRoom("r-late-disband");
        expect(fences.get("room:r-late-disband:snapshot-fence")).toBe(
          "disbanded",
        );

        // Now the late EVAL executes in Redis — tombstone must block it.
        releaseLateRebuild();
        await Promise.resolve();
        await Promise.resolve();

        expect(events).toEqual([
          "rebuild-timeout",
          "tombstone",
          "late-rebuild-eval",
        ]);
        expect(snapshots.has("room:r-late-disband")).toBe(false);

        // A follow-up reconcile sees the 'disbanded' tombstone and clears the
        // pending marker without acquiring FOR UPDATE or rebuilding.
        const queryRawCallsAfterDisband = vi.mocked(prisma.$queryRaw).mock.calls
          .length;
        await (service as any).reconcileRoomPlayerCount("r-late-disband");
        expect(vi.mocked(prisma.$queryRaw).mock.calls.length).toBe(
          queryRawCallsAfterDisband,
        );
        expect(
          (service as any).pendingJoinReconciles.has("r-late-disband"),
        ).toBe(false);
        expect(snapshots.has("room:r-late-disband")).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("blocks late rebuildMissingSnapshot EVAL after leaveRoomWithResult invalidation while allowing a fresh rebuild", async () => {
      vi.useFakeTimers();
      const snapshots = new Map<string, Record<string, string>>();
      const fences = new Map<string, string>();
      let blockNextRebuild = true;
      let releaseLateRebuild!: () => void;
      const lateRebuildGate = new Promise<void>((resolve) => {
        releaseLateRebuild = resolve;
      });
      const events: string[] = [];

      vi.mocked(redis.get).mockImplementation(async (key: string) => {
        return fences.get(key) ?? null;
      });
      vi.mocked(redis.hgetall).mockImplementation(async (key: string) => {
        return snapshots.get(key) ?? {};
      });
      vi.mocked(redis.eval).mockImplementation(
        async (script: string, keys: string[], args: string[]) => {
          const [snapKey, fenceKey] = keys;
          if (script.includes("redis.call('incr', KEYS[2])")) {
            events.push("invalidate");
            snapshots.delete(snapKey);
            const cur = fences.get(fenceKey);
            if (cur !== "disbanded") {
              fences.set(fenceKey, String(Number(cur ?? "0") + 1));
            }
            return 1;
          }
          if (script.includes("curFence == 'disbanded'")) {
            if (blockNextRebuild) {
              blockNextRebuild = false;
              await lateRebuildGate;
              events.push("late-rebuild-eval");
            } else {
              events.push("fresh-rebuild-eval");
            }
            const curFence = fences.get(fenceKey) ?? "0";
            if (curFence === "disbanded") {
              return -2;
            }
            const expectedFence = args[14] ?? "0";
            if (curFence !== expectedFence) {
              return -1;
            }
            if (snapshots.get(snapKey)?.id) {
              return -1;
            }
            snapshots.set(snapKey, {
              id: args[0],
              code: args[1],
              status: args[2],
              hostId: args[3],
              playerCount: args[7],
            });
            return Number(args[7]);
          }
          return 0;
        },
      );

      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        status: RoomStatus.WAITING,
      } as any);
      vi.mocked(prisma.$queryRaw)
        .mockResolvedValueOnce([
          {
            id: "r-late-inv",
            code: "LATE02",
            status: RoomStatus.WAITING,
            hostId: "u1",
            currentMatchId: null,
            timeLimit: 15,
            category: "ALL",
          },
        ] as any)
        .mockResolvedValueOnce([
          { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
        ] as any)
        .mockResolvedValueOnce([
          {
            id: "r-late-inv",
            code: "LATE02",
            status: RoomStatus.WAITING,
            hostId: "u2",
            currentMatchId: null,
            timeLimit: 15,
            category: "ALL",
          },
        ] as any);
      vi.mocked(prisma.roomPlayer.count)
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce({
        id: "rp-u1",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce({
        userId: "u2",
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValueOnce({} as any);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r-late-inv",
        status: RoomStatus.WAITING,
        hostId: "u2",
        players: [{ userId: "u2" }],
      } as any);

      try {
        (service as any).markPendingJoinReconcile("r-late-inv");
        const caught = (service as any)
          .reconcileRoomPlayerCount("r-late-inv")
          .catch((err: unknown) => {
            events.push("rebuild-timeout");
            return err;
          });

        await vi.advanceTimersByTimeAsync(600);
        expect(await caught).toBeInstanceOf(Error);

        // Simulate another API instance invalidating the snapshot on host transfer.
        const peerService = new RoomService(prisma, redis);
        vi.spyOn(peerService, "getRoom").mockResolvedValueOnce({
          id: "r-late-inv",
          status: RoomStatus.WAITING,
          hostId: "u2",
          players: [{ userId: "u2" }],
        } as any);
        await peerService.leaveRoomWithResult("r-late-inv", "u1");
        // Timeout fence bump incremented 0 -> 1, and peer invalidation bumped 1 -> 2.
        expect(fences.get("room:r-late-inv:snapshot-fence")).toBe("2");

        // Late rebuild with stale fence "0" must be rejected.
        releaseLateRebuild();
        await Promise.resolve();
        await Promise.resolve();
        expect(snapshots.has("room:r-late-inv")).toBe(false);

        // Fresh rebuild reads fence "2" and writes the new host state.
        await (service as any).reconcileRoomPlayerCount("r-late-inv");
        expect(snapshots.get("room:r-late-inv")).toEqual({
          id: "r-late-inv",
          code: "LATE02",
          status: RoomStatus.WAITING,
          hostId: "u2",
          playerCount: "1",
        });
        expect(events).toEqual([
          "invalidate",
          "rebuild-timeout",
          "invalidate",
          "late-rebuild-eval",
          "fresh-rebuild-eval",
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("blocks late rebuildMissingSnapshot EVAL after timeout even when an older API closes the room with plain DEL and no tombstone", async () => {
      vi.useFakeTimers();
      const snapshots = new Map<string, Record<string, string>>();
      const fences = new Map<string, string>();
      let releaseLateRebuild!: () => void;
      const lateRebuildGate = new Promise<void>((resolve) => {
        releaseLateRebuild = resolve;
      });
      const events: string[] = [];

      vi.mocked(redis.get).mockImplementation(async (key: string) => {
        return fences.get(key) ?? null;
      });
      vi.mocked(redis.hgetall).mockImplementation(async (key: string) => {
        return snapshots.get(key) ?? {};
      });
      vi.mocked(redis.eval).mockImplementation(
        async (script: string, keys: string[], args: string[]) => {
          const [snapKey, fenceKey] = keys;
          if (script.includes("redis.call('incr', KEYS[2])")) {
            events.push("timeout-fence-bump");
            snapshots.delete(snapKey);
            const cur = fences.get(fenceKey);
            if (cur !== "disbanded") {
              fences.set(fenceKey, String(Number(cur ?? "0") + 1));
            }
            return 1;
          }
          if (script.includes("curFence == 'disbanded'")) {
            await lateRebuildGate;
            events.push("late-rebuild-eval");
            const curFence = fences.get(fenceKey) ?? "0";
            if (curFence === "disbanded") {
              return -2;
            }
            const expectedFence = args[14] ?? "0";
            if (curFence !== expectedFence) {
              return -1;
            }
            snapshots.set(snapKey, {
              id: args[0],
              code: args[1],
              status: args[2],
              hostId: args[3],
              playerCount: args[7],
            });
            return Number(args[7]);
          }
          return 0;
        },
      );

      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        status: RoomStatus.WAITING,
      } as any);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        {
          id: "r-old-api-close",
          code: "OLD001",
          status: RoomStatus.WAITING,
          hostId: "u1",
          currentMatchId: null,
          timeLimit: 15,
          category: "ALL",
        },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);

      try {
        const caught = (service as any)
          .reconcileRoomPlayerCount("r-old-api-close")
          .catch((err: unknown) => {
            events.push("rebuild-timeout");
            return err;
          });

        await vi.advanceTimersByTimeAsync(600);
        expect(await caught).toBeInstanceOf(Error);
        expect(fences.get("room:r-old-api-close:snapshot-fence")).toBe("1");

        // Older API node closes the room and runs plain DEL without tombstone.
        snapshots.delete("room:r-old-api-close");
        events.push("old-api-del");

        releaseLateRebuild();
        await Promise.resolve();
        await Promise.resolve();

        expect(snapshots.has("room:r-old-api-close")).toBe(false);
        expect(events).toEqual([
          "timeout-fence-bump",
          "rebuild-timeout",
          "old-api-del",
          "late-rebuild-eval",
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("passes minHostVersion when retrying a failed leaveRoomWithResult host-transfer invalidation so stale gen-2 snapshots are still deleted", async () => {
      const invalidateSpy = vi.spyOn(
        (service as any).cache,
        "invalidateSnapshot",
      );
      vi.spyOn(service as any, "cleanupLeftRoomRedis").mockResolvedValue(
        undefined,
      );
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r-gen-retry",
        status: RoomStatus.WAITING,
        hostId: "u2",
        players: [{ userId: "u2" }],
      } as any);

      // Attempt 1 sees snapshotGen="gen-1", commits host transfer (hostVersion -> 1), fails invalidate.
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r-gen-retry",
        snapshotGen: "gen-1",
        reconcileGen: "0",
      });
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u1" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce({
        id: "rp-1",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findFirst).mockResolvedValueOnce({
        userId: "u2",
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValueOnce({
        id: "r-gen-retry",
        hostId: "u2",
        hostVersion: 1,
      } as any);
      invalidateSpy.mockRejectedValueOnce(new Error("redis blip"));

      await service.leaveRoomWithResult("r-gen-retry", "u1");
      expect(invalidateSpy).toHaveBeenNthCalledWith(
        1,
        "r-gen-retry",
        undefined,
      );

      // Attempt 2 retries with removed=null; even though snapshotGen changed to gen-2
      // (possibly rebuilt before the DB commit), retry must gate on minHostVersion=1.
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r-gen-retry",
        snapshotGen: "gen-2",
        reconcileGen: "0",
      });
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u2" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 0,
      } as any);
      invalidateSpy.mockResolvedValueOnce(true);

      await service.leaveRoomWithResult("r-gen-retry", "u1");
      expect(invalidateSpy).toHaveBeenNthCalledWith(2, "r-gen-retry", {
        minHostVersion: 1,
      });
    });

    it("does not skip retry invalidation when only local snapshotBaselineVersion changed without metadata proof", async () => {
      const invalidateSpy = vi
        .spyOn((service as any).cache, "invalidateSnapshot")
        .mockResolvedValueOnce(true);
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r-ver-retry",
        status: RoomStatus.WAITING,
        hostId: "u2",
        players: [{ userId: "u2" }],
      } as any);

      // Simulate a count-only reconcile bumping snapshotBaselineVersions 2 -> 3
      // while the pending leave invalidation has no metadata version proof.
      (service as any).snapshotBaselineVersions.set("r-ver-retry", 3);
      (service as any).pendingLeaveTransfers.set("r-ver-retry:u1", [
        {
          id: Symbol("pending-inv"),
          metadataChanged: true,
          redisCleanupPending: false,
          snapshotInvalidationPending: true,
          removedCount: 0,
          baselineVersion: 2,
          sharedBaseline: null,
        },
      ]);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { type: "PRIVATE", status: RoomStatus.WAITING, hostId: "u2" },
      ] as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValueOnce(null);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 0,
      } as any);

      await service.leaveRoomWithResult("r-ver-retry", "u1");
      expect(invalidateSpy).toHaveBeenCalledWith("r-ver-retry", undefined);
      expect((service as any).pendingLeaveTransfers.has("r-ver-retry:u1")).toBe(
        false,
      );
    });

    it("reads prior active room Redis baselines before entering DB transactions in createRoomWithMembership and joinWaitingRoom", async () => {
      let inTx = false;
      const baselineReadInTx: Array<{ roomId: string; inTx: boolean }> = [];
      vi.mocked(prisma.$transaction).mockImplementation((async (arg: any) => {
        if (typeof arg !== "function") return Promise.all(arg);
        inTx = true;
        try {
          return await arg(prisma);
        } finally {
          inTx = false;
        }
      }) as any);
      vi.spyOn(
        service as any,
        "readSnapshotBaselineWithTimeout",
      ).mockImplementation(async (roomId: string) => {
        baselineReadInTx.push({ roomId, inTx });
        return { exists: true, snapshotGen: `gen-${roomId}`, reconcileGen: 0 };
      });
      vi.mocked(prisma.roomPlayer.findMany).mockResolvedValue([
        { roomId: "r-old-1" },
        { roomId: "r-old-2" },
      ] as any);
      vi.mocked(prisma.$queryRaw).mockImplementation((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const sql = strings.join(" ");
        if (sql.includes('FROM "rooms"')) {
          return [
            {
              id: String(values[0]),
              maxPlayers: 100,
              status: RoomStatus.WAITING,
              type: "PUBLIC",
              hostId: "u-host",
            },
          ];
        }
        return [];
      }) as any);
      vi.mocked(prisma.room.create).mockResolvedValueOnce({
        id: "r-created",
        code: "NEW111",
        status: RoomStatus.WAITING,
        hostId: "u1",
        maxPlayers: 100,
        currentMatchId: null,
      } as any);
      vi.mocked(prisma.roomPlayer.create).mockResolvedValue({
        id: "rp-new",
      } as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.roomPlayer.findUnique).mockResolvedValue(null);
      vi.mocked(redis.eval).mockResolvedValue(1);
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r-target",
        players: [{ userId: "u1" }],
      } as any);

      await service.createRoomWithMembership("u1", "PUBLIC", 100);
      await (service as any).joinWaitingRoom(
        { id: "r-target", code: "TGT111" },
        "u1",
      );

      expect(baselineReadInTx).toEqual([
        { roomId: "r-old-1", inTx: false },
        { roomId: "r-old-2", inTx: false },
        { roomId: "r-target", inTx: false },
        { roomId: "r-old-1", inTx: false },
        { roomId: "r-old-2", inTx: false },
      ]);
    });
  });

  describe("reconciliation, pending leave, and cleanup edge cases", () => {
    it("defers join reconcile when pendingJoinReconciles is already marked and logs late increment reconcile failure", async () => {
      vi.useFakeTimers();
      try {
        (service as any).markPendingJoinReconcile("r-wait");
        vi.spyOn(
          service as any,
          "readSnapshotBaselineWithTimeout",
        ).mockResolvedValueOnce({
          exists: true,
          snapshotGen: "gen-1",
          reconcileGen: 0,
          clampGen: 0,
        });
        const reconcileSpy = vi
          .spyOn(service as any, "reconcileOrRecordPending")
          .mockResolvedValueOnce(undefined);
        vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
        vi.mocked(prisma.$queryRaw).mockImplementation((async (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => {
          const sql = strings.join(" ");
          if (sql.includes('FROM "rooms"')) {
            return [
              {
                id: String(values[0]),
                maxPlayers: 100,
                status: RoomStatus.WAITING,
                type: "PUBLIC",
                hostId: "u-host",
              },
            ];
          }
          return [];
        }) as any);
        vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
          id: "rp-1",
        } as any);
        vi.spyOn(service, "getRoom").mockResolvedValueOnce({
          id: "r-wait",
          players: [{ userId: "u2" }],
        } as any);

        await (service as any).joinWaitingRoom(
          { id: "r-wait", code: "WAIT01" },
          "u2",
        );
        expect(reconcileSpy).toHaveBeenCalledWith("r-wait", false);

        // Late increment settlement after timeout logs warning when reconcile throws
        let resolveLateIncr!: (v: number) => void;
        vi.spyOn(
          (service as any).cache,
          "incrementPlayerCount",
        ).mockImplementationOnce(
          () =>
            new Promise<number>((resolve) => {
              resolveLateIncr = resolve;
            }),
        );
        vi.spyOn(
          service as any,
          "readSnapshotBaselineWithTimeout",
        ).mockResolvedValueOnce({
          exists: true,
          snapshotGen: "gen-2",
          reconcileGen: 0,
          clampGen: 0,
        });
        vi.spyOn(
          service as any,
          "reconcileRoomPlayerCount",
        ).mockRejectedValueOnce(new Error("late reconcile boom"));
        const warnSpy = vi
          .spyOn((service as any).logger, "warn")
          .mockImplementation(() => {});
        vi.mocked(prisma.roomPlayer.findMany).mockResolvedValueOnce([]);
        vi.mocked(prisma.roomPlayer.create).mockResolvedValueOnce({
          id: "rp-2",
        } as any);
        vi.spyOn(service, "getRoom").mockResolvedValueOnce({
          id: "r-slow",
          players: [{ userId: "u2" }],
        } as any);

        const joinPromise = (service as any).joinWaitingRoom(
          { id: "r-slow", code: "SLOW01" },
          "u2",
        );
        await vi.advanceTimersByTimeAsync(1_000);
        await joinPromise;
        resolveLateIncr(2);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            "Failed to reconcile late join cache increment for room r-slow: late reconcile boom",
          ),
        );
        warnSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it("handles reconcileRoomPlayerCount failure branches for missing snapshot reappear, missing room, FINISHED under lock, disbanded rebuild, conflict rebuild, and failed reconcile", async () => {
      // 1. readPendingDeltaForRebuild returns null (snapshot reappeared)
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce(null);
      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        status: RoomStatus.WAITING,
      } as any);
      vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      ).mockResolvedValueOnce(null);
      await expect(service.reconcileRoomPlayerCount("r-reapp")).rejects.toThrow(
        "snapshot reappeared",
      );

      // 2. lockedRoom[0] missing inside transaction
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce({
        version: 1,
        generation: "gen-1",
      });
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([] as any);
      await expect(service.reconcileRoomPlayerCount("r-miss")).rejects.toThrow(
        "room missing",
      );

      // 3. lockedRoom[0] is FINISHED under lock during missing-snapshot rebuild
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce(null);
      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        status: RoomStatus.WAITING,
      } as any);
      vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      ).mockResolvedValueOnce({
        exists: false,
        uninitGen: "u-1",
        countVer: 0,
        pendingDelta: 0,
        fence: "0",
      });
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-fin-lock", status: RoomStatus.FINISHED },
      ] as any);
      (service as any).snapshotBaselineVersions.set("r-fin-lock", 2);
      await expect(
        service.reconcileRoomPlayerCount("r-fin-lock"),
      ).resolves.toBeUndefined();
      expect((service as any).snapshotBaselineVersions.has("r-fin-lock")).toBe(
        false,
      );

      // 4. rebuildMissingSnapshot returns disbanded
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce(null);
      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        status: RoomStatus.WAITING,
      } as any);
      vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      ).mockResolvedValueOnce({
        exists: false,
        uninitGen: "u-1",
        countVer: 0,
        pendingDelta: 0,
        fence: "0",
      });
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-disb", status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.spyOn(
        (service as any).cache,
        "rebuildMissingSnapshot",
      ).mockResolvedValueOnce({ status: "disbanded" });
      await expect(
        service.reconcileRoomPlayerCount("r-disb"),
      ).resolves.toBeUndefined();

      // 5. rebuildMissingSnapshot returns conflict
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce(null);
      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        status: RoomStatus.WAITING,
      } as any);
      vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      ).mockResolvedValueOnce({
        exists: false,
        uninitGen: "u-1",
        countVer: 0,
        pendingDelta: 0,
        fence: "0",
      });
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-conf", status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(1);
      vi.spyOn(
        (service as any).cache,
        "rebuildMissingSnapshot",
      ).mockResolvedValueOnce({ status: "conflict" });
      await expect(service.reconcileRoomPlayerCount("r-conf")).rejects.toThrow(
        "Failed to rebuild missing snapshot for room r-conf: conflict",
      );

      // 6. reconcilePlayerCount returns conflict
      vi.spyOn(
        (service as any).cache,
        "readCountVersion",
      ).mockResolvedValueOnce({
        version: 2,
        generation: "gen-2",
      });
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        { id: "r-rec-conf", status: RoomStatus.WAITING },
      ] as any);
      vi.mocked(prisma.roomPlayer.count).mockResolvedValueOnce(3);
      vi.spyOn(
        (service as any).cache,
        "reconcilePlayerCount",
      ).mockResolvedValueOnce({ status: "conflict" });
      await expect(
        service.reconcileRoomPlayerCount("r-rec-conf"),
      ).rejects.toThrow(
        "Failed to reconcile playerCount for room r-rec-conf: conflict",
      );
    });

    it("keeps snapshotBaselineVersion when pendingLeaveTransfers has an entry for the room", () => {
      (service as any).snapshotBaselineVersions.set("r-busy", 4);
      (service as any).pendingLeaveTransfers.set("r-busy:u1", [
        {
          id: Symbol("pending"),
          metadataChanged: false,
          redisCleanupPending: true,
          snapshotInvalidationPending: false,
          removedCount: 1,
          baselineVersion: 4,
          sharedBaseline: null,
        },
      ]);

      (service as any).cleanupSnapshotBaselineVersionIfIdle("r-busy");
      expect((service as any).snapshotBaselineVersions.get("r-busy")).toBe(4);
    });

    it("returns early from applyMembershipRemovalCacheDelta when removedCount <= 0", async () => {
      const decrSpy = vi.spyOn(
        (service as any).cache,
        "decrementPlayerCountClamped",
      );
      await (service as any).applyMembershipRemovalCacheDelta("r-zero", 0, 0);
      expect(decrSpy).not.toHaveBeenCalled();
    });

    it("cleans up baseline version in both updateRoomStatus branches when setting status to FINISHED", async () => {
      vi.spyOn((service as any).cache, "syncRoomState").mockResolvedValue(
        undefined,
      );
      vi.spyOn(
        (service as any).cache,
        "readPendingDeltaForRebuild",
      ).mockResolvedValue(null);

      // Conditional branch (expectedStatuses provided)
      (service as any).snapshotBaselineVersions.set("r-upd-1", 1);
      vi.mocked(prisma.room.updateMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.mocked(prisma.room.findUnique).mockResolvedValueOnce({
        id: "r-upd-1",
        status: RoomStatus.FINISHED,
        players: [],
      } as any);
      await service.updateRoomStatus(
        "r-upd-1",
        RoomStatus.FINISHED,
        undefined,
        [RoomStatus.WAITING],
      );
      expect((service as any).snapshotBaselineVersions.has("r-upd-1")).toBe(
        false,
      );

      // Unconditional branch (no expectedStatuses)
      (service as any).snapshotBaselineVersions.set("r-upd-2", 1);
      vi.mocked(prisma.room.update).mockResolvedValueOnce({
        id: "r-upd-2",
        status: RoomStatus.FINISHED,
        players: [],
      } as any);
      await service.updateRoomStatus("r-upd-2", RoomStatus.FINISHED);
      expect((service as any).snapshotBaselineVersions.has("r-upd-2")).toBe(
        false,
      );
    });

    it("records baselineVersionsByRoom in autoLeaveOtherRoomsInTx and logs warning when finalizeAutoLeftRooms snapshot invalidation fails", async () => {
      const baselineMap = new Map<string, number>();
      (service as any).snapshotBaselineVersions.set("r-auto-1", 5);
      vi.spyOn(
        service as any,
        "removeUserFromSingleActiveRoomInTx",
      ).mockResolvedValueOnce(null);

      await (service as any).removeOtherActiveRoomsInTx(
        prisma,
        "u1",
        "r-dest",
        ["r-auto-1"],
        undefined,
        baselineMap,
      );
      expect(baselineMap.get("r-auto-1")).toBe(5);

      // cleanupAutoLeftRooms without baselineVersionsByRoom + invalidateSnapshot failure
      vi.spyOn(service as any, "cleanupLeftRoomRedis").mockResolvedValueOnce(
        undefined,
      );
      vi.spyOn(
        (service as any).cache,
        "invalidateSnapshot",
      ).mockRejectedValueOnce(new Error("invalidate failed"));
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => {});

      await (service as any).cleanupAutoLeftRooms(
        [{ roomId: "r-auto-2", count: 1, metadataChanged: true }],
        "u1",
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to invalidate snapshot for auto-left room r-auto-2 (user u1): invalidate failed",
        ),
      );
      warnSpy.mockRestore();
    });

    it("preserves oldest stale pending baseline version and appends to existing pendingLeaveTransfers in leaveRoom", async () => {
      (service as any).snapshotBaselineVersions.set("r-stale", 10);
      (service as any).pendingLeaveTransfers.set("r-stale:u1", [
        {
          id: Symbol("first-pending"),
          metadataChanged: false,
          redisCleanupPending: true,
          snapshotInvalidationPending: false,
          removedCount: 1,
          baselineVersion: 2,
          sharedBaseline: null,
        },
      ]);
      vi.spyOn(service as any, "cleanupLeftRoomRedis").mockRejectedValueOnce(
        new Error("redis still down"),
      );
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        {
          id: "r-stale",
          status: RoomStatus.FINISHED,
          hostId: "u2",
          currentMatchId: null,
        },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r-stale",
        status: RoomStatus.FINISHED,
        hostId: "u2",
        players: [],
      } as any);

      await service.leaveRoom("r-stale", "u1");

      const remaining = (service as any).pendingLeaveTransfers.get(
        "r-stale:u1",
      );
      expect(remaining).toHaveLength(1);
      expect(remaining[0].baselineVersion).toBe(2);
    });

    it("keeps remaining inFlightLeavesByRoom count and appends to existing pendingLeaveTransfers during concurrent leaves", async () => {
      let releaseFirstCleanup!: () => void;
      const firstCleanupBlocked = new Promise<void>((resolve) => {
        releaseFirstCleanup = resolve;
      });
      let firstCleanupStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        firstCleanupStarted = resolve;
      });

      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        {
          id: "r-conc",
          status: RoomStatus.WAITING,
          hostId: "u-host",
          currentMatchId: null,
        },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.spyOn(service as any, "cleanupLeftRoomRedis")
        .mockImplementationOnce(async () => {
          firstCleanupStarted();
          await firstCleanupBlocked;
          throw new Error("first cleanup failed");
        })
        .mockRejectedValueOnce(new Error("second cleanup failed"));
      vi.spyOn(service, "getRoom").mockResolvedValue({
        id: "r-conc",
        status: RoomStatus.WAITING,
        hostId: "u-host",
        players: [],
      } as any);

      const firstLeave = service.leaveRoomWithResult("r-conc", "u1");
      await firstStarted;

      // Second leave runs while first is still blocked in cleanup:
      // first has not yet pushed its ownItem, so inject a concurrent pending
      // item before releasing first so we exercise existing.push(ownItem).
      const secondLeave = service.leaveRoomWithResult("r-conc", "u1");
      await secondLeave;

      // While first is still in flight, second leaves inFlightLeavesByRoom at 1.
      expect((service as any).inFlightLeavesByRoom.get("r-conc")).toBe(1);

      releaseFirstCleanup();
      await firstLeave;

      expect((service as any).inFlightLeavesByRoom.has("r-conc")).toBe(false);
      expect(
        (service as any).pendingLeaveTransfers.get("r-conc:u1"),
      ).toHaveLength(2);
    });

    it("preserves baselineVersionBeforeTx when baseline advances during leaveRoom without prior stale pending item", async () => {
      (service as any).snapshotBaselineVersions.set("r-adv", 5);
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        {
          id: "r-adv",
          status: RoomStatus.WAITING,
          hostId: "u2",
          currentMatchId: null,
        },
      ] as any);
      vi.mocked(prisma.roomPlayer.deleteMany).mockResolvedValueOnce({
        count: 1,
      } as any);
      vi.spyOn(service as any, "cleanupLeftRoomRedis").mockImplementationOnce(
        async () => {
          (service as any).bumpSnapshotBaselineVersion("r-adv");
          throw new Error("redis down after bump");
        },
      );
      vi.spyOn(service, "getRoom").mockResolvedValueOnce({
        id: "r-adv",
        status: RoomStatus.WAITING,
        hostId: "u2",
        players: [],
      } as any);

      await service.leaveRoom("r-adv", "u1");
      const remaining = (service as any).pendingLeaveTransfers.get("r-adv:u1");
      expect(remaining).toHaveLength(1);
      expect(remaining[0].baselineVersion).toBe(5);
    });
  });
});
