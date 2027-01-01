import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
} from "vitest";
import type { Server } from "socket.io";
import {
  MAX_PENDING_MATCH_RECONCILIATIONS,
  MatchmakingWorkerService,
} from "./matchmaking-worker.service";
import {
  MATCHMAKING_RESET_PAUSED_MESSAGE,
  type MatchmakingQueueStore,
  type MatchmakingTicket,
} from "./matchmaking-queue.store";
import type { BotService } from "./bot.service";
import type { RoomService } from "../room/room.service";
import type { GameLoopService } from "../match/game-loop.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { RedisService } from "../redis/redis.service";
import type { ClusterService } from "../cluster/cluster.service";
import {
  ErrorCode,
  MATCHMAKING_CONFIG,
  RoomError,
  RoomStatus,
  ServerEvent,
} from "@arena/shared";

describe("MatchmakingWorkerService", () => {
  let worker: MatchmakingWorkerService;
  let mockQueueStore: Mocked<
    Pick<
      MatchmakingQueueStore,
      | "getAllTickets"
      | "atomicPopTickets"
      | "addTicketIfLatest"
      | "getTicket"
      | "getQueueCount"
      | "isResetInProgress"
      | "tryEnterWorkerBatch"
      | "renewWorkerBatch"
      | "leaveWorkerBatch"
    >
  >;
  let mockBotService: Mocked<Pick<BotService, "ensureBotUsers">>;
  let mockRoomService: Mocked<
    Pick<
      RoomService,
      "createRoomWithMembership" | "disbandRoom" | "reconcileRoomCaches"
    >
  >;
  let mockGameLoopService: Mocked<Pick<GameLoopService, "forceStartRoomMatch">>;
  let mockPrisma: {
    roomPlayer: {
      create: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      deleteMany: ReturnType<typeof vi.fn>;
    };
    match: {
      findUnique: ReturnType<typeof vi.fn>;
    };
  };
  let mockRedis: Mocked<
    Pick<
      RedisService,
      | "sadd"
      | "srem"
      | "smembers"
      | "eval"
      | "acquireLeaseWithFence"
      | "renewLease"
      | "releaseLease"
    >
  >;
  let mockClusterService: Pick<ClusterService, "nodeId">;
  let socketEmitters: Map<string, { emit: ReturnType<typeof vi.fn> }>;
  let mockServer: Pick<Server, "to" | "in">;

  beforeEach(() => {
    mockQueueStore = {
      getAllTickets: vi.fn().mockResolvedValue([]),
      atomicPopTickets: vi.fn().mockImplementation((ids: string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            userId: id,
            username: `User_${id}`,
            elo: 1200,
            socketId: id === "u1" ? "s1" : id === "u2" ? "s2" : `socket_${id}`,
            joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000), // timed out
          })),
        ),
      ),
      addTicketIfLatest: vi.fn().mockResolvedValue(true),
      getTicket: vi.fn().mockResolvedValue(null),
      getQueueCount: vi.fn().mockResolvedValue(1),
      isResetInProgress: vi.fn().mockResolvedValue(false),
      tryEnterWorkerBatch: vi.fn().mockResolvedValue(true),
      renewWorkerBatch: vi.fn().mockResolvedValue(true),
      leaveWorkerBatch: vi.fn().mockResolvedValue(undefined),
    };

    mockBotService = {
      ensureBotUsers: vi.fn().mockResolvedValue([
        { id: "bot_1", username: "Bot_1" },
        { id: "bot_2", username: "Bot_2" },
      ]),
    };

    mockRoomService = {
      createRoomWithMembership: vi.fn().mockResolvedValue({
        room: {
          id: "room_123",
          code: "ARENA1",
        },
      }),
      disbandRoom: vi.fn().mockResolvedValue({ safetyNetMatchIds: [] }),
      reconcileRoomCaches: vi.fn().mockResolvedValue(undefined),
    };

    mockGameLoopService = {
      forceStartRoomMatch: vi.fn().mockResolvedValue({ id: "match_123" }),
    };

    mockPrisma = {
      roomPlayer: {
        create: vi.fn().mockResolvedValue({}),
        findUnique: vi.fn().mockResolvedValue(null),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      match: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };

    mockRedis = {
      sadd: vi.fn().mockResolvedValue(1),
      srem: vi.fn().mockResolvedValue(1),
      smembers: vi.fn().mockResolvedValue([]),
      eval: vi.fn().mockResolvedValue(0),
      acquireLeaseWithFence: vi
        .fn()
        .mockResolvedValue({ fence: 1, leaseValue: "node-1:1" }),
      renewLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(true),
    };

    mockClusterService = {
      nodeId: "node-1",
    };

    socketEmitters = new Map();
    const joinedByChannel = new Map<string, Set<string>>();
    mockServer = {
      to: vi.fn().mockImplementation((target: string | string[]) => {
        const targets = Array.isArray(target) ? target : [target];
        const emitters = targets.map((t) => {
          let emitter = socketEmitters.get(t);
          if (!emitter) {
            emitter = { emit: vi.fn() };
            socketEmitters.set(t, emitter);
          }
          return emitter;
        });
        if (emitters.length === 1) {
          return emitters[0];
        }
        return {
          emit: (...args: unknown[]) => {
            for (const emitter of emitters) {
              emitter.emit(...args);
            }
          },
        };
      }),
      in: vi.fn().mockImplementation((target: string) => ({
        socketsJoin: vi.fn().mockImplementation(async (channel: string) => {
          let members = joinedByChannel.get(channel);
          if (!members) {
            members = new Set();
            joinedByChannel.set(channel, members);
          }
          members.add(target);
        }),
        fetchSockets: vi
          .fn()
          .mockImplementation(async () =>
            [...(joinedByChannel.get(target) ?? [])].map((id) => ({ id })),
          ),
      })),
    };

    worker = new MatchmakingWorkerService(
      mockQueueStore as unknown as MatchmakingQueueStore,
      mockBotService as unknown as BotService,
      mockRoomService as unknown as RoomService,
      mockGameLoopService as unknown as GameLoopService,
      mockPrisma as unknown as PrismaService,
      mockRedis as unknown as RedisService,
      mockClusterService as unknown as ClusterService,
    );

    worker.setServer(mockServer as unknown as Server);
  });

  afterEach(async () => {
    await worker.onModuleDestroy();
  });

  it("does nothing if queue is empty", async () => {
    mockQueueStore.getAllTickets.mockResolvedValueOnce([]);
    await worker.tick();
    expect(mockRoomService.createRoomWithMembership).not.toHaveBeenCalled();
  });

  it("skips tick if leadership lease cannot be acquired", async () => {
    mockRedis.acquireLeaseWithFence.mockResolvedValueOnce(null);
    mockRedis.renewLease.mockResolvedValueOnce(false);

    await worker.tick();

    expect(mockQueueStore.getAllTickets).not.toHaveBeenCalled();
    expect(mockRoomService.createRoomWithMembership).not.toHaveBeenCalled();
  });

  it("matches players after timeout and auto-fills bots", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000), // timeout > 60s
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);

    await worker.tick();

    expect(mockQueueStore.atomicPopTickets).toHaveBeenCalledWith(
      ["u1", "u2"],
      tickets,
    );
    expect(mockRoomService.createRoomWithMembership).toHaveBeenCalledWith(
      "u1",
      "PUBLIC",
      100,
      15,
      "ALL",
      { skipAutoLeave: true },
    );
    expect(mockBotService.ensureBotUsers).toHaveBeenCalled();
    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(mockGameLoopService.forceStartRoomMatch).toHaveBeenCalledWith(
      "room_123",
      mockServer,
      expect.objectContaining({ assertCanLaunch: expect.any(Function) }),
    );
  });

  it("matches single player after 1 minute timeout and auto-fills bots", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);

    await worker.tick();

    expect(mockQueueStore.atomicPopTickets).toHaveBeenCalledWith(
      ["u1"],
      tickets,
    );
    expect(mockRoomService.createRoomWithMembership).toHaveBeenCalledWith(
      "u1",
      "PUBLIC",
      100,
      15,
      "ALL",
      { skipAutoLeave: true },
    );
    expect(mockBotService.ensureBotUsers).toHaveBeenCalled();
    expect(mockServer.to).toHaveBeenCalledWith("s1");
  });

  it("restores tickets when atomicPopTickets returns fewer than MIN_PLAYERS_TO_MATCH", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValue([]);

    await worker.tick();

    expect(mockRoomService.createRoomWithMembership).not.toHaveBeenCalled();
  });

  it("tracks successfully added human players when prisma.roomPlayer.create fails for second player", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
        ticketId: "ticket-u1",
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
        ticketId: "ticket-u2",
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("Foreign key violation"),
    );

    await worker.tick();

    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: true,
        queuedAt: tickets[1].joinedAt,
        queueAttemptId: "ticket-u2",
      }),
    );
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({
        roomId: "room_123",
        queueAttemptId: "ticket-u1",
      }),
    );
    expect(mockGameLoopService.forceStartRoomMatch).toHaveBeenCalledWith(
      "room_123",
      mockServer,
      expect.objectContaining({ assertCanLaunch: expect.any(Function) }),
    );
  });

  it("handles createRoom throwing without propagating from tick", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockRoomService.createRoomWithMembership.mockRejectedValueOnce(
      new Error("DB error"),
    );

    await expect(worker.tick()).resolves.toBeUndefined();
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledTimes(2);
  });

  it("re-enqueues tickets, cleans up room players, and closes room if forceStartRoomMatch fails after room creation", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockGameLoopService.forceStartRoomMatch.mockRejectedValueOnce(
      new Error("Failed to start loop"),
    );

    await expect(worker.tick()).resolves.toBeUndefined();
    expect(mockRoomService.createRoomWithMembership).toHaveBeenCalledTimes(1);
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledTimes(2);
    expect(mockPrisma.roomPlayer.deleteMany).toHaveBeenCalled();
    expect(mockRedis.srem).toHaveBeenCalled();
    expect(mockRoomService.disbandRoom).toHaveBeenCalledWith("room_123");
    expect(socketEmitters.get("s1")?.emit).not.toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.anything(),
    );
  });

  it("compensates players and closes room if socketsJoin fails", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockServer.in = vi.fn().mockImplementation(() => ({
      socketsJoin: vi
        .fn()
        .mockRejectedValueOnce(new Error("Socket join failed")),
    }));

    await expect(worker.tick()).resolves.toBeUndefined();
    expect(mockRoomService.createRoomWithMembership).toHaveBeenCalledTimes(1);
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledTimes(1);
    expect(mockRoomService.disbandRoom).toHaveBeenCalledWith("room_123");
    expect(mockGameLoopService.forceStartRoomMatch).not.toHaveBeenCalled();
    expect(socketEmitters.get("s1")?.emit).not.toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.anything(),
    );
  });

  it("confirms cross-node socket room membership via fetchSockets before starting match", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    const callOrder: string[] = [];
    const fetchSockets = vi
      .fn()
      .mockImplementationOnce(async () => {
        callOrder.push("fetch:1");
        return [{ id: "s1" }];
      })
      .mockImplementationOnce(async () => {
        callOrder.push("fetch:2");
        return [{ id: "s1" }, { id: "s2" }];
      });

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockServer.in = vi.fn().mockImplementation((target: string) => {
      if (target === "room:room_123") {
        return { fetchSockets };
      }
      return {
        socketsJoin: vi.fn().mockImplementation(() => {
          callOrder.push(`join:${target}`);
          return undefined; // void return like Socket.IO 4.8 + Redis adapter
        }),
      };
    });
    mockGameLoopService.forceStartRoomMatch.mockImplementationOnce(async () => {
      callOrder.push("forceStart");
      return { id: "match_123" };
    });

    await worker.tick();

    expect(fetchSockets).toHaveBeenCalledTimes(2);
    expect(callOrder).toEqual([
      "join:s1",
      "join:s2",
      "fetch:1",
      "fetch:2",
      "forceStart",
    ]);
  });

  it("bounds room membership confirmation by timeout and still proceeds with match start", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    const fetchSockets = vi.fn().mockResolvedValue([]);
    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockServer.in = vi.fn().mockImplementation((target: string) => {
      if (target === "room:room_123") {
        return { fetchSockets };
      }
      return { socketsJoin: vi.fn().mockReturnValue(undefined) };
    });

    vi.useFakeTimers();
    try {
      const tickPromise = worker.tick();
      await vi.advanceTimersByTimeAsync(600);
      await tickPromise;
    } finally {
      vi.useRealTimers();
    }

    expect(fetchSockets).toHaveBeenCalled();
    expect(mockGameLoopService.forceStartRoomMatch).toHaveBeenCalledWith(
      "room_123",
      mockServer,
      expect.objectContaining({ assertCanLaunch: expect.any(Function) }),
    );
  });

  it("rolls back room if fetchSockets rejects during room membership confirmation", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockServer.in = vi.fn().mockImplementation((target: string) => {
      if (target === "room:room_123") {
        return {
          fetchSockets: vi
            .fn()
            .mockRejectedValueOnce(new Error("Redis fetchSockets failed")),
        };
      }
      return { socketsJoin: vi.fn().mockReturnValue(undefined) };
    });

    await expect(worker.tick()).resolves.toBeUndefined();
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledTimes(1);
    expect(mockRoomService.disbandRoom).toHaveBeenCalledWith("room_123");
    expect(mockGameLoopService.forceStartRoomMatch).not.toHaveBeenCalled();
  });

  it("proceeds with match notification and forceStartRoomMatch even if ensureBotUsers fails", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockBotService.ensureBotUsers.mockRejectedValueOnce(
      new Error("Bot creation failed"),
    );

    await expect(worker.tick()).resolves.toBeUndefined();
    expect(mockRoomService.createRoomWithMembership).toHaveBeenCalledTimes(1);
    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({
        roomId: "room_123",
        roomCode: "ARENA1",
      }),
    );
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({
        roomId: "room_123",
        roomCode: "ARENA1",
      }),
    );
    expect(mockGameLoopService.forceStartRoomMatch).toHaveBeenCalledWith(
      "room_123",
      mockServer,
      expect.objectContaining({ assertCanLaunch: expect.any(Function) }),
    );
  });

  it("halts queue processing if leadership lease is lost before forming match", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    // First call (initial tick acquire): succeeds
    mockRedis.acquireLeaseWithFence.mockResolvedValueOnce({
      fence: 1,
      leaseValue: "node-1:1",
    });
    // Second call (inside processQueue before match formation): fails to renew and fails to acquire
    mockRedis.renewLease.mockResolvedValueOnce(false);
    mockRedis.acquireLeaseWithFence.mockResolvedValueOnce(null);

    await worker.tick();

    expect(mockQueueStore.atomicPopTickets).not.toHaveBeenCalled();
    expect(mockRoomService.createRoomWithMembership).not.toHaveBeenCalled();
  });

  it("does not match tickets with different categories", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt:
          Date.now() - Math.floor(MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 12), // not timed out
        category: "SCIENCE",
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt:
          Date.now() - Math.floor(MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 15), // not timed out
        category: "HISTORY",
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);

    await worker.tick();

    expect(mockRoomService.createRoomWithMembership).not.toHaveBeenCalled();
  });

  it("recovers player state and sends matched notification if RoomPlayer already exists", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    // Simulate roomPlayer.create failing (e.g. duplicate)
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("Unique constraint"),
    );
    // But findUnique finds existing membership
    mockPrisma.roomPlayer.findUnique.mockResolvedValueOnce({
      id: "rp_2",
      roomId: "room_123",
      userId: "u2",
      joinedAt: new Date(),
    });

    await worker.tick();

    // Redis synchronized
    expect(mockRedis.sadd).toHaveBeenCalledWith(
      expect.stringContaining("room_123"),
      "u2",
    );
    // Matched notification sent to both players
    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({ roomId: "room_123" }),
    );
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({ roomId: "room_123" }),
    );
    expect(mockQueueStore.addTicketIfLatest).not.toHaveBeenCalled();
  });

  it("re-enqueues ticket and emits MATCHMAKING_STATUS event when RoomPlayer creation fails and membership does not exist", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    // Simulate roomPlayer.create failing
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(new Error("DB error"));
    // And membership does not exist
    mockPrisma.roomPlayer.findUnique.mockResolvedValueOnce(null);

    await worker.tick();

    // RoomPlayer cleanup in DB and Redis
    expect(mockPrisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
      where: {
        roomId: "room_123",
        userId: "u2",
      },
    });
    expect(mockRedis.srem).toHaveBeenCalledWith(
      expect.stringContaining("room_123"),
      "u2",
    );
    // Ticket re-enqueued for failed player
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(tickets[1]);
    // Matchmaking status emitted to failed player's socket with isQueued: true
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: true,
        queuedAt: tickets[1].joinedAt,
      }),
    );
    // Successful host still receives matched
    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({ roomId: "room_123" }),
    );
  });

  it("re-enqueues ticket and emits MATCHMAKING_STATUS event when roomPlayer.findUnique rejects during recovery", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    // Simulate roomPlayer.create failing
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("RoomPlayer create DB error"),
    );
    // And roomPlayer.findUnique also rejects (uncertain DB state)
    mockPrisma.roomPlayer.findUnique.mockRejectedValueOnce(
      new Error("RoomPlayer findUnique connection error"),
    );

    await worker.tick();

    // RoomPlayer cleanup in DB and Redis
    expect(mockPrisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
      where: {
        roomId: "room_123",
        userId: "u2",
      },
    });
    expect(mockRedis.srem).toHaveBeenCalledWith(
      expect.stringContaining("room_123"),
      "u2",
    );
    // Verify player is not lost from queue: ticket is re-enqueued
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(tickets[1]);
    // Matchmaking status emitted to failed player's socket so client receives authoritative queue status
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: true,
        queuedAt: tickets[1].joinedAt,
      }),
    );
    // Successful host still receives matched notification
    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({ roomId: "room_123" }),
    );
  });

  it("emits ERROR event when re-enqueuing ticket fails in queueStore.addTicketIfLatest", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("RoomPlayer create DB error"),
    );
    mockPrisma.roomPlayer.findUnique.mockResolvedValueOnce(null);
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("Redis addTicket error"),
    );

    await worker.tick();

    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(tickets[1]);
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.ERROR,
      expect.objectContaining({
        code: "INTERNAL_ERROR",
        message: "Failed to join matched room",
      }),
    );
    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({ roomId: "room_123" }),
    );
  });

  it("skips re-enqueueing ticket when room player cleanup fails during recovery", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("RoomPlayer create DB error"),
    );
    mockPrisma.roomPlayer.findUnique.mockResolvedValueOnce(null);
    mockPrisma.roomPlayer.deleteMany.mockRejectedValueOnce(
      new Error("Prisma deleteMany error"),
    );

    await worker.tick();

    // Re-enqueue skipped due to cleanup failure
    expect(mockQueueStore.addTicketIfLatest).not.toHaveBeenCalled();
    // Error event still sent to client
    expect(mockServer.to).toHaveBeenCalledWith("s2");
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.ERROR,
      expect.objectContaining({
        code: "INTERNAL_ERROR",
        message: "Failed to join matched room",
      }),
    );
    // Successful host still receives matched notification
    expect(mockServer.to).toHaveBeenCalledWith("s1");
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_MATCHED,
      expect.objectContaining({ roomId: "room_123" }),
    );
  });

  it("passes roomId to ensureBotUsers and releases reservation when addBotToRoom fails", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    // First bot succeeds, second bot fails roomPlayer.create
    mockPrisma.roomPlayer.create
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("Bot insert failed"));

    await worker.tick();

    expect(mockBotService.ensureBotUsers).toHaveBeenCalledWith(
      MATCHMAKING_CONFIG.TARGET_PLAYERS_PER_MATCH - 1,
      1200,
      "room_123",
    );
    // Reservation released for bot_2 only
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["bot:room-reservations:room_123", "bot:reservation:bot_2"],
      ["room_123", "bot_2"],
    );
  });

  it("releases room bot reservations during rollbackMatchedRoom", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockRedis.smembers.mockResolvedValueOnce(["bot_1", "bot_2"]);
    mockGameLoopService.forceStartRoomMatch.mockRejectedValueOnce(
      new Error("Launch failed"),
    );

    await worker.tick();

    expect(mockRedis.smembers).toHaveBeenCalledWith(
      "bot:room-reservations:room_123",
    );
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      [
        "bot:room-reservations:room_123",
        "bot:reservation:bot_1",
        "bot:reservation:bot_2",
      ],
      ["room_123", "bot_1", "bot_2"],
    );
  });

  it("deletes bot RoomPlayer before releasing reservation when redis.sadd fails after roomPlayer.create", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    // u1 (host) wasn't created via addRemainingHumanPlayers; bot_1 and bot_2 call sadd
    mockRedis.sadd
      .mockResolvedValueOnce(1) // bot_1 succeeds
      .mockRejectedValueOnce(new Error("Redis SADD failed")); // bot_2 fails after roomPlayer.create

    await worker.tick();

    expect(mockPrisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
      where: { roomId: "room_123", userId: "bot_2" },
    });
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      ["bot:room-reservations:room_123", "bot:reservation:bot_2"],
      ["room_123", "bot_2"],
    );
  });

  it("keeps bot reservation when redis.sadd fails after roomPlayer.create and cleanup deleteMany also fails", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockRedis.sadd
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("Redis SADD failed"));
    mockPrisma.roomPlayer.deleteMany.mockRejectedValueOnce(
      new Error("DB cleanup failed"),
    );

    await worker.tick();

    expect(mockRedis.eval).not.toHaveBeenCalledWith(
      expect.any(String),
      ["bot:room-reservations:room_123", "bot:reservation:bot_2"],
      ["room_123", "bot_2"],
    );
  });

  it("deletes bot RoomPlayers before releasing room reservations if disbandRoom fails during rollback", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockRedis.smembers.mockResolvedValueOnce(["bot_1", "bot_2"]);
    mockGameLoopService.forceStartRoomMatch.mockRejectedValueOnce(
      new Error("Launch failed"),
    );
    mockRoomService.disbandRoom.mockRejectedValueOnce(
      new Error("Close room failed"),
    );

    await worker.tick();

    expect(mockPrisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
      where: {
        roomId: "room_123",
        userId: { in: ["bot_1", "bot_2"] },
      },
    });
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.any(String),
      [
        "bot:room-reservations:room_123",
        "bot:reservation:bot_1",
        "bot:reservation:bot_2",
      ],
      ["room_123", "bot_1", "bot_2"],
    );
  });

  it("manages polling timer and releases leader lease on module destroy", async () => {
    vi.useFakeTimers();
    try {
      mockQueueStore.getAllTickets.mockResolvedValueOnce([]);
      worker.onModuleInit();

      await vi.advanceTimersByTimeAsync(MATCHMAKING_CONFIG.TICK_INTERVAL_MS);
      expect(mockRedis.acquireLeaseWithFence).toHaveBeenCalled();

      // Lease release error is swallowed best-effort
      mockRedis.releaseLease.mockRejectedValueOnce(new Error("release failed"));
      await expect(worker.onModuleDestroy()).resolves.toBeUndefined();
      expect(mockRedis.releaseLease).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-enqueues matched tickets when room creation fails and logs per-ticket requeue failures", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1220,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 4000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    mockRoomService.createRoomWithMembership.mockRejectedValueOnce(
      new Error("createRoom failed"),
    );
    mockQueueStore.addTicketIfLatest
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error("requeue failed"));

    await worker.tick();

    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledTimes(2);
    expect(mockGameLoopService.forceStartRoomMatch).not.toHaveBeenCalled();
  });

  it("keeps bot reservations when smembers or deleteMany fails during rollback cleanup", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockGameLoopService.forceStartRoomMatch.mockRejectedValueOnce(
      new Error("Launch failed"),
    );
    mockRoomService.disbandRoom.mockRejectedValueOnce(
      new Error("Close room failed"),
    );
    mockRedis.smembers.mockRejectedValueOnce(new Error("smembers failed"));

    await worker.tick();
    expect(mockPrisma.roomPlayer.deleteMany).not.toHaveBeenCalledWith({
      where: {
        roomId: "room_123",
        userId: { in: expect.any(Array) },
      },
    });

    mockRedis.eval.mockClear();
    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockGameLoopService.forceStartRoomMatch.mockRejectedValueOnce(
      new Error("Launch failed 2"),
    );
    mockRoomService.disbandRoom.mockRejectedValueOnce(
      new Error("Close room failed 2"),
    );
    mockRedis.smembers.mockResolvedValueOnce(["bot_1"]);
    mockPrisma.roomPlayer.deleteMany.mockRejectedValue(
      new Error("deleteMany failed"),
    );

    await worker.tick();
    expect(mockRedis.eval).not.toHaveBeenCalledWith(
      expect.any(String),
      ["bot:room-reservations:room_123", "bot:reservation:bot_1"],
      ["room_123", "bot_1"],
    );
    mockPrisma.roomPlayer.deleteMany
      .mockReset()
      .mockResolvedValue({ count: 1 });
  });

  it("falls back to queue count 1 when getQueueCount fails after requeue and handles server without in()", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];

    const serverNoIn = {
      to: mockServer.to,
    } as unknown as Server;
    worker.setServer(serverNoIn);

    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("RoomPlayer create DB error"),
    );
    mockPrisma.roomPlayer.findUnique.mockResolvedValueOnce(null);
    mockQueueStore.getQueueCount.mockRejectedValueOnce(
      new Error("queue count unavailable"),
    );

    await worker.tick();

    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: true,
        playersInQueue: 1,
      }),
    );
  });

  it("returns early when server is unset or leader lease is not acquired", async () => {
    const bareWorker = new MatchmakingWorkerService(
      mockQueueStore as unknown as MatchmakingQueueStore,
      mockRoomService as unknown as RoomService,
      mockGameLoopService as unknown as GameLoopService,
      mockBotService as unknown as BotService,
      mockPrisma as unknown as PrismaService,
      mockRedis as unknown as RedisService,
      mockClusterService as unknown as ClusterService,
    );
    await bareWorker.tick();
    expect(mockRedis.acquireLeaseWithFence).not.toHaveBeenCalled();

    mockRedis.acquireLeaseWithFence.mockResolvedValueOnce(null);
    await worker.tick();
    expect(mockQueueStore.getAllTickets).not.toHaveBeenCalled();
  });

  it("logs error when processQueue throws during tick and resets isProcessing", async () => {
    mockQueueStore.getAllTickets.mockRejectedValueOnce(new Error("queue down"));
    await worker.tick();
    expect((worker as any).isProcessing).toBe(false);
  });

  it("skips auto-filling bots when room already has TARGET_PLAYERS_PER_MATCH players", async () => {
    const fullPlayers = Array.from(
      { length: MATCHMAKING_CONFIG.TARGET_PLAYERS_PER_MATCH },
      (_, idx) => ({
        userId: `u_${idx}`,
        username: `User_${idx}`,
        elo: 1200,
        socketId: `s_${idx}`,
        joinedAt: Date.now(),
      }),
    );

    await (worker as any).autoFillBotsForRoom(
      "room_full",
      "FULL01",
      fullPlayers,
    );
    expect(mockBotService.ensureBotUsers).not.toHaveBeenCalled();
  });

  it("handles unexpected throw inside completePostCreationLaunch by releasing bot reservations", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];
    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockRoomService.createRoomWithMembership.mockResolvedValueOnce({
      room: {
        id: "room_throw",
        code: "THRW01",
      },
    } as any);
    vi.spyOn(worker as any, "joinPlayerSocketsToRoom").mockRejectedValueOnce(
      new Error("unexpected join boom"),
    );
    const releaseSpy = vi
      .spyOn(worker as any, "releaseRoomBotReservationsSafely")
      .mockResolvedValueOnce(undefined);

    await worker.tick();

    expect(mockRoomService.disbandRoom).toHaveBeenCalledWith("room_throw");
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1" }),
    );
    expect(releaseSpy).toHaveBeenCalledWith("room_throw", {
      roomClosed: true,
    });
  });

  it("returns KEEP_RESERVATION when bot roomPlayer.create fails with unique violation", async () => {
    const uniqueErr = Object.assign(new Error("Unique constraint"), {
      code: "P2002",
    });
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(uniqueErr);
    const outcome = await (worker as any).addBotToRoom(
      "room_u",
      "bot_u",
      "Bot_U",
    );
    expect(outcome).toBe("KEEP_RESERVATION");
  });

  it("keeps bot reservations and index when Redis SREM cleanup fails, then retries on subsequent tick", async () => {
    mockRedis.smembers
      .mockResolvedValueOnce(["bot_1", "bot_2"])
      .mockResolvedValueOnce(["bot_1", "bot_2"]);
    mockPrisma.roomPlayer.deleteMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 0 });
    mockRedis.srem
      .mockRejectedValueOnce(new Error("redis srem failed"))
      .mockResolvedValueOnce(2);
    mockRedis.eval.mockResolvedValueOnce(2);

    await (worker as any).releaseRoomBotReservationsSafely("room_srem_fail");

    expect(mockRedis.srem).toHaveBeenCalledWith(
      "room:room_srem_fail:players",
      "bot_1",
      "bot_2",
    );
    expect(mockRedis.eval).not.toHaveBeenCalled();

    // Retry on next worker tick syncs Redis membership and releases index.
    await (worker as any).retryPendingBotCleanups();

    expect(mockRedis.srem).toHaveBeenCalledTimes(2);
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
    expect((worker as any).pendingBotCleanups.size).toBe(0);
  });

  it("joins matched human sockets to versioned membership channels before room channel", async () => {
    const joined: Array<{ target: string; channel: string }> = [];
    mockServer.in = vi.fn().mockImplementation((target: string) => ({
      socketsJoin: vi.fn().mockImplementation(async (channel: string) => {
        joined.push({ target, channel });
      }),
      fetchSockets: vi
        .fn()
        .mockImplementation(async () =>
          joined
            .filter((entry) => entry.channel === target)
            .map((entry) => ({ id: entry.target })),
        ),
    }));
    mockRoomService.createRoomWithMembership.mockResolvedValueOnce({
      room: {
        id: "room_ver",
        code: "VER123",
        hostId: "u1",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
      },
      hostMembershipId: "rp-host",
    } as any);
    mockPrisma.roomPlayer.create.mockResolvedValueOnce({ id: "rp-p2" } as any);
    mockQueueStore.getAllTickets.mockResolvedValueOnce([
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1210,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ]);

    await worker.tick();

    expect(joined).toEqual([
      { target: "s1", channel: "room-sub:room_ver:u1:rp-host" },
      { target: "s2", channel: "room-sub:room_ver:u2:rp-p2" },
      { target: "s1", channel: "room:room_ver" },
      { target: "s2", channel: "room:room_ver" },
    ]);
  });

  it("notifyQueueCanceled emits canceled MATCHMAKING_STATUS with explicit queueAttemptId or null", () => {
    worker.notifyQueueCanceled([
      { socketId: "s1", queueAttemptId: "attempt-a" },
      { socketId: "s1", queueAttemptId: "attempt-a" },
      "",
      "   ",
      "s2",
    ]);

    expect(mockServer.to).toHaveBeenCalledTimes(2);
    expect(mockServer.to).toHaveBeenNthCalledWith(1, "s1");
    expect(mockServer.to).toHaveBeenNthCalledWith(2, "s2");
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      {
        isQueued: false,
        queuedAt: null,
        elapsedSeconds: 0,
        estimatedWaitSeconds: Math.floor(
          MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 1000,
        ),
        playersInQueue: 0,
        queueAttemptId: "attempt-a",
      },
    );
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      {
        isQueued: false,
        queuedAt: null,
        elapsedSeconds: 0,
        estimatedWaitSeconds: Math.floor(
          MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 1000,
        ),
        playersInQueue: 0,
        queueAttemptId: null,
      },
    );
  });

  it("skips queue processing while system reset is in progress", async () => {
    mockQueueStore.isResetInProgress.mockResolvedValueOnce(true);

    await worker.tick();

    expect(mockQueueStore.getAllTickets).not.toHaveBeenCalled();
    expect(mockQueueStore.atomicPopTickets).not.toHaveBeenCalled();
  });

  it("emits canceled MATCHMAKING_STATUS when reset blocks requeue of popped tickets", async () => {
    const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
    const poppedTickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "User_u1",
        elo: 1200,
        socketId: "s1",
        joinedAt: oldTime,
        ticketId: "attempt-1",
      },
      {
        userId: "u2",
        username: "User_u2",
        elo: 1200,
        socketId: "s2",
        joinedAt: oldTime,
        ticketId: "attempt-2",
      },
    ];
    mockQueueStore.getAllTickets.mockResolvedValueOnce(poppedTickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(poppedTickets);
    mockRoomService.createRoomWithMembership.mockRejectedValueOnce(
      new Error("DB reset in progress"),
    );
    mockQueueStore.addTicketIfLatest.mockRejectedValue(
      new RoomError(ErrorCode.INTERNAL_ERROR, MATCHMAKING_RESET_PAUSED_MESSAGE),
    );

    await worker.tick();

    expect(mockQueueStore.tryEnterWorkerBatch).toHaveBeenCalledTimes(1);
    expect(mockQueueStore.leaveWorkerBatch).toHaveBeenCalledTimes(1);
    expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: false,
        queueAttemptId: "attempt-1",
      }),
    );
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: false,
        queueAttemptId: "attempt-2",
      }),
    );
  });

  it("notifyQueueCanceled returns early when socket list is empty or server is unset", () => {
    worker.notifyQueueCanceled([]);
    expect(mockServer.to).not.toHaveBeenCalled();

    (worker as any).server = undefined;
    worker.notifyQueueCanceled(["s1"]);
    expect(mockServer.to).not.toHaveBeenCalled();
  });

  it("notifyQueueCanceled logs emit failures and continues notifying other sockets", () => {
    const warnSpy = vi.spyOn((worker as any).logger, "warn");
    const emitted: string[] = [];
    (mockServer.to as any).mockImplementation((socketId: string) => ({
      emit: vi.fn(() => {
        emitted.push(socketId);
        if (socketId === "s-boom") throw new Error("emit boom");
        if (socketId === "s-string") throw "emit string";
      }),
    }));

    worker.notifyQueueCanceled(["s-boom", "s-string", "s-ok"]);

    expect(emitted).toEqual(["s-boom", "s-string", "s-ok"]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("emit boom"));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("emit string"),
    );
  });

  it("halts queue processing without popping tickets when worker batch entry is blocked by reset", async () => {
    const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: oldTime,
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: oldTime,
      },
    ];
    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.tryEnterWorkerBatch.mockResolvedValueOnce(false);
    const warnSpy = vi.spyOn((worker as any).logger, "warn");

    await worker.tick();

    expect(mockQueueStore.tryEnterWorkerBatch).toHaveBeenCalledTimes(1);
    expect(mockQueueStore.atomicPopTickets).not.toHaveBeenCalled();
    expect(mockQueueStore.leaveWorkerBatch).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("System reset in progress"),
    );
  });

  it("logs and swallows leaveWorkerBatch failures with Error and non-Error reasons", async () => {
    const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: oldTime,
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: oldTime,
      },
    ];
    mockQueueStore.getAllTickets.mockResolvedValue(tickets);
    mockQueueStore.leaveWorkerBatch
      .mockRejectedValueOnce(new Error("leave boom"))
      .mockRejectedValueOnce("leave string");
    const warnSpy = vi.spyOn((worker as any).logger, "warn");

    await worker.tick();
    await worker.tick();

    expect(mockQueueStore.atomicPopTickets).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("leave boom"));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("leave string"),
    );
  });

  it("continues rollback when isResetInProgress fails after requeue addTicket failure", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];
    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("RoomPlayer create DB error"),
    );
    mockPrisma.roomPlayer.findUnique.mockResolvedValueOnce(null);
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("Redis addTicket error"),
    );
    mockQueueStore.isResetInProgress
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("redis timeout"));

    await worker.tick();

    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.ERROR,
      expect.objectContaining({ message: "Failed to join matched room" }),
    );
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({ isQueued: false }),
    );
  });

  it("notifies canceled status when requeue fails while reset is in progress but error is not reset-shaped", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 2000),
      },
    ];
    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
    mockPrisma.roomPlayer.create.mockRejectedValueOnce(
      new Error("RoomPlayer create DB error"),
    );
    mockPrisma.roomPlayer.findUnique.mockResolvedValueOnce(null);
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("generic redis write failure"),
    );
    mockQueueStore.isResetInProgress
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await worker.tick();

    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({ isQueued: false }),
    );
  });

  it("renews worker batch marker during long batches and skips room creation/requeue after marker loss", async () => {
    vi.useFakeTimers();
    try {
      const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
      const tickets: MatchmakingTicket[] = [
        {
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: oldTime,
          ticketId: "t1",
        },
        {
          userId: "u2",
          username: "Bob",
          elo: 1250,
          socketId: "s2",
          joinedAt: oldTime,
          ticketId: "t2",
        },
      ];
      mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
      let resolvePop!: (popped: MatchmakingTicket[]) => void;
      mockQueueStore.atomicPopTickets.mockImplementationOnce(
        () =>
          new Promise<MatchmakingTicket[]>((resolve) => {
            resolvePop = resolve;
          }),
      );
      mockQueueStore.renewWorkerBatch.mockResolvedValueOnce(false);

      const tickPromise = worker.tick();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mockQueueStore.renewWorkerBatch).toHaveBeenCalledTimes(1);

      resolvePop(tickets);
      await tickPromise;

      expect(mockRoomService.createRoomWithMembership).not.toHaveBeenCalled();
      expect(mockQueueStore.addTicketIfLatest).not.toHaveBeenCalled();
      expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_STATUS,
        expect.objectContaining({ isQueued: false, queueAttemptId: "t1" }),
      );
      expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_STATUS,
        expect.objectContaining({ isQueued: false, queueAttemptId: "t2" }),
      );
      expect(mockQueueStore.leaveWorkerBatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips Redis sadd, bot fill, socket join, and match start when lease is lost while roomPlayer.create is in flight", async () => {
    vi.useFakeTimers();
    try {
      const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
      const tickets: MatchmakingTicket[] = [
        {
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: oldTime,
          ticketId: "t1",
        },
        {
          userId: "u2",
          username: "Bob",
          elo: 1250,
          socketId: "s2",
          joinedAt: oldTime,
          ticketId: "t2",
        },
      ];
      mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
      mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);

      let resolveCreate!: (val: { id: string }) => void;
      mockPrisma.roomPlayer.create.mockImplementationOnce(
        () =>
          new Promise<{ id: string }>((resolve) => {
            resolveCreate = resolve;
          }),
      );
      mockQueueStore.renewWorkerBatch.mockResolvedValueOnce(false);

      const tickPromise = worker.tick();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mockQueueStore.renewWorkerBatch).toHaveBeenCalledTimes(1);

      resolveCreate({ id: "rp-late" });
      await tickPromise;

      expect(mockRedis.sadd).not.toHaveBeenCalled();
      expect(mockBotService.ensureBotUsers).not.toHaveBeenCalled();
      expect(mockGameLoopService.forceStartRoomMatch).not.toHaveBeenCalled();
      expect(mockQueueStore.addTicketIfLatest).not.toHaveBeenCalled();
      expect(mockPrisma.roomPlayer.deleteMany).toHaveBeenCalledWith({
        where: { roomId: "room_123" },
      });
      expect(mockRedis.srem).toHaveBeenCalled();
      expect(mockRoomService.disbandRoom).toHaveBeenCalledWith("room_123");
      expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_STATUS,
        expect.objectContaining({ isQueued: false, queueAttemptId: "t1" }),
      );
      expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_STATUS,
        expect.objectContaining({ isQueued: false, queueAttemptId: "t2" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("enters worker batch before getAllTickets and leaves in finally even when queue is empty", async () => {
    mockQueueStore.getAllTickets.mockResolvedValueOnce([]);
    await worker.tick();

    expect(mockQueueStore.tryEnterWorkerBatch).toHaveBeenCalledTimes(1);
    expect(mockQueueStore.getAllTickets).toHaveBeenCalledTimes(1);
    expect(
      mockQueueStore.tryEnterWorkerBatch.mock.invocationCallOrder[0],
    ).toBeLessThan(mockQueueStore.getAllTickets.mock.invocationCallOrder[0]);
    expect(mockQueueStore.leaveWorkerBatch).toHaveBeenCalledTimes(1);
  });

  it("reconciles match state after lease loss during forceStartRoomMatch (active emits MATCHED, deleted emits canceled)", async () => {
    const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: oldTime,
        ticketId: "t1",
      },
      {
        userId: "u2",
        username: "Bob",
        elo: 1250,
        socketId: "s2",
        joinedAt: oldTime,
        ticketId: "t2",
      },
    ];

    // Case A: match row still active -> emit MATCHMAKING_MATCHED
    {
      vi.useFakeTimers();
      try {
        mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
        mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
        mockQueueStore.renewWorkerBatch.mockResolvedValueOnce(false);
        mockPrisma.match.findUnique.mockResolvedValueOnce({
          id: "match_active",
          status: "ROUND_ACTIVE",
        });
        let resolveStart!: (val: { id: string }) => void;
        mockGameLoopService.forceStartRoomMatch.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStart = resolve;
            }),
        );

        const p = worker.tick();
        await vi.advanceTimersByTimeAsync(20_000);
        resolveStart({ id: "match_active" });
        await p;

        expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
          ServerEvent.MATCHMAKING_MATCHED,
          expect.objectContaining({
            matchId: "match_active",
            queueAttemptId: "t1",
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    }

    socketEmitters.get("s1")?.emit.mockClear();
    socketEmitters.get("s2")?.emit.mockClear();

    // Case B: match row deleted by reset -> emit canceled with queueAttemptId
    {
      vi.useFakeTimers();
      try {
        mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
        mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
        mockQueueStore.renewWorkerBatch.mockResolvedValueOnce(false);
        mockPrisma.match.findUnique.mockResolvedValueOnce(null);
        let resolveStart!: (val: { id: string }) => void;
        mockGameLoopService.forceStartRoomMatch.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStart = resolve;
            }),
        );

        const p = worker.tick();
        await vi.advanceTimersByTimeAsync(20_000);
        resolveStart({ id: "match_gone" });
        await p;

        expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
          ServerEvent.MATCHMAKING_STATUS,
          expect.objectContaining({ isQueued: false, queueAttemptId: "t1" }),
        );
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("retains pending match reconciliation on DB read error instead of falsely canceling, and retries on next tick", async () => {
    vi.useFakeTimers();
    try {
      const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
      const tickets: MatchmakingTicket[] = [
        {
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: oldTime,
          ticketId: "t1",
        },
        {
          userId: "u2",
          username: "Bob",
          elo: 1250,
          socketId: "s2",
          joinedAt: oldTime,
          ticketId: "t2",
        },
      ];
      mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
      mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
      mockQueueStore.renewWorkerBatch.mockResolvedValueOnce(false);
      mockPrisma.match.findUnique
        .mockRejectedValueOnce(new Error("db timeout"))
        .mockResolvedValueOnce({ id: "match_retry", status: "ROUND_ACTIVE" });
      let resolveStart!: (val: { id: string }) => void;
      mockGameLoopService.forceStartRoomMatch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );

      const firstTick = worker.tick();
      await vi.advanceTimersByTimeAsync(20_000);
      resolveStart({ id: "match_retry" });
      await firstTick;

      expect(socketEmitters.get("s1")).toBeUndefined();
      expect(socketEmitters.get("s2")).toBeUndefined();

      mockQueueStore.getAllTickets.mockResolvedValueOnce([]);
      await worker.tick();

      expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_MATCHED,
        expect.objectContaining({
          matchId: "match_retry",
          queueAttemptId: "t1",
        }),
      );
      expect(socketEmitters.get("player:u1")?.emit).toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_MATCHED,
        expect.objectContaining({
          matchId: "match_retry",
          queueAttemptId: "t1",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries pending match reconciliations even without leadership when reset is not in progress, and skips during reset", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now(),
        ticketId: "t1",
      },
    ];
    (worker as any).pendingMatchReconciliations.set("m-non-leader", {
      room: { id: "r1", code: "CODE1" },
      players: tickets,
    });

    // Without leadership while reset is in progress -> defer retry.
    mockRedis.acquireLeaseWithFence.mockResolvedValueOnce(null);
    mockRedis.renewLease.mockResolvedValueOnce(false);
    mockQueueStore.isResetInProgress.mockResolvedValueOnce(true);

    await worker.tick();

    expect(mockPrisma.match.findUnique).not.toHaveBeenCalled();
    expect((worker as any).pendingMatchReconciliations.size).toBe(1);

    // Without leadership once reset ends -> still reconciles and notifies player channel for reconnected sockets.
    mockRedis.acquireLeaseWithFence.mockResolvedValueOnce(null);
    mockRedis.renewLease.mockResolvedValueOnce(false);
    mockQueueStore.isResetInProgress.mockResolvedValueOnce(false);
    mockPrisma.match.findUnique.mockResolvedValueOnce(null);

    await worker.tick();

    expect(mockPrisma.match.findUnique).toHaveBeenCalledWith({
      where: { id: "m-non-leader" },
      select: { id: true, status: true },
    });
    expect(mockQueueStore.getAllTickets).not.toHaveBeenCalled();
    expect((worker as any).pendingMatchReconciliations.size).toBe(0);
    expect(socketEmitters.get("player:u1")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: false,
        queueAttemptId: "t1",
      }),
    );
  });

  it("applies backpressure before processQueue when pendingMatchReconciliations reaches the limit without dropping entries", async () => {
    const pending = (worker as any).pendingMatchReconciliations as Map<
      string,
      { room: { id: string; code: string }; players: MatchmakingTicket[] }
    >;
    for (let i = 0; i < MAX_PENDING_MATCH_RECONCILIATIONS; i++) {
      pending.set(`m-bp-${i}`, {
        room: { id: `r-${i}`, code: `C${i}` },
        players: [
          {
            userId: `u-${i}`,
            username: `User_${i}`,
            elo: 1200,
            socketId: `s-${i}`,
            joinedAt: Date.now(),
            ticketId: `t-${i}`,
          },
        ],
      });
    }
    mockPrisma.match.findUnique.mockRejectedValue(new Error("db read down"));

    await worker.tick();

    expect(pending.size).toBe(MAX_PENDING_MATCH_RECONCILIATIONS);
    expect(mockQueueStore.getAllTickets).not.toHaveBeenCalled();
    expect(mockQueueStore.tryEnterWorkerBatch).not.toHaveBeenCalled();
  });

  it("does not run compensateLostLeaseRoom when joinPlayerSocketsToRoom already rolled back and requeued tickets", async () => {
    vi.useFakeTimers();
    try {
      const oldTime = Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000);
      const tickets: MatchmakingTicket[] = [
        {
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: oldTime,
          ticketId: "t1",
        },
        {
          userId: "u2",
          username: "Bob",
          elo: 1250,
          socketId: "s2",
          joinedAt: oldTime,
          ticketId: "t2",
        },
      ];
      mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
      mockQueueStore.atomicPopTickets.mockResolvedValueOnce(tickets);
      mockQueueStore.renewWorkerBatch.mockResolvedValueOnce(false);
      (mockServer.in as ReturnType<typeof vi.fn>).mockImplementation(() => ({
        socketsJoin: vi
          .fn()
          .mockRejectedValueOnce(new Error("socket join err")),
        fetchSockets: vi.fn().mockResolvedValue([]),
      }));
      // Delay addTicketIfLatest slightly so renewWorkerBatch flips leaseLost during rollbackMatchedRoom.
      mockQueueStore.addTicketIfLatest.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
        return true;
      });

      await worker.tick();

      // Tickets were re-queued and must NOT receive a second lost-lease cancel event.
      expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledTimes(2);
      expect(socketEmitters.get("s1")?.emit).toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_STATUS,
        expect.objectContaining({ isQueued: true, queueAttemptId: "t1" }),
      );
      expect(socketEmitters.get("s1")?.emit).not.toHaveBeenCalledWith(
        ServerEvent.MATCHMAKING_STATUS,
        expect.objectContaining({ isQueued: false, queueAttemptId: "t1" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews leadership lease periodically while launchMatchedGame is in flight", async () => {
    vi.useFakeTimers();
    try {
      let resolveLaunch!: (value: { id: string }) => void;
      let renewCallsBeforeWait = 0;
      mockGameLoopService.forceStartRoomMatch.mockImplementationOnce(() => {
        renewCallsBeforeWait = mockRedis.renewLease.mock.calls.length;
        return new Promise<{ id: string }>((resolve) => {
          resolveLaunch = resolve;
        });
      });
      mockQueueStore.getAllTickets.mockResolvedValueOnce([
        {
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
        },
      ]);

      const tickPromise = worker.tick();
      await vi.advanceTimersByTimeAsync(3000);
      const timerCalls =
        mockRedis.renewLease.mock.calls.slice(renewCallsBeforeWait);
      expect(timerCalls.length).toBeGreaterThanOrEqual(1);
      expect(timerCalls).toContainEqual(["matchmaking:leader", "node-1:1", 5]);

      resolveLaunch({ id: "match_slow" });
      await tickPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes orphan room and re-queues players when post-creation launch throws unexpectedly", async () => {
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];
    mockQueueStore.getAllTickets.mockResolvedValueOnce(tickets);
    // Simulate unexpected throw inside addRemainingHumanPlayers
    vi.spyOn(worker as any, "addRemainingHumanPlayers").mockRejectedValueOnce(
      new Error("Unexpected launch crash"),
    );

    await worker.tick();

    expect(mockRoomService.disbandRoom).toHaveBeenCalledWith("room_123");
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1" }),
    );
  });

  it("releases a lease acquired after onModuleDestroy and never starts renewal timer", async () => {
    let resolveAcquire!: (v: { leaseValue: string; fence: number }) => void;
    mockRedis.acquireLeaseWithFence.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAcquire = resolve;
        }),
    );

    const tickPromise = worker.tick();
    await worker.onModuleDestroy();
    resolveAcquire({ leaseValue: "node-1:99", fence: 99 });
    await tickPromise;

    expect(mockRedis.releaseLease).toHaveBeenCalledWith(
      "matchmaking:leader",
      "node-1:99",
    );
    expect((worker as any).leaderToken).toBeUndefined();
    expect((worker as any).launchLeaseRenewTimer).toBeNull();
    expect(mockQueueStore.getAllTickets).not.toHaveBeenCalled();
  });

  it("releases renewed lease if destroyed during renewLease and returns no-op renewer when destroyed", async () => {
    (worker as any).leaderToken = "node-1:42";
    let resolveRenew!: (v: boolean) => void;
    mockRedis.renewLease.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRenew = resolve;
        }),
    );

    const tickPromise = worker.tick();
    await worker.onModuleDestroy();
    resolveRenew(true);
    await tickPromise;

    expect(mockRedis.releaseLease).toHaveBeenCalledWith(
      "matchmaking:leader",
      "node-1:42",
    );
    expect((worker as any).leaderToken).toBeUndefined();

    // startLaunchLeaseRenewal returns no-op when destroyed
    const stop = (worker as any).startLaunchLeaseRenewal();
    expect(() => stop()).not.toThrow();
    expect((worker as any).activeLaunches).toBe(0);
    expect((worker as any).launchLeaseRenewTimer).toBeNull();
  });

  it("stops launch renewal timer on lost lease and survives renewLease rejection", async () => {
    vi.useFakeTimers();
    try {
      (worker as any).leaderToken = "node-1:7";
      mockRedis.renewLease
        .mockRejectedValueOnce(new Error("transient renew err"))
        .mockResolvedValueOnce(false);

      const stop = (worker as any).startLaunchLeaseRenewal();
      await vi.advanceTimersByTimeAsync(3000);
      expect((worker as any).launchLeaseRenewInFlight).toBe(false);
      expect((worker as any).leaderToken).toBe("node-1:7");

      await vi.advanceTimersByTimeAsync(3000);
      expect((worker as any).leaderToken).toBeUndefined();
      expect((worker as any).launchLeaseRenewTimer).toBeNull();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("compensates lost-lease room when unexpected launch error happens after lease loss", async () => {
    const compensateSpy = vi
      .spyOn(worker as any, "compensateLostLeaseRoom")
      .mockResolvedValueOnce(undefined);
    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];
    vi.spyOn(worker as any, "addRemainingHumanPlayers").mockRejectedValueOnce(
      new Error("post-lease crash"),
    );

    await (worker as any).launchMatchedGame(tickets, () => false);
    // createRoomOrRequeue short-circuits when lease is already lost; test mid-flight flip
    let calls = 0;
    const flipLease = () => {
      calls += 1;
      return calls <= 1;
    };
    vi.spyOn(worker as any, "addRemainingHumanPlayers").mockRejectedValueOnce(
      new Error("mid-flight crash"),
    );
    await (worker as any).launchMatchedGame(tickets, flipLease);
    expect(compensateSpy).toHaveBeenCalledWith(
      "room_123",
      tickets,
      "after unexpected launch error",
    );
  });

  it("handles destroyed acquireOrRenewLeadership, in-flight renewal guard, and mid-launch lease-loss branches", async () => {
    // acquireOrRenewLeadership early return when destroyed
    (worker as any).isDestroyed = true;
    await expect(
      (worker as any).acquireOrRenewLeadership(),
    ).resolves.toBeNull();
    (worker as any).isDestroyed = false;

    // startLaunchLeaseRenewal interval skips when launchLeaseRenewInFlight is true
    vi.useFakeTimers();
    try {
      (worker as any).leaderToken = "node-1:8";
      (worker as any).launchLeaseRenewInFlight = true;
      mockRedis.renewLease.mockClear();
      const stop = (worker as any).startLaunchLeaseRenewal();
      await vi.advanceTimersByTimeAsync(3000);
      expect(mockRedis.renewLease).not.toHaveBeenCalled();
      (worker as any).launchLeaseRenewInFlight = false;
      stop();
    } finally {
      vi.useRealTimers();
    }

    const tickets: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: Date.now() - (MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS + 5000),
      },
    ];
    const compensateSpy = vi
      .spyOn(worker as any, "compensateLostLeaseRoom")
      .mockResolvedValue(undefined);
    vi.spyOn(worker as any, "createRoomOrRequeue").mockResolvedValue({
      room: { id: "room_ll", code: "LL1" },
      hostMembershipId: "hm1",
    });
    vi.spyOn(worker as any, "addRemainingHumanPlayers").mockResolvedValue({
      successfulPlayers: tickets,
      membershipIdsByUserId: new Map(),
    });

    // 1. Lease lost right after autoFillBotsForRoom
    let c1 = 0;
    vi.spyOn(worker as any, "autoFillBotsForRoom").mockResolvedValueOnce(
      undefined,
    );
    await (worker as any).launchMatchedGame(tickets, () => {
      c1 += 1;
      return c1 <= 1;
    });
    expect(compensateSpy).toHaveBeenLastCalledWith(
      "room_ll",
      tickets,
      "after auto-filling bots",
    );

    // 2. joinPlayerSocketsToRoom returns LEASE_LOST
    vi.spyOn(worker as any, "autoFillBotsForRoom").mockResolvedValueOnce(
      undefined,
    );
    vi.spyOn(worker as any, "joinPlayerSocketsToRoom").mockResolvedValueOnce(
      "LEASE_LOST",
    );
    await (worker as any).launchMatchedGame(tickets, () => true);
    expect(compensateSpy).toHaveBeenLastCalledWith(
      "room_ll",
      tickets,
      "during socket join",
    );

    // 3. Lease lost right before startRoomMatchOrRollback
    let c3 = 0;
    vi.spyOn(worker as any, "autoFillBotsForRoom").mockResolvedValueOnce(
      undefined,
    );
    vi.spyOn(worker as any, "joinPlayerSocketsToRoom").mockResolvedValueOnce(
      "JOINED",
    );
    await (worker as any).launchMatchedGame(tickets, () => {
      c3 += 1;
      return c3 <= 2;
    });
    expect(compensateSpy).toHaveBeenLastCalledWith(
      "room_ll",
      tickets,
      "before starting matched room",
    );
  });

  it("skips notifyQueueCanceled when addTicketIfLatest throws ambiguously but current joinSeq ticket is queued", async () => {
    const player: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: Date.now() - 1000,
      ticketId: "attempt-1",
      joinSeq: 7,
    };
    const notifySpy = vi.spyOn(worker, "notifyQueueCanceled");
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("Redis timeout after write"),
    );
    mockQueueStore.getTicket.mockResolvedValueOnce(player);

    await (worker as any).requeueTicketsBestEffort([player]);
    expect(notifySpy).not.toHaveBeenCalled();

    // Newer joinSeq ticket in Redis: cancel old attempt without overwriting newer ticket.
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("Redis timeout after write"),
    );
    mockQueueStore.getTicket.mockResolvedValueOnce({
      ...player,
      ticketId: "attempt-2",
      joinSeq: 8,
    });

    await (worker as any).requeueTicketsBestEffort([player]);
    expect(notifySpy).toHaveBeenCalledWith([
      { socketId: "s1", queueAttemptId: "attempt-1", userId: "u1" },
    ]);
  });

  it("keeps player queued without ERROR when failPlayerAndRequeue sees current joinSeq after ambiguous error", async () => {
    const player: MatchmakingTicket = {
      userId: "u2",
      username: "Bob",
      elo: 1250,
      socketId: "s2",
      joinedAt: Date.now() - 1000,
      ticketId: "attempt-b1",
      joinSeq: 12,
    };
    const notifySpy = vi.spyOn(worker, "notifyQueueCanceled");
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("Redis timeout after write"),
    );
    mockQueueStore.getTicket.mockResolvedValueOnce(player);

    await (worker as any).failPlayerAndRequeue("room_123", player);

    expect(notifySpy).not.toHaveBeenCalled();
    expect(socketEmitters.get("s2")?.emit).not.toHaveBeenCalledWith(
      ServerEvent.ERROR,
      expect.anything(),
    );
    expect(socketEmitters.get("s2")?.emit).toHaveBeenCalledWith(
      ServerEvent.MATCHMAKING_STATUS,
      expect.objectContaining({
        isQueued: true,
        queueAttemptId: "attempt-b1",
      }),
    );
  });

  it("does not emit notifyQueueCanceled when addTicketIfLatest fails and getTicket read also fails (UNKNOWN state)", async () => {
    const player: MatchmakingTicket = {
      userId: "u3",
      username: "Carol",
      elo: 1300,
      socketId: "s3",
      joinedAt: Date.now() - 1000,
      ticketId: "attempt-c1",
      joinSeq: 15,
    };
    const notifySpy = vi.spyOn(worker, "notifyQueueCanceled");

    // Path 1: requeueTicketsBestEffort
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("Redis timeout after write"),
    );
    mockQueueStore.getTicket.mockRejectedValueOnce(
      new Error("Redis read timeout"),
    );
    await (worker as any).requeueTicketsBestEffort([player]);
    expect(notifySpy).not.toHaveBeenCalled();

    // Path 2: failPlayerAndRequeue
    mockQueueStore.addTicketIfLatest.mockRejectedValueOnce(
      new Error("Redis timeout after write"),
    );
    mockQueueStore.getTicket.mockRejectedValueOnce(
      new Error("Redis read timeout"),
    );
    await (worker as any).failPlayerAndRequeue("room_123", player);
    expect(notifySpy).not.toHaveBeenCalled();
  });
});
