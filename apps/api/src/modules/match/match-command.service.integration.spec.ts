// ============================================================
// Integration: MatchCommandService — Real Redis handoff takeover
//
// Verifies that when an old owner returns RETRY for `player_reconnect`
// and stops, a new owner taking over before the 30s idle window expires:
// 1. Claims the young pending `player_reconnect` immediately (minIdleMs=0).
// 2. Does NOT read or ACK a newer `submit_answer` while `player_reconnect`
//    remains pending (RETRY).
// 3. Drains `player_reconnect` first and only then applies/ACKs
//    `submit_answer` once reconnect succeeds.
//
// Runs under `vitest run --config test/vitest-e2e.config.ts` in CI where
// REDIS_URL targets DB index 1. Skips cleanly locally when Redis is absent.
// ============================================================

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConfigService } from "@nestjs/config";
import type { Server } from "socket.io";
import {
  MatchCommandService,
  OWNER_GROUP,
  makeCommandEnvelope,
} from "./match-command.service";
import { appliedSetKey } from "./match-command.keys";
import { RedisService } from "../redis/redis.service";
import type { MatchService } from "./match.service";
import type { MatchOwnershipService } from "./match-ownership.service";
import type { ClusterService } from "../cluster/cluster.service";

function makeService(
  redis: RedisService,
  nodeId: string,
  fence: number,
): MatchCommandService {
  const ownership = {
    currentFence: () => ({ fence, leaseValue: `${nodeId}:${fence}` }),
  } as unknown as MatchOwnershipService;
  const cluster = { nodeId } as unknown as ClusterService;
  return new MatchCommandService(
    redis,
    {} as unknown as MatchService,
    ownership,
    cluster,
  );
}

describe("MatchCommandService handoff takeover (Redis Integration)", () => {
  let redis: RedisService | null = null;
  let envReady = false;
  const createdMatchIds: string[] = [];
  const activeServices: MatchCommandService[] = [];
  const server = {} as Server;

  beforeAll(async () => {
    const redisUrl = process.env.REDIS_URL;
    const isCI = Boolean(process.env.CI);
    if (!redisUrl) {
      if (isCI) {
        throw new Error(
          "MatchCommandService Redis integration test requires REDIS_URL in CI.",
        );
      }
      console.warn(
        "[match-command.service.integration.spec] Skipping — REDIS_URL is not set",
      );
      return;
    }

    // Use an empty keyPrefix because ioredis does not auto-prefix XGROUP's
    // stream key argument; each test isolates keys via a UUID matchId.
    const config = new ConfigService({
      REDIS_URL: redisUrl,
      REDIS_KEY_PREFIX: "",
    });
    const candidate = new RedisService(config);
    try {
      await candidate.getClient().ping();
      redis = candidate;
      envReady = true;
    } catch (err) {
      await candidate.onModuleDestroy();
      if (isCI) {
        throw err;
      }
      console.warn(
        `[match-command.service.integration.spec] Skipping — Redis unreachable (${
          err instanceof Error ? err.message : String(err)
        })`,
      );
    }
  });

  afterEach(async () => {
    while (activeServices.length > 0) {
      activeServices.pop()?.onModuleDestroy();
    }
    if (!redis) return;
    const client = redis.getClient();
    while (createdMatchIds.length > 0) {
      const matchId = createdMatchIds.pop()!;
      await client.del(`match:cmd:${matchId}`, appliedSetKey(matchId));
    }
  });

  afterAll(async () => {
    if (redis) {
      await redis.onModuleDestroy();
      redis = null;
    }
  });

  it("does not ACK a newer submit_answer while a young pending player_reconnect keeps returning RETRY across owner handoff", async () => {
    if (!envReady || !redis) return;

    const matchId = `int-handoff-${randomUUID()}`;
    createdMatchIds.push(matchId);
    const stream = `match:cmd:${matchId}`;
    const client = redis.getClient();

    const oldOwner = makeService(redis, "node-old", 1);
    const newOwner = makeService(redis, "node-new", 2);
    activeServices.push(oldOwner, newOwner);

    const reconnectEnv = makeCommandEnvelope({
      matchId,
      emittedByNodeId: "node-edge",
      body: { type: "player_reconnect", userId: "p1" },
    });
    const answerEnv = makeCommandEnvelope({
      matchId,
      emittedByNodeId: "node-edge",
      body: {
        type: "submit_answer",
        userId: "p1",
        answer: "A",
        submissionId: `sub-${randomUUID()}`,
        clientTs: Date.now(),
        commandId: `cmd-${randomUUID()}`,
      },
    });

    const appliedOrder: string[] = [];
    let allowReconnect = false;

    oldOwner.setDispatcher(async () => "RETRY");
    newOwner.setDispatcher(async (env) => {
      if (env.body.type === "player_reconnect" && !allowReconnect) {
        return "RETRY";
      }
      appliedOrder.push(env.eventId);
      return "APPLIED";
    });

    // 1. Create the group directly so no background pollTimer races with
    //    deterministic pollOnce assertions; old owner reads reconnect, returns
    //    RETRY, then stops (dropping its in-memory retryQueue).
    await redis.xgroupCreate(stream, OWNER_GROUP, { mkStream: true });
    (
      oldOwner as unknown as {
        registered: Map<string, unknown>;
      }
    ).registered.set(matchId, {
      server,
      abort: new AbortController(),
      lastClaimAt: 0,
      retryQueue: [],
    });

    await oldOwner.forward(reconnectEnv);
    await expect(oldOwner.pollOnce(matchId, server)).resolves.toBe(0);
    oldOwner.deregisterMatch(matchId);

    const pelAfterOldOwner = (await client.xpending(
      stream,
      OWNER_GROUP,
      "-",
      "+",
      10,
    )) as [string, string, number, number][];
    expect(pelAfterOldOwner).toHaveLength(1);
    expect(pelAfterOldOwner[0][1]).toBe("node-old");
    const reconnectStreamId = pelAfterOldOwner[0][0];

    // 2. Answer arrives well before the 30s CLAIM_MIN_IDLE_MS window.
    await newOwner.forward(answerEnv);

    // 3. New owner takes over with a fresh registration (empty retryQueue,
    //    lastClaimAt === 0). Reconnect still returns RETRY.
    (
      newOwner as unknown as {
        registered: Map<string, unknown>;
      }
    ).registered.set(matchId, {
      server,
      abort: new AbortController(),
      lastClaimAt: 0,
      retryQueue: [],
    });

    await expect(newOwner.pollOnce(matchId, server)).resolves.toBe(0);
    await expect(newOwner.pollOnce(matchId, server)).resolves.toBe(0);

    // Reconnect was claimed by node-new and remains pending; answer was NOT
    // applied or ACKed while reconnect is still pending.
    expect(appliedOrder).toEqual([]);
    const pelWhileBlocked = (await client.xpending(
      stream,
      OWNER_GROUP,
      "-",
      "+",
      10,
    )) as [string, string, number, number][];
    expect(pelWhileBlocked).toHaveLength(1);
    expect(pelWhileBlocked[0][0]).toBe(reconnectStreamId);
    expect(pelWhileBlocked[0][1]).toBe("node-new");

    // 4. Once reconnect succeeds, it is applied and ACKed BEFORE submit_answer.
    allowReconnect = true;
    await expect(newOwner.pollOnce(matchId, server)).resolves.toBe(2);
    expect(appliedOrder).toEqual([reconnectEnv.eventId, answerEnv.eventId]);

    const pelAfterDrain = (await client.xpending(
      stream,
      OWNER_GROUP,
      "-",
      "+",
      10,
    )) as [string, string, number, number][];
    expect(pelAfterDrain).toHaveLength(0);
  });
});
