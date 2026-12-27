// ============================================================
// System reset ops — purges DB match/room state + Redis cache,
// best-effort audited. Extracted verbatim from AdminService.resetSystem.
// ============================================================

import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { RedisService } from "../../redis/redis.service";
import { appendAudit } from "./admin-audit.ops";

const RESET_LEASE_TTL_MS = 60_000;
const RESET_LEASE_RENEW_INTERVAL_MS = 20_000;
const WORKER_BATCH_DRAIN_POLL_MS = 50;
const WORKER_BATCH_DRAIN_TIMEOUT_MS = 15_000;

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
  notifyMatchmakingCanceled?: (socketIds: string[]) => void;
  matchmakingCoordinator?: MatchmakingResetCoordinator;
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
      resetLockAcquired =
        await deps.matchmakingCoordinator.beginSystemReset(resetToken);
      if (!resetLockAcquired) {
        throw new Error("Another system reset is already in progress");
      }
      lastLeaseConfirmedAt = Date.now();

      if (deps.matchmakingCoordinator.renewSystemReset) {
        const renewFn = deps.matchmakingCoordinator.renewSystemReset.bind(
          deps.matchmakingCoordinator,
        );
        leaseRenewTimer = setInterval(() => {
          if (leaseLost || leaseRenewInFlight) return;
          leaseRenewInFlight = true;
          void renewFn(resetToken)
            .then((held) => {
              if (!held) {
                leaseLost = true;
                leaseLossReason = "System reset lock was lost during execution";
                stopLeaseRenewal();
                return;
              }
              lastLeaseConfirmedAt = Date.now();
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

    // Delete DB entries in dependent order, atomically.
    // PR 3: each deleteMany now returns `{ count }` so we can capture
    // the exact number of rows wiped per table for the audit row.
    // Counts are merged into a follow-up audit row written AFTER
    // the deletes complete (the count is only meaningful once the
    // deletes have run).
    //
    // Wrapped in $transaction(array) so either every table is purged
    // or none is — preventing a half-reset state if a mid-sequence
    // delete fails (e.g. FK violation, transient DB error). Pattern
    // mirrors match.service.ts finishMatch.
    const [
      answersDeleted,
      matchRoundsDeleted,
      matchPlayersDeleted,
      matchesDeleted,
      roomPlayersDeleted,
      roomsDeleted,
    ] = await prisma.$transaction([
      prisma.answer.deleteMany(),
      prisma.matchRound.deleteMany(),
      prisma.matchPlayer.deleteMany(),
      prisma.match.deleteMany(),
      prisma.roomPlayer.deleteMany(),
      prisma.room.deleteMany(),
    ]);

    dbDeleted = {
      answers: answersDeleted.count,
      matchRounds: matchRoundsDeleted.count,
      matchPlayers: matchPlayersDeleted.count,
      matches: matchesDeleted.count,
      roomPlayers: roomPlayersDeleted.count,
      rooms: roomsDeleted.count,
    };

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
      onBeforeDelete?: (normalizedKeys: string[]) => Promise<string[]>,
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
        const socketIdsToNotify = onBeforeDelete
          ? await onBeforeDelete(normalizedKeys)
          : [];
        assertResetLeaseHeld();
        const deleted = await client.del(...normalizedKeys);
        nextDeletedCount += deleted;
        redisKeysDeleted[bucket] += deleted;
        redisKeysDeleted.total += deleted;

        if (socketIdsToNotify.length > 0 && deps.notifyMatchmakingCanceled) {
          try {
            deps.notifyMatchmakingCanceled(socketIdsToNotify);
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

    const readTicketSocketIds = async (
      normalizedKeys: string[],
    ): Promise<string[]> => {
      if (!deps.notifyMatchmakingCanceled || normalizedKeys.length === 0) {
        return [];
      }
      try {
        const rawTickets = await client.mget(...normalizedKeys);
        const socketIds: string[] = [];
        for (const raw of rawTickets) {
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as { socketId?: unknown };
            if (
              typeof parsed?.socketId === "string" &&
              parsed.socketId.trim().length > 0
            ) {
              socketIds.push(parsed.socketId);
            }
          } catch {
            // Skip malformed ticket payload; key will still be deleted.
          }
        }
        return socketIds;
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
    const roomDeleted = await scanAndDelete("room:*", "room");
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
      readTicketSocketIds,
    );

    assertResetLeaseHeld();
    const healthDeleted = await client.del("health:active-room-count");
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
