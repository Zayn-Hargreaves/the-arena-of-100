// ============================================================
// System reset ops — purges DB match/room state + Redis cache,
// best-effort audited. Extracted verbatim from AdminService.resetSystem.
// ============================================================

import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { RoomStatus } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { RedisService } from "../../redis/redis.service";
import { SYSTEM_RESET_DB_LOCK_NAME } from "../../room/room.service";
import {
  PUBLIC_ROOMS_CACHE_GEN_KEY,
  PUBLIC_ROOMS_CACHE_KEY,
  roomCodeIndexGenKey,
  roomDetailsGenKey,
} from "../../room/room-cache.store";
import { MATCHMAKING_RESET_LOCK_KEY } from "../../matchmaking/matchmaking-queue.store";
import type { GameLoopService } from "../../match/game-loop.service";
import { ROOM_STOP_RUNTIME_CHANNEL } from "../../match/game-loop.types";
import { appendAudit } from "./admin-audit.ops";

const RESET_DELETE_IF_LEASE_HELD_COMMAND = "resetDeleteIfLeaseHeld";
const RESET_DELETE_IF_LEASE_HELD_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return -1
end
local deleted = 0
for i = 2, #KEYS do
  deleted = deleted + redis.call('DEL', KEYS[i])
end
return deleted
`;

const registeredResetDeleteClients = new WeakSet<object>();

type ResetDeleteCommandClient = {
  defineCommand?: (name: string, def: { lua: string }) => void;
  del: (...keys: string[]) => Promise<number>;
  eval?: (...args: unknown[]) => Promise<unknown>;
  [key: string]: unknown;
};

async function deleteKeysIfLeaseHeld(
  client: ResetDeleteCommandClient,
  keys: string[],
  resetToken: string,
  useLeaseGuard: boolean,
): Promise<number> {
  if (keys.length === 0) return 0;
  if (!useLeaseGuard) {
    return client.del(...keys);
  }

  let reply: unknown;
  if (
    !registeredResetDeleteClients.has(client) &&
    typeof client.defineCommand === "function"
  ) {
    // Variable number of keys: omit numberOfKeys so ioredis accepts keyCount arg.
    client.defineCommand(RESET_DELETE_IF_LEASE_HELD_COMMAND, {
      lua: RESET_DELETE_IF_LEASE_HELD_LUA,
    });
    if (typeof client[RESET_DELETE_IF_LEASE_HELD_COMMAND] === "function") {
      registeredResetDeleteClients.add(client);
    }
  }

  if (
    registeredResetDeleteClients.has(client) &&
    typeof client[RESET_DELETE_IF_LEASE_HELD_COMMAND] === "function"
  ) {
    reply = await (
      client[RESET_DELETE_IF_LEASE_HELD_COMMAND] as (
        keyCount: number,
        ...args: string[]
      ) => Promise<unknown>
    )(keys.length + 1, MATCHMAKING_RESET_LOCK_KEY, ...keys, resetToken);
  } else if (typeof client.eval === "function") {
    reply = await client.eval(
      RESET_DELETE_IF_LEASE_HELD_LUA,
      keys.length + 1,
      MATCHMAKING_RESET_LOCK_KEY,
      ...keys,
      resetToken,
    );
  } else {
    throw new Error(
      "Redis client does not support atomic lease-checked DEL (missing defineCommand/eval)",
    );
  }

  if (reply === -1) {
    throw new Error("System reset lock was lost before Redis delete");
  }
  if (typeof reply !== "number" || !Number.isSafeInteger(reply) || reply < 0) {
    throw new Error(
      `Unexpected ${RESET_DELETE_IF_LEASE_HELD_COMMAND} Lua reply: ${String(reply)}`,
    );
  }
  return reply;
}

const RESET_LEASE_TTL_MS = 60_000;
const RESET_LEASE_RENEW_INTERVAL_MS = 20_000;
const RESET_TX_MAX_WAIT_MS = 5_000;
const RESET_TX_MAX_TIMEOUT_MS = 30_000;
const RESET_TX_LEASE_SAFETY_MARGIN_MS = 5_000;
const RESET_TX_MIN_BUDGET_MS = 1_000;
const WORKER_BATCH_DRAIN_POLL_MS = 50;
const WORKER_BATCH_DRAIN_TIMEOUT_MS = 15_000;

export interface CanceledQueueTarget {
  socketId: string;
  queueAttemptId?: string | null;
}

export interface MatchmakingResetCoordinator {
  beginSystemReset(token: string): Promise<boolean>;
  endSystemReset(token: string): Promise<boolean>;
  renewSystemReset?(token: string): Promise<boolean>;
  hasActiveWorkerBatches?(): Promise<boolean>;
}

export interface SystemResetDeps {
  prisma: PrismaService;
  redis: RedisService;
  logger: Logger;
  notifyMatchmakingCanceled?: (
    targets: Array<string | CanceledQueueTarget>,
  ) => void;
  matchmakingCoordinator?: MatchmakingResetCoordinator;
  gameLoopService?: Pick<
    GameLoopService,
    "stopRoomRuntime" | "emitRoomTerminated"
  >;
}

/**
 * Resets the entire match system by purging DB and Redis.
 * @param adminUserId The admin user ID captured from the JWT, used
 *   for the audit row. Required.
 */
export async function resetSystem(deps: SystemResetDeps, adminUserId: string) {
  const { prisma, redis, logger } = deps;
  if (!adminUserId || adminUserId.trim() === "") {
    throw new Error("resetSystem: adminUserId is required");
  }
  logger.warn(
    "system-wide reset triggered! Purging all room, player, match state...",
  );

  // PR 3 (Finding 4 follow-up): accumulators declared outside the
  // try so the finally block can reference them on the
  // partial-failure path. Defaults are zeros so the audit row is
  // well-formed even when the failure happens before any work
  // completed.
  let dbDeleted = {
    answers: 0,
    matchRounds: 0,
    matchPlayers: 0,
    matches: 0,
    roomPlayers: 0,
    rooms: 0,
  };
  const redisKeysDeleted = {
    room: 0,
    match: 0,
    bot: 0,
    cacheMatch: 0,
    matchmaking: 0,
    health: 0,
    total: 0,
  };
  let success = false;
  let errorMessage: string | undefined;
  const resetToken = randomUUID();
  let resetLockAcquired = false;
  let leaseLost = false;
  let leaseLossReason: string | undefined;
  let lastLeaseConfirmedAt = 0;
  let leaseRenewTimer: ReturnType<typeof setInterval> | null = null;
  let leaseRenewInFlight = false;

  const stopLeaseRenewal = () => {
    if (leaseRenewTimer) {
      clearInterval(leaseRenewTimer);
      leaseRenewTimer = null;
    }
  };

  const getRemainingLeaseMs = (): number => {
    if (!resetLockAcquired || !deps.matchmakingCoordinator) {
      return Number.POSITIVE_INFINITY;
    }
    return RESET_LEASE_TTL_MS - (Date.now() - lastLeaseConfirmedAt);
  };

  const assertResetLeaseHeld = () => {
    if (!resetLockAcquired || !deps.matchmakingCoordinator) return;
    if (leaseLost) {
      throw new Error(leaseLossReason ?? "System reset lock was lost");
    }
    if (Date.now() - lastLeaseConfirmedAt >= RESET_LEASE_TTL_MS) {
      leaseLost = true;
      leaseLossReason = "System reset lock expired before reset completed";
      stopLeaseRenewal();
      throw new Error(leaseLossReason);
    }
  };

  try {
    // Coordinate with MatchmakingService + worker before touching DB or Redis
    // so new joins cannot slip between queue and ticket deletion and the
    // worker pauses until reset finishes.
    if (deps.matchmakingCoordinator) {
      const acquireStartedAt = Date.now();
      resetLockAcquired =
        await deps.matchmakingCoordinator.beginSystemReset(resetToken);
      if (!resetLockAcquired) {
        throw new Error("Another system reset is already in progress");
      }
      lastLeaseConfirmedAt = acquireStartedAt;

      if (deps.matchmakingCoordinator.renewSystemReset) {
        const renewFn = deps.matchmakingCoordinator.renewSystemReset.bind(
          deps.matchmakingCoordinator,
        );
        leaseRenewTimer = setInterval(() => {
          if (leaseLost || leaseRenewInFlight) return;
          leaseRenewInFlight = true;
          const renewStartedAt = Date.now();
          void renewFn(resetToken)
            .then((held) => {
              if (!held) {
                leaseLost = true;
                leaseLossReason = "System reset lock was lost during execution";
                stopLeaseRenewal();
                return;
              }
              lastLeaseConfirmedAt = renewStartedAt;
            })
            .catch((renewErr) => {
              const msg =
                renewErr instanceof Error ? renewErr.message : String(renewErr);
              logger.warn(
                `Failed to renew matchmaking reset lock during resetSystem: ${msg}`,
              );
              if (Date.now() - lastLeaseConfirmedAt >= RESET_LEASE_TTL_MS) {
                leaseLost = true;
                leaseLossReason =
                  "System reset lock renewal failed before expiry";
                stopLeaseRenewal();
              }
            })
            .finally(() => {
              leaseRenewInFlight = false;
            });
        }, RESET_LEASE_RENEW_INTERVAL_MS);
        leaseRenewTimer.unref?.();
      }

      // Wait for any already-admitted worker batch (cross-node) to exit before
      // wiping DB tables or Redis keys so a late room creation cannot land
      // after reset deletes rooms.
      if (deps.matchmakingCoordinator.hasActiveWorkerBatches) {
        const hasActiveFn =
          deps.matchmakingCoordinator.hasActiveWorkerBatches.bind(
            deps.matchmakingCoordinator,
          );
        const drainDeadline = Date.now() + WORKER_BATCH_DRAIN_TIMEOUT_MS;
        while (await hasActiveFn()) {
          assertResetLeaseHeld();
          if (Date.now() >= drainDeadline) {
            throw new Error(
              "Timed out waiting for in-flight matchmaking worker batch to finish",
            );
          }
          await new Promise((resolve) =>
            setTimeout(resolve, WORKER_BATCH_DRAIN_POLL_MS),
          );
        }
      }
    }

    assertResetLeaseHeld();

    const remainingLeaseMs = getRemainingLeaseMs();
    const leaseBudgetMs = Number.isFinite(remainingLeaseMs)
      ? remainingLeaseMs - RESET_TX_LEASE_SAFETY_MARGIN_MS
      : RESET_TX_MAX_TIMEOUT_MS;
    if (leaseBudgetMs < RESET_TX_MIN_BUDGET_MS) {
      throw new Error(
        "Insufficient remaining reset lease TTL to execute DB reset transaction safely",
      );
    }
    const txTimeoutMs = Math.max(
      RESET_TX_MIN_BUDGET_MS,
      Math.min(RESET_TX_MAX_TIMEOUT_MS, Math.floor(leaseBudgetMs)),
    );
    const txMaxWaitMs = Math.min(RESET_TX_MAX_WAIT_MS, txTimeoutMs);

    // Delete DB entries in dependent order inside an interactive transaction
    // bounded strictly below the remaining reset lease TTL.
    // Checking assertResetLeaseHeld() inside the transaction callback ensures
    // lease loss rolls back all deletes instead of committing after expiry.
    let activeRooms: Array<{ id: string; currentMatchId: string | null }> = [];

    const [
      answersDeleted,
      matchRoundsDeleted,
      matchPlayersDeleted,
      matchesDeleted,
      roomPlayersDeleted,
      roomsDeleted,
    ] = await prisma.$transaction(
      async (tx) => {
        if (typeof tx.$queryRaw === "function") {
          await tx.$queryRaw`
            SELECT set_config('lock_timeout', ${`${txTimeoutMs}ms`}, true)
          `;
          // Pool defaults to a 5s statement_timeout (which also bounds lock waits);
          // align it locally with txTimeoutMs so reset waits/deletes follow the tx budget.
          await tx.$queryRaw`
            SELECT set_config('statement_timeout', ${`${txTimeoutMs}ms`}, true)
          `;
          await tx.$queryRaw`
            SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${SYSTEM_RESET_DB_LOCK_NAME}, 0))
          `;
        }
        const roomsToStop = await tx.room.findMany({
          where: { status: { not: RoomStatus.FINISHED } },
          select: { id: true, currentMatchId: true },
        });
        const answers = await tx.answer.deleteMany();
        const matchRounds = await tx.matchRound.deleteMany();
        const matchPlayers = await tx.matchPlayer.deleteMany();
        const matches = await tx.match.deleteMany();
        const roomPlayers = await tx.roomPlayer.deleteMany();
        const rooms = await tx.room.deleteMany();
        assertResetLeaseHeld();
        activeRooms = roomsToStop;
        return [
          answers,
          matchRounds,
          matchPlayers,
          matches,
          roomPlayers,
          rooms,
        ] as const;
      },
      { maxWait: txMaxWaitMs, timeout: txTimeoutMs },
    );

    dbDeleted = {
      answers: answersDeleted.count,
      matchRounds: matchRoundsDeleted.count,
      matchPlayers: matchPlayersDeleted.count,
      matches: matchesDeleted.count,
      roomPlayers: roomPlayersDeleted.count,
      rooms: roomsDeleted.count,
    };

    // Stop active match/room runtimes across all nodes and notify connected clients
    // only after the DB reset commits so a rolled-back reset never kicks live rooms.
    // Use a bounded-concurrency worker pool with per-op timeouts so a single
    // hung stop/publish call never stalls the remaining rooms (including later ones).
    if (activeRooms.length > 0) {
      const RESET_ROOM_STOP_CONCURRENCY = 20;
      const RESET_ROOM_OP_TIMEOUT_MS = 10_000;
      const terminatedAt = Date.now();
      const withOpTimeout = async <T>(
        promise: Promise<T>,
        label: string,
      ): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        promise.catch((err) => {
          if (timedOut) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(
              `Late failure for ${label} after timeout during resetSystem: ${msg}`,
            );
          }
        });
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new Error(
                `${label} timed out after ${RESET_ROOM_OP_TIMEOUT_MS}ms`,
              ),
            );
          }, RESET_ROOM_OP_TIMEOUT_MS);
          timer.unref?.();
        });
        try {
          return await Promise.race([promise, timeoutPromise]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      };
      const stopActiveRoom = async ({
        id: roomId,
        currentMatchId: matchId,
      }: {
        id: string;
        currentMatchId: string | null;
      }) => {
        if (deps.gameLoopService) {
          try {
            await withOpTimeout(
              deps.gameLoopService.stopRoomRuntime(roomId, matchId, {
                cancelMatchBeforeClear: true,
              }),
              `stopRoomRuntime(${roomId})`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(
              `Failed to stop runtime for room ${roomId} during resetSystem: ${msg}`,
            );
          }
        }
        assertResetLeaseHeld();
        try {
          await withOpTimeout(
            redis.publish(
              ROOM_STOP_RUNTIME_CHANNEL,
              JSON.stringify({ roomId, matchId, terminatedAt }),
            ),
            `publish(${ROOM_STOP_RUNTIME_CHANNEL}, ${roomId})`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn(
            `Failed to publish ${ROOM_STOP_RUNTIME_CHANNEL} for room ${roomId} during resetSystem: ${msg}`,
          );
        }
        assertResetLeaseHeld();
        if (deps.gameLoopService) {
          try {
            deps.gameLoopService.emitRoomTerminated(roomId, {
              matchId,
              message: "System reset by admin",
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(
              `Failed to emit ROOM_TERMINATED for room ${roomId} during resetSystem: ${msg}`,
            );
          }
        }
      };

      let nextIndex = 0;
      const workerCount = Math.min(
        RESET_ROOM_STOP_CONCURRENCY,
        activeRooms.length,
      );
      const runWorker = async () => {
        while (nextIndex < activeRooms.length) {
          assertResetLeaseHeld();
          const room = activeRooms[nextIndex++];
          await stopActiveRoom(room);
        }
      };
      await Promise.all(Array.from({ length: workerCount }, runWorker));
    }

    assertResetLeaseHeld();

    // Clear active lobby/match Redis keys using non-blocking SCAN approach
    const client = redis.getClient();
    const keyPrefix = client.options?.keyPrefix ?? "";

    // Helper function to scan and delete keys in batches (recursively to avoid await-in-loop)
    // Note: ioredis does not auto-prefix SCAN MATCH patterns, and auto-prefixes DEL args,
    // so prepend keyPrefix to MATCH and strip it from returned keys before calling DEL.
    // Updates the shared audit counter right after each successful DEL so partial
    // failures mid-scan still record every key actually deleted.
    type ScanCounterBucket = Exclude<
      keyof typeof redisKeysDeleted,
      "health" | "total"
    >;
    const scanAndDelete = async (
      pattern: string,
      bucket: ScanCounterBucket,
      cursor = "0",
      deletedCount = 0,
      onBeforeDelete?: (
        normalizedKeys: string[],
      ) => Promise<CanceledQueueTarget[]>,
    ): Promise<number> => {
      assertResetLeaseHeld();
      const fullPattern = `${keyPrefix}${pattern}`;
      const [nextCursor, keys] = await client.scan(
        cursor,
        "MATCH",
        fullPattern,
        "COUNT",
        1000,
      );

      let nextDeletedCount = deletedCount;
      if (keys.length > 0) {
        const normalizedKeys = keyPrefix
          ? keys.map((key) =>
              key.startsWith(keyPrefix) ? key.slice(keyPrefix.length) : key,
            )
          : keys;
        const cancelTargets = onBeforeDelete
          ? await onBeforeDelete(normalizedKeys)
          : [];
        assertResetLeaseHeld();
        const deleted = await deleteKeysIfLeaseHeld(
          client as unknown as ResetDeleteCommandClient,
          normalizedKeys,
          resetToken,
          resetLockAcquired && Boolean(deps.matchmakingCoordinator),
        );
        nextDeletedCount += deleted;
        redisKeysDeleted[bucket] += deleted;
        redisKeysDeleted.total += deleted;

        if (cancelTargets.length > 0 && deps.notifyMatchmakingCanceled) {
          try {
            deps.notifyMatchmakingCanceled(cancelTargets);
          } catch (notifyErr) {
            const msg =
              notifyErr instanceof Error
                ? notifyErr.message
                : String(notifyErr);
            logger.warn(
              `Failed to notify canceled matchmaking sockets during resetSystem: ${msg}`,
            );
          }
        }
      }

      if (nextCursor !== "0") {
        return scanAndDelete(
          pattern,
          bucket,
          nextCursor,
          nextDeletedCount,
          onBeforeDelete,
        );
      }

      return nextDeletedCount;
    };

    const readTicketCancelTargets = async (
      normalizedKeys: string[],
    ): Promise<CanceledQueueTarget[]> => {
      if (!deps.notifyMatchmakingCanceled || normalizedKeys.length === 0) {
        return [];
      }
      try {
        const rawTickets = await client.mget(...normalizedKeys);
        const targets: CanceledQueueTarget[] = [];
        for (const raw of rawTickets) {
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as {
              socketId?: unknown;
              ticketId?: unknown;
            };
            if (
              typeof parsed?.socketId === "string" &&
              parsed.socketId.trim().length > 0
            ) {
              const queueAttemptId =
                typeof parsed.ticketId === "string" &&
                parsed.ticketId.trim().length > 0
                  ? parsed.ticketId
                  : null;
              targets.push({
                socketId: parsed.socketId,
                queueAttemptId,
              });
            }
          } catch {
            // Skip malformed ticket payload; key will still be deleted.
          }
        }
        return targets;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(
          `Failed to read matchmaking ticket socketIds before deletion during resetSystem: ${msg}`,
        );
        return [];
      }
    };

    // Scan and delete room, match, bot reservation, match cache, matchmaking
    // queue/ticket, and active-room-count cache keys.
    // Intentionally preserves `refresh:*` (sessions), `daily:*`, `throttle:*`,
    // `leaderboard:*` (derived from User rows), and cluster leader leases.
    const isRoomGenKey = (key: string): boolean =>
      key.startsWith("room:details:gen:") || key.startsWith("room:code:gen:");

    const bumpRoomCacheGenerations = async (
      normalizedKeys: string[],
    ): Promise<void> => {
      if (typeof client.incr !== "function") return;
      const genKeysToBump = new Set<string>();
      for (const key of normalizedKeys) {
        if (isRoomGenKey(key)) {
          genKeysToBump.add(key);
        } else if (key.startsWith("room:details:")) {
          genKeysToBump.add(
            roomDetailsGenKey(key.slice("room:details:".length)),
          );
        } else if (key.startsWith("room:code:")) {
          genKeysToBump.add(
            roomCodeIndexGenKey(key.slice("room:code:".length)),
          );
        }
      }
      if (genKeysToBump.size > 0) {
        await Promise.all(
          Array.from(genKeysToBump, (genKey) => client.incr(genKey)),
        );
      }
    };

    const scanAndDeleteRoomKeys = async (
      cursor = "0",
      deletedCount = 0,
    ): Promise<number> => {
      assertResetLeaseHeld();
      const fullPattern = `${keyPrefix}room:*`;
      const [nextCursor, keys] = await client.scan(
        cursor,
        "MATCH",
        fullPattern,
        "COUNT",
        1000,
      );

      let nextDeletedCount = deletedCount;
      if (keys.length > 0) {
        const normalizedKeys = keyPrefix
          ? keys.map((key) =>
              key.startsWith(keyPrefix) ? key.slice(keyPrefix.length) : key,
            )
          : keys;
        // Bump generation keys BEFORE deleting value keys, and preserve the
        // bumped gen keys (never delete them) so in-flight getRoom/getRoomByCode
        // reads started before reset fail the write generation guard.
        await bumpRoomCacheGenerations(normalizedKeys);
        const keysToDelete = normalizedKeys.filter((key) => !isRoomGenKey(key));
        if (keysToDelete.length > 0) {
          assertResetLeaseHeld();
          const deleted = await deleteKeysIfLeaseHeld(
            client as unknown as ResetDeleteCommandClient,
            keysToDelete,
            resetToken,
            resetLockAcquired && Boolean(deps.matchmakingCoordinator),
          );
          nextDeletedCount += deleted;
          redisKeysDeleted.room += deleted;
          redisKeysDeleted.total += deleted;
        }
      }

      if (nextCursor !== "0") {
        return scanAndDeleteRoomKeys(nextCursor, nextDeletedCount);
      }
      return nextDeletedCount;
    };

    const roomDeleted = await scanAndDeleteRoomKeys();
    // Public room list cache uses plural `rooms:public:*` keys, so bump the
    // generation guard first (invalidating in-flight readers) without setting
    // a TTL that could wrap back to "1", then delete the cached list.
    assertResetLeaseHeld();
    if (typeof client.incr === "function") {
      await client.incr(PUBLIC_ROOMS_CACHE_GEN_KEY);
    }
    const publicRoomsDeleted = await deleteKeysIfLeaseHeld(
      client as unknown as ResetDeleteCommandClient,
      [PUBLIC_ROOMS_CACHE_KEY],
      resetToken,
      resetLockAcquired && Boolean(deps.matchmakingCoordinator),
    );
    redisKeysDeleted.room += publicRoomsDeleted;
    redisKeysDeleted.total += publicRoomsDeleted;
    const matchDeleted = await scanAndDelete("match:*", "match");
    const botDeleted = await scanAndDelete("bot:*", "bot");
    const cacheMatchDeleted = await scanAndDelete(
      "cache:match:*",
      "cacheMatch",
    );
    await scanAndDelete("matchmaking:queue:*", "matchmaking");
    await scanAndDelete(
      "matchmaking:ticket:*",
      "matchmaking",
      "0",
      0,
      readTicketCancelTargets,
    );

    assertResetLeaseHeld();
    const healthDeleted = await deleteKeysIfLeaseHeld(
      client as unknown as ResetDeleteCommandClient,
      ["health:active-room-count"],
      resetToken,
      resetLockAcquired && Boolean(deps.matchmakingCoordinator),
    );
    redisKeysDeleted.health = healthDeleted;
    redisKeysDeleted.total += healthDeleted;

    const totalDeleted = redisKeysDeleted.total;
    if (totalDeleted > 0) {
      logger.log(
        `Purged ${totalDeleted} Redis keys from cache (${roomDeleted} room, ${matchDeleted} match, ${botDeleted} bot, ${cacheMatchDeleted} match-cache, ${redisKeysDeleted.matchmaking} matchmaking, ${healthDeleted} health).`,
      );
    }

    success = true;
  } catch (error) {
    // PR 3 (Finding 4 follow-up): log the failure with a stack
    // trace so the operator can correlate it with the audit row
    // the finally block will write. The error is re-thrown below
    // (outside the try/finally) so the controller still returns
    // 500 — the audit row is forensic, not a status override.
    errorMessage = error instanceof Error ? error.message : String(error);
    const errStack = error instanceof Error ? error.stack : undefined;
    logger.error(`resetSystem failed: ${errorMessage}`, errStack);
  } finally {
    stopLeaseRenewal();
    if (resetLockAcquired && deps.matchmakingCoordinator) {
      try {
        await deps.matchmakingCoordinator.endSystemReset(resetToken);
      } catch (releaseError) {
        const msg =
          releaseError instanceof Error
            ? releaseError.message
            : String(releaseError);
        logger.warn(
          `Failed to release matchmaking reset lock after resetSystem: ${msg}`,
        );
      }
    }

    // PR 3: write a follow-up audit row that captures the delete
    // counts AND the success/failure status. Audit rows are
    // intentionally NOT deleted by resetSystem, so the last reset
    // footprint stays queryable after the purge — including
    // failed resets, so the operator can see who tried to reset
    // and why it failed (with whatever partial counts the work
    // reached before throwing). appendAudit is best-effort and
    // never throws (see helper).
    await appendAudit(deps, {
      adminUserId,
      eventType: "ADMIN_RESET_SYSTEM",
      payload: {
        success,
        dbDeleted,
        redisKeysDeleted,
        ...(errorMessage ? { error: errorMessage } : {}),
      },
    });
  }

  if (!success) {
    throw new Error(`resetSystem failed: ${errorMessage ?? "unknown error"}`);
  }

  return {
    success: true,
    message:
      "System reset complete. All active rooms, players, matches, and Redis cache cleared successfully.",
  };
}
