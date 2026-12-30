import { describe, it, expect, vi, beforeEach } from "vitest";
import { ErrorCode, RoomError } from "@arena/shared";
import {
  MatchmakingQueueStore,
  MATCHMAKING_QUEUE_ZSET,
  MATCHMAKING_RESET_LOCK_KEY,
  MATCHMAKING_RESET_PAUSED_MESSAGE,
  isMatchmakingResetError,
  MATCHMAKING_RESET_LOCK_TTL_SEC,
  MATCHMAKING_TICKET_PREFIX,
  matchmakingTicketSeqKey,
  MATCHMAKING_WORKER_BATCHES_ZSET,
  MATCHMAKING_WORKER_BATCH_TTL_MS,
  type MatchmakingTicket,
} from "./matchmaking-queue.store";
import type { RedisService } from "../redis/redis.service";

describe("MatchmakingQueueStore", () => {
  let store: MatchmakingQueueStore;
  let mockPipeline: any;
  let mockClient: any;
  let mockRedis: any;

  beforeEach(() => {
    mockPipeline = {
      set: vi.fn().mockReturnThis(),
      zadd: vi.fn().mockReturnThis(),
      del: vi.fn().mockReturnThis(),
      zrem: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([
        [null, "OK"],
        [null, 1],
      ]),
    };

    mockClient = {
      pipeline: vi.fn().mockReturnValue(mockPipeline),
      zcard: vi.fn().mockResolvedValue(5),
      zrange: vi.fn().mockResolvedValue(["u1", "u2"]),
      mget: vi.fn().mockResolvedValue([
        JSON.stringify({
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: 1000,
        }),
        JSON.stringify({
          userId: "u2",
          username: "Bob",
          elo: 1300,
          socketId: "s2",
          joinedAt: 2000,
        }),
      ]),
      zrem: vi.fn().mockResolvedValue(1),
      eval: vi.fn().mockResolvedValue([
        JSON.stringify({
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: 1000,
        }),
      ]),
    };

    mockRedis = {
      getClient: vi.fn().mockReturnValue(mockClient),
      getJSON: vi.fn().mockResolvedValue({
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: 1000,
      }),
      exists: vi.fn().mockResolvedValue(false),
      acquireLease: vi.fn().mockResolvedValue(true),
      renewLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(true),
    };

    store = new MatchmakingQueueStore(mockRedis as unknown as RedisService);
  });

  it("adds a ticket to Redis atomically via Lua", async () => {
    mockClient.eval.mockResolvedValueOnce(1);
    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
      ticketId: "t1",
    };

    await store.addTicket(ticket);
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('EXISTS', KEYS[1])"),
      3,
      MATCHMAKING_RESET_LOCK_KEY,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      MATCHMAKING_QUEUE_ZSET,
      JSON.stringify(ticket),
      "300",
      "1200",
      "u1",
    );
    expect(mockRedis.exists).not.toHaveBeenCalled();
    expect(mockClient.pipeline).not.toHaveBeenCalled();
  });

  it("propagates Redis Lua errors from addTicket without separate rollback calls", async () => {
    mockClient.eval.mockRejectedValueOnce(new Error("WRONGTYPE"));

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    await expect(store.addTicket(ticket)).rejects.toThrow("WRONGTYPE");
    expect(mockClient.pipeline).not.toHaveBeenCalled();
  });

  it("removes a ticket from Redis", async () => {
    const result = await store.removeTicket("u1");
    expect(mockPipeline.del).toHaveBeenCalledWith(
      `${MATCHMAKING_TICKET_PREFIX}u1`,
    );
    expect(mockPipeline.zrem).toHaveBeenCalledWith(
      MATCHMAKING_QUEUE_ZSET,
      "u1",
    );
    expect(result).toBe(true);
  });

  it("gets single ticket", async () => {
    const ticket = await store.getTicket("u1");
    expect(ticket?.userId).toBe("u1");
    expect(mockRedis.getJSON).toHaveBeenCalledWith(
      `${MATCHMAKING_TICKET_PREFIX}u1`,
    );
  });

  it("gets queue count", async () => {
    const count = await store.getQueueCount();
    expect(count).toBe(5);
    expect(mockClient.zcard).toHaveBeenCalledWith(MATCHMAKING_QUEUE_ZSET);
  });

  it("gets all tickets and prunes stale", async () => {
    mockClient.mget.mockResolvedValueOnce([
      JSON.stringify({ userId: "u1", username: "Alice", elo: 1200 }),
      null, // stale ticket
    ]);
    mockClient.eval.mockResolvedValueOnce(1);

    const tickets = await store.getAllTickets();
    expect(tickets).toHaveLength(1);
    expect(tickets[0].userId).toBe("u1");
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining("ZREM"),
      2,
      MATCHMAKING_QUEUE_ZSET,
      `${MATCHMAKING_TICKET_PREFIX}u2`,
      "u2",
      "missing",
      "",
    );
  });

  it("atomically pops tickets via Lua script", async () => {
    const popped = await store.atomicPopTickets(["u1"]);
    expect(popped).toHaveLength(1);
    expect(popped[0].userId).toBe("u1");
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.any(String),
      2,
      MATCHMAKING_QUEUE_ZSET,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      "u1",
    );
  });

  it("skips malformed JSON entries while retaining valid tickets", async () => {
    mockClient.eval.mockResolvedValueOnce([
      JSON.stringify({
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: 1000,
      }),
      "not-valid-json",
    ]);

    const popped = await store.atomicPopTickets(["u1", "u2"]);
    expect(popped).toHaveLength(1);
    expect(popped[0].userId).toBe("u1");
  });

  it("returns empty array when popping empty userIds", async () => {
    const popped = await store.atomicPopTickets([]);
    expect(popped).toEqual([]);
    expect(mockClient.eval).not.toHaveBeenCalled();
  });

  it("returns empty array when Lua script finds missing tickets", async () => {
    mockClient.eval.mockResolvedValueOnce([]);
    const popped = await store.atomicPopTickets(["u1", "u2"]);
    expect(popped).toEqual([]);
  });

  it("forwards expected ticket snapshots to Lua script when provided", async () => {
    const expected: MatchmakingTicket[] = [
      {
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        category: "SCIENCE",
        joinedAt: 1000,
        ticketId: "t1",
      },
    ];
    mockClient.eval.mockResolvedValueOnce([JSON.stringify(expected[0])]);

    const popped = await store.atomicPopTickets(["u1"], expected);
    expect(popped).toEqual(expected);
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining("ticketsMatch"),
      2,
      MATCHMAKING_QUEUE_ZSET,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      "u1",
      JSON.stringify(expected[0]),
    );
  });

  it("returns empty array without invoking Lua when expectedTickets length mismatches userIds", async () => {
    const popped = await store.atomicPopTickets(
      ["u1", "u2"],
      [
        {
          userId: "u1",
          username: "Alice",
          elo: 1200,
          socketId: "s1",
          joinedAt: 1000,
          ticketId: "t1",
        },
      ],
    );
    expect(popped).toEqual([]);
    expect(mockClient.eval).not.toHaveBeenCalled();
  });

  it("scopes ticket keys by userId so two users sharing the same queueAttemptId do not collide on leave", async () => {
    const kv = new Map<string, string>();
    const zset = new Set<string>();
    const makePipeline = () => {
      const ops: Array<() => unknown> = [];
      const pipe: any = {
        set: (key: string, val: string) => {
          ops.push(() => {
            kv.set(key, val);
            return [null, "OK"];
          });
          return pipe;
        },
        zadd: (_key: string, _score: number, member: string) => {
          ops.push(() => {
            zset.add(member);
            return [null, 1];
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            const existed = kv.delete(key);
            return [null, existed ? 1 : 0];
          });
          return pipe;
        },
        zrem: (_key: string, member: string) => {
          ops.push(() => {
            const existed = zset.delete(member);
            return [null, existed ? 1 : 0];
          });
          return pipe;
        },
        exec: async () => ops.map((op) => op()),
      };
      return pipe;
    };
    mockClient.pipeline.mockImplementation(makePipeline);
    mockClient.eval.mockImplementation(
      async (_script: string, numKeys: number, ...args: string[]) => {
        if (numKeys === 3) {
          const [, ticketKey, , payload, , , userId] = args;
          kv.set(ticketKey, payload);
          zset.add(userId);
          return 1;
        }
        const [ticketKey, , userId, socketId] = args;
        const raw = kv.get(ticketKey);
        if (!raw) return 0;
        const parsed = JSON.parse(raw) as MatchmakingTicket;
        if (parsed.socketId !== socketId) return 0;
        kv.delete(ticketKey);
        return zset.delete(userId) ? 1 : 0;
      },
    );
    mockRedis.getJSON.mockImplementation(async (key: string) => {
      const raw = kv.get(key);
      return raw ? (JSON.parse(raw) as MatchmakingTicket) : null;
    });

    await store.addTicket({
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "sock-1",
      joinedAt: 1000,
      ticketId: "shared-attempt-id",
    });
    await store.addTicket({
      userId: "u2",
      username: "Bob",
      elo: 1300,
      socketId: "sock-2",
      joinedAt: 1001,
      ticketId: "shared-attempt-id",
    });

    await expect(store.removeTicket("u1", "sock-1")).resolves.toBe(true);
    await expect(store.getTicket("u1")).resolves.toBeNull();
    await expect(store.getTicket("u2")).resolves.toMatchObject({
      userId: "u2",
      socketId: "sock-2",
      ticketId: "shared-attempt-id",
    });
  });

  it("allocates joinSeq via nextJoinSeq and rejects stale joinSeq or unknown reply in addTicketIfLatest", async () => {
    expect(matchmakingTicketSeqKey("u1")).toBe("matchmaking:ticket-seq:u1");

    mockClient.eval.mockResolvedValueOnce(4);
    await expect(store.nextJoinSeq("u1")).resolves.toBe(4);
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining("math.max(currentSeq, existingSeq) + 1"),
      2,
      matchmakingTicketSeqKey("u1"),
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      300,
    );

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
      ticketId: "attempt-a",
      joinSeq: 1,
    };

    mockClient.eval.mockResolvedValueOnce(0);
    await expect(store.addTicketIfLatest(ticket)).resolves.toBe(false);
    expect(mockClient.eval).toHaveBeenLastCalledWith(
      expect.stringContaining("KEYS[4]"),
      4,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      MATCHMAKING_QUEUE_ZSET,
      matchmakingTicketSeqKey("u1"),
      MATCHMAKING_RESET_LOCK_KEY,
      JSON.stringify(ticket),
      ticket.elo,
      "1",
      300,
      "u1",
    );

    mockClient.eval.mockResolvedValueOnce(-1);
    await expect(store.addTicketIfLatest(ticket)).rejects.toMatchObject({
      code: ErrorCode.INTERNAL_ERROR,
      message: MATCHMAKING_RESET_PAUSED_MESSAGE,
    });

    mockClient.eval.mockResolvedValueOnce(1);
    await expect(store.addTicketIfLatest(ticket)).resolves.toBe(true);

    mockClient.eval.mockResolvedValueOnce("UNEXPECTED");
    await expect(store.addTicketIfLatest(ticket)).rejects.toThrow(
      "Unexpected addTicketIfLatest Lua reply",
    );

    // Reject coerced non-numeric replies (null, boolean, numeric strings, floats).
    for (const badReply of [null, true, false, "1", "", 1.5]) {
      mockClient.eval.mockResolvedValueOnce(badReply);
      await expect(store.addTicketIfLatest(ticket)).rejects.toThrow(
        "Unexpected addTicketIfLatest Lua reply",
      );
    }
    for (const badSeq of [null, true, "4", 0, -1, 1.5]) {
      mockClient.eval.mockResolvedValueOnce(badSeq);
      await expect(store.nextJoinSeq("u1")).rejects.toThrow(
        "Unexpected nextJoinSeq Lua reply",
      );
    }
  });

  it("disables autoResendUnfulfilledCommands in RedisService client factory", async () => {
    const { createRedisClient } = await import("../redis/redis.core");
    const client = createRedisClient({ REDIS_URL: "redis://127.0.0.1:6399" });
    try {
      expect(client.options.autoResendUnfulfilledCommands).toBe(false);
    } finally {
      client.disconnect();
    }
  });

  it("registers nextJoinSeq and addTicketIfLatest once via defineCommand when supported", async () => {
    const mmNextJoinSeq = vi
      .fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2);
    const mmAddTicketIfLatest = vi
      .fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    const defineCommand = vi.fn();
    mockClient.defineCommand = defineCommand;
    mockClient.mmNextJoinSeq = mmNextJoinSeq;
    mockClient.mmAddTicketIfLatest = mmAddTicketIfLatest;

    await expect(store.nextJoinSeq("u1")).resolves.toBe(1);
    await expect(store.nextJoinSeq("u1")).resolves.toBe(2);

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
      ticketId: "attempt-a",
      joinSeq: 2,
    };
    await expect(store.addTicketIfLatest(ticket)).resolves.toBe(true);
    await expect(store.addTicketIfLatest(ticket)).resolves.toBe(false);

    expect(defineCommand).toHaveBeenCalledTimes(2);
    expect(defineCommand).toHaveBeenNthCalledWith(1, "mmNextJoinSeq", {
      lua: expect.stringContaining("math.max(currentSeq, existingSeq) + 1"),
      numberOfKeys: 2,
    });
    expect(defineCommand).toHaveBeenNthCalledWith(2, "mmAddTicketIfLatest", {
      lua: expect.stringContaining("KEYS[4]"),
      numberOfKeys: 4,
    });
    expect(mmNextJoinSeq).toHaveBeenNthCalledWith(
      1,
      matchmakingTicketSeqKey("u1"),
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      "300",
    );
    expect(mmAddTicketIfLatest).toHaveBeenNthCalledWith(
      1,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      MATCHMAKING_QUEUE_ZSET,
      matchmakingTicketSeqKey("u1"),
      MATCHMAKING_RESET_LOCK_KEY,
      JSON.stringify(ticket),
      "1200",
      "2",
      "300",
      "u1",
    );
    expect(mockClient.eval).not.toHaveBeenCalled();
  });

  it("renews an active worker batch marker only while unexpired using Redis TIME", async () => {
    mockClient.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    await expect(store.renewWorkerBatch("batch-1", 60_000)).resolves.toBe(true);
    expect(mockClient.eval).toHaveBeenLastCalledWith(
      expect.stringContaining("redis.call('TIME')"),
      1,
      "matchmaking:worker:batches",
      "60000",
      "batch-1",
    );
    await expect(store.renewWorkerBatch("batch-1", 60_000)).resolves.toBe(
      false,
    );
  });

  it("throws on unknown Lua replies from addTicket and worker batch operations", async () => {
    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    for (const badReply of [2, -1, null, "1", true]) {
      mockClient.eval.mockResolvedValueOnce(badReply);
      await expect(store.addTicket(ticket)).rejects.toThrow(
        `Unexpected addTicket Lua reply: ${String(badReply)}`,
      );

      mockClient.eval.mockResolvedValueOnce(badReply);
      await expect(store.tryEnterWorkerBatch("batch-1")).rejects.toThrow(
        `Unexpected tryEnterWorkerBatch Lua reply: ${String(badReply)}`,
      );

      mockClient.eval.mockResolvedValueOnce(badReply);
      await expect(store.renewWorkerBatch("batch-1")).rejects.toThrow(
        `Unexpected renewWorkerBatch Lua reply: ${String(badReply)}`,
      );

      mockClient.eval.mockResolvedValueOnce(badReply);
      await expect(store.hasActiveWorkerBatches()).rejects.toThrow(
        `Unexpected hasActiveWorkerBatches Lua reply: ${String(badReply)}`,
      );
    }
  });

  it("registers addTicket and worker batch scripts via defineCommand when supported", async () => {
    const mmAddTicket = vi.fn().mockResolvedValueOnce(1);
    const mmTryEnterWorkerBatch = vi.fn().mockResolvedValueOnce(1);
    const mmRenewWorkerBatch = vi.fn().mockResolvedValueOnce(1);
    const mmHasActiveWorkerBatches = vi.fn().mockResolvedValueOnce(0);
    const defineCommand = vi.fn();
    mockClient.defineCommand = defineCommand;
    mockClient.mmAddTicket = mmAddTicket;
    mockClient.mmTryEnterWorkerBatch = mmTryEnterWorkerBatch;
    mockClient.mmRenewWorkerBatch = mmRenewWorkerBatch;
    mockClient.mmHasActiveWorkerBatches = mmHasActiveWorkerBatches;

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    await store.addTicket(ticket);
    await expect(store.tryEnterWorkerBatch("b1", 30_000)).resolves.toBe(true);
    await expect(store.renewWorkerBatch("b1", 30_000)).resolves.toBe(true);
    await expect(store.hasActiveWorkerBatches()).resolves.toBe(false);

    expect(defineCommand).toHaveBeenCalledWith("mmAddTicket", {
      lua: expect.stringContaining("redis.call('EXISTS', KEYS[1])"),
      numberOfKeys: 3,
    });
    expect(defineCommand).toHaveBeenCalledWith("mmTryEnterWorkerBatch", {
      lua: expect.stringContaining("redis.call('TIME')"),
      numberOfKeys: 2,
    });
    expect(defineCommand).toHaveBeenCalledWith("mmRenewWorkerBatch", {
      lua: expect.stringContaining("redis.call('TIME')"),
      numberOfKeys: 1,
    });
    expect(defineCommand).toHaveBeenCalledWith("mmHasActiveWorkerBatches", {
      lua: expect.stringContaining("redis.call('TIME')"),
      numberOfKeys: 1,
    });
    expect(mockClient.eval).not.toHaveBeenCalled();
  });

  it("rejects addTicket atomically without writing when system reset is in progress", async () => {
    mockClient.eval.mockResolvedValueOnce(0);

    await expect(
      store.addTicket({
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: 1000,
        ticketId: "t-join-a",
      }),
    ).rejects.toThrow("System reset in progress");

    expect(mockRedis.exists).not.toHaveBeenCalled();
    expect(mockClient.pipeline).not.toHaveBeenCalled();
  });

  it("delegates reset lock acquisition, renewal, release, and worker batch tracking to Redis", async () => {
    expect(await store.acquireResetLock("tok-1")).toBe(true);
    expect(mockRedis.acquireLease).toHaveBeenCalledWith(
      MATCHMAKING_RESET_LOCK_KEY,
      "tok-1",
      MATCHMAKING_RESET_LOCK_TTL_SEC,
    );

    expect(await store.renewResetLock("tok-1")).toBe(true);
    expect(mockRedis.renewLease).toHaveBeenCalledWith(
      MATCHMAKING_RESET_LOCK_KEY,
      "tok-1",
      MATCHMAKING_RESET_LOCK_TTL_SEC,
    );

    expect(await store.releaseResetLock("tok-1")).toBe(true);
    expect(mockRedis.releaseLease).toHaveBeenCalledWith(
      MATCHMAKING_RESET_LOCK_KEY,
      "tok-1",
    );

    mockClient.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await store.tryEnterWorkerBatch("batch-1", 30_000)).toBe(true);
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('TIME')"),
      2,
      MATCHMAKING_RESET_LOCK_KEY,
      MATCHMAKING_WORKER_BATCHES_ZSET,
      "30000",
      "batch-1",
    );
    expect(await store.hasActiveWorkerBatches()).toBe(false);
    await store.leaveWorkerBatch("batch-1");
    expect(mockClient.zrem).toHaveBeenCalledWith(
      MATCHMAKING_WORKER_BATCHES_ZSET,
      "batch-1",
    );
    expect(MATCHMAKING_WORKER_BATCH_TTL_MS).toBeGreaterThan(0);
  });

  it("checks reset-in-progress via the reset lock key", async () => {
    mockRedis.exists.mockResolvedValueOnce(true);
    await expect(store.isResetInProgress()).resolves.toBe(true);
    expect(mockRedis.exists).toHaveBeenCalledWith(MATCHMAKING_RESET_LOCK_KEY);
  });

  it("recognizes only the exact reset-paused RoomError as a matchmaking reset error", () => {
    const resetError = new RoomError(
      ErrorCode.INTERNAL_ERROR,
      MATCHMAKING_RESET_PAUSED_MESSAGE,
    );
    expect(isMatchmakingResetError(resetError)).toBe(true);
    expect(
      isMatchmakingResetError(
        new RoomError(ErrorCode.INTERNAL_ERROR, "different message"),
      ),
    ).toBe(false);
    expect(
      isMatchmakingResetError(
        new RoomError(
          ErrorCode.ROOM_NOT_FOUND,
          MATCHMAKING_RESET_PAUSED_MESSAGE,
        ),
      ),
    ).toBe(false);
    expect(
      isMatchmakingResetError(new Error(MATCHMAKING_RESET_PAUSED_MESSAGE)),
    ).toBe(false);
    expect(isMatchmakingResetError(null)).toBe(false);
  });

  it("snapshots queue IDs once, deduplicates userIds, batches MGET, and prunes stale entries", async () => {
    const ticket = (id: string, elo: number) =>
      JSON.stringify({
        userId: id,
        username: id,
        elo,
        socketId: `s-${id}`,
        joinedAt: 1000,
      });

    mockClient.zrange.mockResolvedValueOnce([
      "u1",
      "u2",
      "u3",
      "u3",
      "u4",
      "u5",
    ]);
    mockClient.mget
      .mockResolvedValueOnce([ticket("u1", 1000), null])
      .mockResolvedValueOnce([ticket("u3", 1100), "bad-json"])
      .mockResolvedValueOnce([ticket("u5", 1200)]);
    mockClient.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

    const tickets = await store.getAllTickets(2);

    expect(tickets.map((t) => t.userId)).toEqual(["u1", "u3", "u5"]);
    expect(mockClient.zrange).toHaveBeenCalledTimes(1);
    expect(mockClient.zrange).toHaveBeenCalledWith(
      MATCHMAKING_QUEUE_ZSET,
      0,
      -1,
    );
    expect(mockClient.mget).toHaveBeenNthCalledWith(
      1,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      `${MATCHMAKING_TICKET_PREFIX}u2`,
    );
    expect(mockClient.mget).toHaveBeenNthCalledWith(
      2,
      `${MATCHMAKING_TICKET_PREFIX}u3`,
      `${MATCHMAKING_TICKET_PREFIX}u4`,
    );
    expect(mockClient.mget).toHaveBeenNthCalledWith(
      3,
      `${MATCHMAKING_TICKET_PREFIX}u5`,
    );
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining("ZREM"),
      2,
      MATCHMAKING_QUEUE_ZSET,
      `${MATCHMAKING_TICKET_PREFIX}u2`,
      "u2",
      "missing",
      "",
    );
    expect(mockClient.eval).toHaveBeenCalledWith(
      expect.stringContaining("ZREM"),
      2,
      MATCHMAKING_QUEUE_ZSET,
      `${MATCHMAKING_TICKET_PREFIX}u4`,
      "u4",
      "raw",
      "bad-json",
    );
  });

  it("registers and invokes defineCommand EVALSHA scripts when supported by client", async () => {
    const definedCommands: Record<string, ReturnType<typeof vi.fn>> = {};
    const evalShaClient: any = {
      defineCommand: vi.fn((name: string) => {
        definedCommands[name] = vi.fn().mockImplementation(async () => {
          if (name === "mmRemoveTicketIfSocket") return 1;
          return [
            JSON.stringify({
              userId: "u1",
              username: "Alice",
              elo: 1200,
              socketId: "s1",
              joinedAt: 1000,
            }),
          ];
        });
        evalShaClient[name] = definedCommands[name];
      }),
      eval: vi.fn(),
    };
    mockRedis.getClient.mockReturnValue(evalShaClient);

    const removed = await store.removeTicket("u1", "s1");
    expect(removed).toBe(true);
    expect(evalShaClient.defineCommand).toHaveBeenCalledWith(
      "mmRemoveTicketIfSocket",
      expect.objectContaining({ numberOfKeys: 2 }),
    );
    expect(definedCommands.mmRemoveTicketIfSocket).toHaveBeenCalledWith(
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      MATCHMAKING_QUEUE_ZSET,
      "u1",
      "s1",
    );

    const popped = await store.atomicPopTickets(["u1"]);
    expect(popped).toHaveLength(1);
    expect(evalShaClient.defineCommand).toHaveBeenCalledWith(
      "mmAtomicPopTickets",
      expect.objectContaining({ lua: expect.any(String) }),
    );
    expect(definedCommands.mmAtomicPopTickets).toHaveBeenCalledWith(
      2,
      MATCHMAKING_QUEUE_ZSET,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      "u1",
    );
    expect(evalShaClient.eval).not.toHaveBeenCalled();
  });

  it("falls back to client.eval when defineCommand does not attach the method", async () => {
    const brokenClient: any = {
      defineCommand: vi.fn(),
      eval: vi.fn().mockResolvedValueOnce(1),
    };
    mockRedis.getClient.mockReturnValue(brokenClient);

    const removed = await store.removeTicket("u1", "s1");
    expect(removed).toBe(true);
    expect(brokenClient.defineCommand).toHaveBeenCalledTimes(1);
    expect(brokenClient.eval).toHaveBeenCalledTimes(1);
  });

  it("returns false when removeTicket Lua script throws", async () => {
    mockClient.eval.mockRejectedValueOnce(new Error("lua boom"));
    await expect(store.removeTicket("u1", "s1")).resolves.toBe(false);
  });

  it("returns empty array when getAllTickets finds an empty queue", async () => {
    mockClient.zrange.mockResolvedValueOnce([]);
    await expect(store.getAllTickets()).resolves.toEqual([]);
    expect(mockClient.mget).not.toHaveBeenCalled();
  });

  it("uses defineCommand for pruneStaleTickets when available", async () => {
    const definedCommands: Record<string, ReturnType<typeof vi.fn>> = {};
    const evalShaClient: any = {
      zrange: vi.fn().mockResolvedValueOnce(["u-stale"]),
      mget: vi.fn().mockResolvedValueOnce([null]),
      defineCommand: vi.fn((name: string) => {
        definedCommands[name] = vi.fn().mockResolvedValueOnce(1);
        evalShaClient[name] = definedCommands[name];
      }),
      eval: vi.fn(),
    };
    mockRedis.getClient.mockReturnValue(evalShaClient);

    const tickets = await store.getAllTickets();
    expect(tickets).toEqual([]);
    expect(evalShaClient.defineCommand).toHaveBeenCalledWith(
      "mmPruneStaleTicket",
      expect.objectContaining({ lua: expect.any(String) }),
    );
    expect(definedCommands.mmPruneStaleTicket).toHaveBeenCalledWith(
      2,
      MATCHMAKING_QUEUE_ZSET,
      `${MATCHMAKING_TICKET_PREFIX}u-stale`,
      "u-stale",
      "missing",
      "",
    );
    expect(evalShaClient.eval).not.toHaveBeenCalled();
  });

  it("handles non-array, malformed JSON, and thrown errors in atomicPopTickets", async () => {
    mockClient.eval.mockResolvedValueOnce(null);
    await expect(store.atomicPopTickets(["u1"])).resolves.toEqual([]);

    const valid = JSON.stringify({
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    });
    mockClient.eval.mockResolvedValueOnce(["not-json", valid]);
    await expect(store.atomicPopTickets(["u1", "u2"])).resolves.toEqual([
      JSON.parse(valid),
    ]);

    mockClient.eval.mockRejectedValueOnce(new Error("pop boom"));
    await expect(store.atomicPopTickets(["u1"])).resolves.toEqual([]);
  });
});
