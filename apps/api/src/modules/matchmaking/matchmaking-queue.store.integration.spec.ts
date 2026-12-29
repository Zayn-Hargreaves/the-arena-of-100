// ============================================================
// Integration: MatchmakingQueueStore — Real Redis integration
//
// Validates that addTicket() handles ticket-key SET and
// sorted-set ZADD atomically with compensating cleanup on command
// failure:
//
// 1. ZADD command failure: when ZADD fails (e.g. WRONGTYPE), the
//    compensating cleanup removes the ticket key from Redis.
// 2. SET command failure: when SET fails, the compensating cleanup
//    removes the member from the sorted set in Redis.
// 3. Successful path: writes both ticket key and sorted set entry.
//
// Runs under vitest-e2e (vitest-e2e.config.ts) or when local test
// Redis infrastructure is provisioned.
// ============================================================

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import {
  MatchmakingQueueStore,
  MATCHMAKING_QUEUE_ZSET,
  MATCHMAKING_TICKET_PREFIX,
  matchmakingTicketSeqKey,
  type MatchmakingTicket,
} from "./matchmaking-queue.store";
import { RedisService } from "../redis/redis.service";
import { cleanupE2ETestEnv, prepareE2ETestEnv } from "../../../test/setup-e2e";

const currentFileUrl = pathToFileURL(__filename).href;

describe("MatchmakingQueueStore (Redis Integration)", () => {
  let realRedis: RedisService;
  let store: MatchmakingQueueStore;
  let envReady = false;

  beforeAll(async () => {
    try {
      await prepareE2ETestEnv(currentFileUrl);
      envReady = true;
    } catch (err) {
      const isCI = Boolean(process.env.CI);
      if (isCI) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isMissingOrInvalidLocalTestInfra =
        /DATABASE_URL/i.test(message) ||
        /REDIS_URL/i.test(message) ||
        /E2E (template|tests require)/i.test(message) ||
        /ECONNREFUSED/i.test(message) ||
        /Can't reach database/i.test(message);
      if (isMissingOrInvalidLocalTestInfra) {
        console.warn(
          `[matchmaking-queue.store.integration-spec] Skipping — ${message}`,
        );
        return;
      }
      throw err;
    }

    const { ConfigService } = await import("@nestjs/config");
    const basePrefix = process.env.REDIS_KEY_PREFIX ?? "e2e:mmq:";
    const suiteSuffix = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}:`;
    const redisKeyPrefix = `${basePrefix.replace(/:*$/, "")}:${suiteSuffix}`;
    const config = new ConfigService({
      REDIS_URL: process.env.REDIS_URL,
      REDIS_KEY_PREFIX: redisKeyPrefix,
    });
    realRedis = new RedisService(config);
    store = new MatchmakingQueueStore(realRedis);
  });

  afterAll(async () => {
    if (realRedis) {
      await realRedis.onModuleDestroy();
    }
    if (envReady) {
      await cleanupE2ETestEnv(currentFileUrl);
    }
  });

  it("deletes ticket key when ZADD command fails, leaving neither ticket key nor sorted-set member", async () => {
    if (!envReady) return;

    const client = realRedis.getClient();
    const uniqueId = `zadd_fail_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${uniqueId}`;

    // Force ZADD to fail by populating MATCHMAKING_QUEUE_ZSET with a String instead of a Sorted Set
    await client.set(MATCHMAKING_QUEUE_ZSET, "corrupted_non_zset_string_value");

    const ticket: MatchmakingTicket = {
      userId: uniqueId,
      username: "Player_ZaddFail",
      elo: 1350,
      socketId: `socket_${uniqueId}`,
      joinedAt: Date.now(),
    };

    try {
      await expect(store.addTicket(ticket)).rejects.toThrow();

      // Assert compensating cleanup removed the ticket key
      const ticketVal = await client.get(ticketKey);
      expect(ticketVal).toBeNull();

      // Verify the queue key remains absent as a sorted-set member by checking its Redis type
      const queueType = await client.type(MATCHMAKING_QUEUE_ZSET);
      expect(queueType).toBe("string");
    } finally {
      // Clean up corrupted key and test keys
      await client.del(MATCHMAKING_QUEUE_ZSET);
      await client.del(ticketKey);
    }
  });

  it("removes sorted-set member when SET command result reports failure", async () => {
    if (!envReady) return;

    const client = realRedis.getClient();
    const uniqueId = `set_fail_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${uniqueId}`;

    const ticket: MatchmakingTicket = {
      userId: uniqueId,
      username: "Player_SetFail",
      elo: 1400,
      socketId: `socket_${uniqueId}`,
      joinedAt: Date.now(),
    };

    // Intercept pipeline to simulate SET command error while executing real ZADD on Redis
    const originalPipeline = client.pipeline.bind(client);
    let pipelineCallCount = 0;
    client.pipeline = () => {
      pipelineCallCount++;
      const pipe = originalPipeline();
      if (pipelineCallCount === 1) {
        const originalExec = pipe.exec.bind(pipe);
        pipe.exec = async () => {
          const results = await originalExec();
          // Replace SET result with error
          if (results && results[0]) {
            results[0] = [new Error("Simulated SET failure"), null];
          }
          return results;
        };
      }
      return pipe;
    };

    try {
      await expect(store.addTicket(ticket)).rejects.toThrow(
        "Simulated SET failure",
      );

      // Assert compensating cleanup removed the sorted-set member
      const zscore = await client.zscore(MATCHMAKING_QUEUE_ZSET, uniqueId);
      expect(zscore).toBeNull();
    } finally {
      client.pipeline = originalPipeline;
      await client.del(ticketKey);
      await client.zrem(MATCHMAKING_QUEUE_ZSET, uniqueId);
    }
  });

  it("persists both ticket key and sorted-set member when addTicket succeeds", async () => {
    if (!envReady) return;

    const client = realRedis.getClient();
    const uniqueId = `ok_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${uniqueId}`;

    const ticket: MatchmakingTicket = {
      userId: uniqueId,
      username: "Player_Success",
      elo: 1500,
      socketId: `socket_${uniqueId}`,
      joinedAt: Date.now(),
    };

    try {
      await store.addTicket(ticket);

      const ticketVal = await client.get(ticketKey);
      expect(ticketVal).not.toBeNull();
      const parsed = JSON.parse(ticketVal!);
      expect(parsed.userId).toBe(uniqueId);
      expect(parsed.elo).toBe(1500);

      const zscore = await client.zscore(MATCHMAKING_QUEUE_ZSET, uniqueId);
      expect(Number(zscore)).toBe(1500);
    } finally {
      await store.removeTicket(uniqueId);
    }
  });

  it("enforces monotonic joinSeq in addTicketIfLatest Lua script against real Redis", async () => {
    if (!envReady) return;

    const client = realRedis.getClient();
    const uniqueId = `seq_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${uniqueId}`;
    const seqKey = matchmakingTicketSeqKey(uniqueId);

    try {
      const t2: MatchmakingTicket = {
        userId: uniqueId,
        username: "Player_Seq",
        elo: 1400,
        socketId: "sock-2",
        joinedAt: Date.now(),
        ticketId: "t2",
        joinSeq: 2,
      };
      await expect(store.addTicketIfLatest(t2)).resolves.toBe(true);

      const t1: MatchmakingTicket = {
        ...t2,
        elo: 1800,
        socketId: "sock-1",
        ticketId: "t1",
        joinSeq: 1,
      };
      await expect(store.addTicketIfLatest(t1)).resolves.toBe(false);
      await expect(store.getTicket(uniqueId)).resolves.toMatchObject({
        ticketId: "t2",
        socketId: "sock-2",
        joinSeq: 2,
      });
      expect(
        Number(await client.zscore(MATCHMAKING_QUEUE_ZSET, uniqueId)),
      ).toBe(1400);

      const t3: MatchmakingTicket = {
        ...t2,
        elo: 1600,
        socketId: "sock-3",
        ticketId: "t3",
        joinSeq: 3,
      };
      await expect(store.addTicketIfLatest(t3)).resolves.toBe(true);
      await expect(store.getTicket(uniqueId)).resolves.toMatchObject({
        ticketId: "t3",
        socketId: "sock-3",
        joinSeq: 3,
      });
      expect(
        Number(await client.zscore(MATCHMAKING_QUEUE_ZSET, uniqueId)),
      ).toBe(1600);
      expect(await client.ttl(seqKey)).toBeGreaterThan(0);
    } finally {
      await store.removeTicket(uniqueId);
      await client.del(ticketKey, seqKey);
    }
  });

  it("rejects lower-seq writes against a higher sequence counter, allows equal-seq writes, and recovers when sequence key is missing", async () => {
    if (!envReady) return;

    const client = realRedis.getClient();
    const uniqueId = `seq_rec_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${uniqueId}`;
    const seqKey = matchmakingTicketSeqKey(uniqueId);

    try {
      const t3: MatchmakingTicket = {
        userId: uniqueId,
        username: "Player_SeqRecover",
        elo: 1500,
        socketId: "sock-3",
        joinedAt: Date.now(),
        ticketId: "t3",
        joinSeq: 3,
      };
      await expect(store.addTicketIfLatest(t3)).resolves.toBe(true);

      // Higher counter must reject a lower-seq write without regressing the counter.
      await client.set(seqKey, "10", "EX", 300);
      await expect(store.addTicketIfLatest(t3)).resolves.toBe(false);
      expect(await client.get(seqKey)).toBe("10");

      // Even after the ticket key is deleted, a lower-seq attempt must be rejected.
      await client.del(ticketKey);
      await expect(store.addTicketIfLatest(t3)).resolves.toBe(false);
      await expect(store.getTicket(uniqueId)).resolves.toBeNull();
      expect(await client.get(seqKey)).toBe("10");

      // Equal-seq write (e.g. same-attempt requeue) must still be accepted.
      const t10: MatchmakingTicket = {
        ...t3,
        socketId: "sock-10",
        ticketId: "t10",
        joinSeq: 10,
      };
      await expect(store.addTicketIfLatest(t10)).resolves.toBe(true);
      await expect(store.getTicket(uniqueId)).resolves.toMatchObject({
        ticketId: "t10",
        joinSeq: 10,
      });
      await expect(store.nextJoinSeq(uniqueId)).resolves.toBe(11);

      // Missing counter must recover from the live ticket's joinSeq = 10.
      await client.del(seqKey);
      await expect(store.nextJoinSeq(uniqueId)).resolves.toBe(11);
    } finally {
      await store.removeTicket(uniqueId);
      await client.del(ticketKey, seqKey);
    }
  });
});
