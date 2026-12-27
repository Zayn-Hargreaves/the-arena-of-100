import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  MatchmakingQueueStore,
  MATCHMAKING_QUEUE_ZSET,
  MATCHMAKING_RESET_LOCK_KEY,
  MATCHMAKING_RESET_LOCK_TTL_SEC,
  MATCHMAKING_TICKET_PREFIX,
  matchmakingTicketSeqKey,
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
      releaseLease: vi.fn().mockResolvedValue(true),
    };

    store = new MatchmakingQueueStore(mockRedis as unknown as RedisService);
  });

  it("adds a ticket to Redis", async () => {
    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    await store.addTicket(ticket);
    expect(mockPipeline.set).toHaveBeenCalledWith(
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      JSON.stringify(ticket),
      "EX",
      300,
    );
    expect(mockPipeline.zadd).toHaveBeenCalledWith(
      MATCHMAKING_QUEUE_ZSET,
      1200,
      "u1",
    );
    expect(mockPipeline.exec).toHaveBeenCalled();
  });

  it("throws and removes sorted-set member when SET command fails and ZADD succeeds", async () => {
    const cleanupPipeline = {
      del: vi.fn().mockReturnThis(),
      zrem: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([[null, 1]]),
    };
    mockClient.pipeline
      .mockReturnValueOnce(mockPipeline)
      .mockReturnValueOnce(cleanupPipeline);

    mockPipeline.exec.mockResolvedValueOnce([
      [new Error("SET failed"), null],
      [null, 1],
    ]);

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    await expect(store.addTicket(ticket)).rejects.toThrow("SET failed");
    expect(cleanupPipeline.zrem).toHaveBeenCalledWith(
      MATCHMAKING_QUEUE_ZSET,
      "u1",
    );
    expect(cleanupPipeline.del).not.toHaveBeenCalled();
    expect(cleanupPipeline.exec).toHaveBeenCalled();
  });

  it("throws and deletes ticket key when SET command succeeds and ZADD fails", async () => {
    const cleanupPipeline = {
      del: vi.fn().mockReturnThis(),
      zrem: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([[null, 1]]),
    };
    mockClient.pipeline
      .mockReturnValueOnce(mockPipeline)
      .mockReturnValueOnce(cleanupPipeline);

    mockPipeline.exec.mockResolvedValueOnce([
      [null, "OK"],
      [new Error("ZADD failed"), null],
    ]);

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    await expect(store.addTicket(ticket)).rejects.toThrow("ZADD failed");
    expect(cleanupPipeline.del).toHaveBeenCalledWith(
      `${MATCHMAKING_TICKET_PREFIX}u1`,
    );
    expect(cleanupPipeline.zrem).not.toHaveBeenCalled();
    expect(cleanupPipeline.exec).toHaveBeenCalled();
  });

  it("throws without compensating cleanup when both SET and ZADD fail", async () => {
    const cleanupPipeline = {
      del: vi.fn().mockReturnThis(),
      zrem: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    };
    mockClient.pipeline
      .mockReturnValueOnce(mockPipeline)
      .mockReturnValueOnce(cleanupPipeline);

    mockPipeline.exec.mockResolvedValueOnce([
      [new Error("SET failed"), null],
      [new Error("ZADD failed"), null],
    ]);

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    await expect(store.addTicket(ticket)).rejects.toThrow("SET failed");
    expect(cleanupPipeline.del).not.toHaveBeenCalled();
    expect(cleanupPipeline.zrem).not.toHaveBeenCalled();
  });

  it("handles cleanup execution errors gracefully and rethrows original error", async () => {
    const cleanupPipeline = {
      del: vi.fn().mockReturnThis(),
      zrem: vi.fn().mockReturnThis(),
      exec: vi.fn().mockRejectedValue(new Error("Cleanup pipeline failed")),
    };
    mockClient.pipeline
      .mockReturnValueOnce(mockPipeline)
      .mockReturnValueOnce(cleanupPipeline);

    mockPipeline.exec.mockResolvedValueOnce([
      [null, "OK"],
      [new Error("ZADD failed"), null],
    ]);

    const ticket: MatchmakingTicket = {
      userId: "u1",
      username: "Alice",
      elo: 1200,
      socketId: "s1",
      joinedAt: 1000,
    };

    await expect(store.addTicket(ticket)).rejects.toThrow("ZADD failed");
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

    const tickets = await store.getAllTickets();
    expect(tickets).toHaveLength(1);
    expect(tickets[0].userId).toBe("u1");
    expect(mockClient.zrem).toHaveBeenCalledWith(MATCHMAKING_QUEUE_ZSET, "u2");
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
      async (
        _script: string,
        _numKeys: number,
        ticketKey: string,
        _zsetKey: string,
        userId: string,
        socketId: string,
      ) => {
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
      expect.stringContaining("KEYS[3]"),
      3,
      `${MATCHMAKING_TICKET_PREFIX}u1`,
      MATCHMAKING_QUEUE_ZSET,
      matchmakingTicketSeqKey("u1"),
      JSON.stringify(ticket),
      ticket.elo,
      "1",
      300,
      "u1",
    );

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
      lua: expect.stringContaining("KEYS[3]"),
      numberOfKeys: 3,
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
      JSON.stringify(ticket),
      "1200",
      "2",
      "300",
      "u1",
    );
    expect(mockClient.eval).not.toHaveBeenCalled();
  });

  it("rejects addTicket without writing when system reset is in progress", async () => {
    mockRedis.exists.mockResolvedValueOnce(true);

    await expect(
      store.addTicket({
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: 1000,
      }),
    ).rejects.toThrow("System reset in progress");

    expect(mockClient.pipeline).not.toHaveBeenCalled();
  });

  it("rolls back ticket and zset entry when system reset starts during addTicket", async () => {
    const rollbackPipeline = {
      del: vi.fn().mockReturnThis(),
      zrem: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([
        [null, 1],
        [null, 1],
      ]),
    };
    mockRedis.exists.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockClient.pipeline
      .mockReturnValueOnce(mockPipeline)
      .mockReturnValueOnce(rollbackPipeline);

    await expect(
      store.addTicket({
        userId: "u1",
        username: "Alice",
        elo: 1200,
        socketId: "s1",
        joinedAt: 1000,
      }),
    ).rejects.toThrow("System reset in progress");

    expect(rollbackPipeline.del).toHaveBeenCalledWith(
      `${MATCHMAKING_TICKET_PREFIX}u1`,
    );
    expect(rollbackPipeline.zrem).toHaveBeenCalledWith(
      MATCHMAKING_QUEUE_ZSET,
      "u1",
    );
  });

  it("delegates reset lock acquisition and release to Redis lease helpers", async () => {
    expect(await store.acquireResetLock("tok-1")).toBe(true);
    expect(mockRedis.acquireLease).toHaveBeenCalledWith(
      MATCHMAKING_RESET_LOCK_KEY,
      "tok-1",
      MATCHMAKING_RESET_LOCK_TTL_SEC,
    );

    expect(await store.releaseResetLock("tok-1")).toBe(true);
    expect(mockRedis.releaseLease).toHaveBeenCalledWith(
      MATCHMAKING_RESET_LOCK_KEY,
      "tok-1",
    );
  });
});
