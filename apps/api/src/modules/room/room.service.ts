// ============================================================
// Room Service - Room Management Logic
// ============================================================

import { Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import {
  RoomStatus,
  MatchStatus,
  generateRoomCode,
  GAME_CONFIG,
  ErrorCode,
  RoomError,
  type JoinMode,
} from "@arena/shared";
import {
  RoomCacheStore,
  isDisbandedSnapshotBaseline,
  roomPlayersKey,
  type MissingSnapshotBaseline,
  type RoomSnapshotInput,
  type SnapshotBaseline,
} from "./room-cache.store";
import { clearPersistedCountdown } from "../match/game-loop.countdown-store";
import { releaseRoomBotReservations } from "../matchmaking/bot-reservation.store";

export interface AutoLeftRoomRecord {
  roomId: string;
  count: number;
  metadataChanged?: boolean;
  newHostId?: string;
  newHostVersion?: number;
  newStatus?: RoomStatus;
  membershipId?: string;
}

type PendingLeaveTransfer = {
  id: symbol;
  newHostId?: string;
  metadataChanged: boolean;
  redisCleanupPending: boolean;
  snapshotInvalidationPending: boolean;
  snapshotInvalidationMinHostVersion?: number;
  snapshotInvalidationRequiredStatus?: RoomStatus;
  removedCount: number;
  baselineVersion: number;
  sharedBaseline: SnapshotBaseline | null;
};

class RedisTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedisTimeoutError";
  }
}

function baselinesEqual(
  a: SnapshotBaseline | null,
  b: SnapshotBaseline | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.exists === b.exists &&
    a.snapshotGen === b.snapshotGen &&
    a.reconcileGen === b.reconcileGen
  );
}

type LockedRoomRow = {
  id: string;
  maxPlayers: number;
  status: RoomStatus;
  type: string;
  hostId: string;
};

export const SYSTEM_RESET_DB_LOCK_NAME = "system-reset";
const JOIN_CACHE_INCREMENT_TIMEOUT_MS = 500;
export const DEFAULT_ACTIVE_ROOMS_LIMIT = 200;
export const MAX_ACTIVE_ROOMS_LIMIT = 500;

export function roomPresenceKey(roomId: string, userId: string): string {
  return `room:presence:${roomId}:${userId}`;
}

@Injectable()
export class RoomService {
  private readonly logger = new Logger(RoomService.name);
  private readonly cache: RoomCacheStore;
  private readonly pendingLeaveTransfers = new Map<
    string,
    PendingLeaveTransfer[]
  >();
  private readonly snapshotBaselineVersions = new Map<string, number>();
  private readonly inFlightLeavesByRoom = new Map<string, number>();
  private readonly pendingJoinReconciles = new Map<string, number>();
  private nextJoinReconcileGen = 0;
  private onAutoLeftRooms?: (
    removedRooms: AutoLeftRoomRecord[],
    userId: string,
  ) => Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {
    this.cache = new RoomCacheStore(this.redis);
  }

  setOnAutoLeftRooms(
    handler: (
      removedRooms: AutoLeftRoomRecord[],
      userId: string,
    ) => Promise<void>,
  ): void {
    this.onAutoLeftRooms = handler;
  }

  hasOnAutoLeftRooms(): boolean {
    return Boolean(this.onAutoLeftRooms);
  }

  // Create room (delegates to createRoomWithMembership for public API compatibility)
  async createRoom(
    hostId: string,
    roomType: "PUBLIC" | "PRIVATE",
    maxPlayers?: number,
    timeLimit?: number,
    category?: string,
    options?: { skipAutoLeave?: boolean },
  ) {
    const { room } = await this.createRoomWithMembership(
      hostId,
      roomType,
      maxPlayers,
      timeLimit,
      category,
      options,
    );
    return room;
  }

  // Create room and return the host's RoomPlayer membership ID for versioned socket channels
  async createRoomWithMembership(
    hostId: string,
    roomType: "PUBLIC" | "PRIVATE",
    maxPlayers?: number,
    timeLimit?: number,
    category?: string,
    options?: { skipAutoLeave?: boolean },
  ) {
    // M2 fix: defence-in-depth cap on maxPlayers. The C2 fix
    // already caps it at the WebSocket validation layer (Zod
    // schema in @arena/shared), but the service is also called
    // from other paths in the future (admin tools, REST
    // controllers) and we never want a single room to claim a
    // 100k-player broadcast budget. Clamp here so the persisted
    // value is always within bounds.
    const playersInput =
      typeof maxPlayers === "number" && !Number.isNaN(maxPlayers)
        ? maxPlayers
        : GAME_CONFIG.MAX_PLAYERS;
    const safeMaxPlayers = Math.min(
      Math.max(2, Math.floor(playersInput)),
      GAME_CONFIG.MAX_PLAYERS,
    );

    const code = generateRoomCode();

    // Enforce 1 active room per user atomically: create the new room, add
    // the host, and remove prior active memberships in the same transaction
    // so a failed create rolls back and preserves the host's old room.
    const autoLeftBaselineVersions = new Map<string, number>();
    const autoLeftSharedBaselines = new Map<string, SnapshotBaseline | null>();
    if (!options?.skipAutoLeave) {
      await this.preloadAutoLeftBaselines(
        hostId,
        undefined,
        autoLeftBaselineVersions,
        autoLeftSharedBaselines,
      );
    }
    const { room, hostMembershipId, removedRooms } =
      await this.prisma.$transaction(async (tx) => {
        // Shared advisory lock prevents overlap with an in-flight system reset
        // transaction (which takes the matching exclusive lock). Uses SELECT 1
        // because @prisma/adapter-pg cannot decode `void` (OID 2278).
        if (typeof tx.$queryRaw === "function") {
          await tx.$queryRaw`
            SELECT 1 FROM pg_advisory_xact_lock_shared(hashtextextended(${SYSTEM_RESET_DB_LOCK_NAME}, 0))
          `;
        }
        if (!options?.skipAutoLeave) {
          await this.lockUserForMembershipChangeInTx(tx, hostId);
        }

        const createdRoom = await tx.room.create({
          data: {
            code,
            type: roomType,
            status: RoomStatus.WAITING,
            hostId,
            maxPlayers: safeMaxPlayers,
            timeLimit: timeLimit ?? 15,
            category: category ?? "ALL",
          },
        });

        const hostMembership = await tx.roomPlayer.create({
          data: {
            roomId: createdRoom.id,
            userId: hostId,
          },
        });

        const removed = options?.skipAutoLeave
          ? []
          : await this.removeOtherActiveRoomsInTx(
              tx,
              hostId,
              createdRoom.id,
              undefined,
              undefined,
              autoLeftBaselineVersions,
            );

        return {
          room: createdRoom,
          hostMembershipId: hostMembership?.id,
          removedRooms: removed,
        };
      });

    // Invalidate derived public rooms cache immediately after DB commit so
    // any subsequent Redis error cannot leave stale list data behind.
    if (roomType === "PUBLIC") {
      await this.cache.invalidatePublicRooms();
    }

    // Clean up Redis/presence for auto-left rooms only after DB commit.
    await this.cleanupAutoLeftRooms(
      removedRooms,
      hostId,
      autoLeftBaselineVersions,
      autoLeftSharedBaselines,
    );

    // Cache room Hash snapshot (including playerCount = 1) in Redis
    await this.cache.setSnapshot(room, 1);

    // Add to player set
    await this.redis.sadd(roomPlayersKey(room.id), hostId);

    this.logger.log(`Room created: ${code} by host ${hostId}`);
    return { room, hostMembershipId };
  }

  // Join room by code.
  //
  // Behaviour matrix (drop-in spectating baseline):
  //
  //   room.status      | user already in players? | outcome
  //   ------------------+--------------------------+--------------------
  //   WAITING          | no                       | join as PLAYER
  //   WAITING          | yes                      | no-op rejoin PLAYER
  //   COUNTDOWN/STARTING| *                       | reject ROOM_ALREADY_STARTED
  //   IN_GAME/FINISHED | yes (reconnect)          | rejoin as PLAYER
  //   IN_GAME/FINISHED | no                       | join as SPECTATOR (no DB write)
  //
  // The user-record check runs BEFORE the status check so that an
  // in-match player who disconnects and rejoins the room code keeps
  // their PLAYER role even if the room has progressed past WAITING.
  async joinRoom(roomCode: string, userId: string) {
    const room = await this.prisma.room.findUnique({
      where: { code: roomCode },
      select: {
        id: true,
        code: true,
        status: true,
      },
    });

    if (!room) {
      throw new RoomError(ErrorCode.ROOM_NOT_FOUND);
    }

    const existingMembership = await this.prisma.roomPlayer.findUnique({
      where: { roomId_userId: { roomId: room.id, userId } },
      select: { id: true },
    });
    const isExistingPlayer = Boolean(existingMembership);

    // 1. Reconnect / no-op rejoin path — works in any status, since the
    //    user already has a RoomPlayer row.
    if (isExistingPlayer) {
      this.logger.log(
        `Player ${userId} (re)joined room ${roomCode} (status=${room.status})`,
      );
      const updatedRoom = await this.getRoom(room.id);
      return {
        ...updatedRoom,
        joined: false,
        joinedAs: "PLAYER" as JoinMode,
      };
    }

    // 2. WAITING — normal player join. Enforce maxPlayers atomically.
    //
    // The capacity check and the roomPlayer.create are wrapped in a
    // single Prisma transaction that begins with `SELECT ... FOR
    // UPDATE` on the parent Room row. Under PostgreSQL's default
    // READ COMMITTED isolation, a plain SELECT does NOT acquire any
    // row lock, so two concurrent join transactions could each read
    // `players.length = maxPlayers - 1`, both pass the capacity
    // check, and both insert — overshooting maxPlayers. The explicit
    // FOR UPDATE holds the row lock until commit/rollback, so the
    // second concurrent transaction blocks here, then re-evaluates
    // the count against the freshly-committed row.
    //
    // Additionally, the `isExistingPlayer` check is repeated INSIDE
    // the transaction. Two near-simultaneous requests for the same
    // *new* user (e.g. double-click / reconnect race) both see
    // `isExistingPlayer = false` from the outer pre-transaction
    // read. The FOR UPDATE lock serialises them, but the second
    // transaction would otherwise try to insert a duplicate
    // RoomPlayer and trip `@@unique([roomId, userId])` (Prisma
    // P2002) — which surfaces as INTERNAL_ERROR. Re-checking under
    // the lock turns the second insert into a no-op rejoin (same
    // outcome as the early-return path for an existing player).
    if (room.status === RoomStatus.WAITING) {
      return this.joinWaitingRoom(room, userId);
    }

    // 3. IN_GAME / FINISHED — drop-in spectator path. No DB write, no
    //    playerCount bump, no RoomPlayer row. The user just receives a
    //    read-only view of the match (or the result if FINISHED).
    if (
      room.status === RoomStatus.IN_GAME ||
      room.status === RoomStatus.FINISHED
    ) {
      this.logger.log(
        `Spectator ${userId} joined room ${roomCode} (status=${room.status})`,
      );
      const updatedRoom = await this.getRoom(room.id);
      return {
        ...updatedRoom,
        joined: false,
        joinedAs: "SPECTATOR" as JoinMode,
      };
    }

    // 4. COUNTDOWN / STARTING — the match is about to launch; spectators
    //    would arrive too late to see anything useful, so we reject with
    //    the same error a stale join attempt would have hit before this
    //    PR.
    throw new RoomError(ErrorCode.ROOM_ALREADY_STARTED);
  }

  private async joinWaitingRoom(
    room: { id: string; code: string },
    userId: string,
  ) {
    const autoLeftBaselineVersions = new Map<string, number>();
    const autoLeftSharedBaselines = new Map<string, SnapshotBaseline | null>();
    // Read Redis snapshot fencing baselines (target room and prior active
    // rooms) before acquiring DB row locks so slow Redis I/O never stalls
    // transactions holding FOR UPDATE or user-membership advisory locks.
    const [joinSnapshotBaseline] = await Promise.all([
      this.readSnapshotBaselineWithTimeout(room.id),
      this.preloadAutoLeftBaselines(
        userId,
        room.id,
        autoLeftBaselineVersions,
        autoLeftSharedBaselines,
      ),
    ]);
    const outcome: {
      didCreate: boolean;
      joinMode: JoinMode;
      observedStatus: RoomStatus;
      removedRooms: AutoLeftRoomRecord[];
    } = await this.prisma.$transaction(async (tx) => {
      // Serialize concurrent create/join transitions for the same user so
      // two transactions cannot both observe the same prior active room,
      // race on deleteMany, and leave the user active in two rooms.
      await this.lockUserForMembershipChangeInTx(tx, userId);

      // Lock the target room and any prior active rooms in a single global
      // ascending ID order to prevent cross-user deadlocks when two users
      // concurrently switch between rooms A and B in opposite directions.
      const priorActiveRoomIds = await this.findOtherActiveRoomIdsInTx(
        tx,
        userId,
        room.id,
      );
      const roomIdsToLock = Array.from(
        new Set([room.id, ...priorActiveRoomIds]),
      ).sort((a, b) => a.localeCompare(b));

      // Lock sequentially (not Promise.all) to keep the ascending ID lock
      // order deterministic and avoid concurrent queries on one Prisma tx.
      const preLockedRooms = await roomIdsToLock.reduce<
        Promise<Map<string, LockedRoomRow>>
      >(async (accPromise, lockRoomId) => {
        const lockedMap = await accPromise;
        const rows = await tx.$queryRaw<LockedRoomRow[]>`
          SELECT id, "maxPlayers", status, type, "hostId"
          FROM "rooms"
          WHERE id = ${lockRoomId}
          FOR UPDATE
        `;
        if (rows[0]) {
          lockedMap.set(lockRoomId, rows[0]);
        }
        return lockedMap;
      }, Promise.resolve(new Map<string, LockedRoomRow>()));

      const lockedTarget = preLockedRooms.get(room.id);
      if (!lockedTarget) {
        // Room was deleted between the outer read and the
        // in-transaction lock acquisition. Treat as not-found so
        // the caller gets a typed error.
        throw new RoomError(ErrorCode.ROOM_NOT_FOUND);
      }
      const { maxPlayers, status: lockedStatus } = lockedTarget;

      // Re-check membership under the row lock. Handles the
      // double-join race: a concurrent transaction may have
      // inserted the same (roomId, userId) between our outer
      // read and the lock acquisition.
      const existing = await tx.roomPlayer.findFirst({
        where: { roomId: room.id, userId },
        select: { id: true },
      });
      if (existing) {
        // No-op rejoin under the lock. Return didCreate = false;
        // the caller will see `joined: false` (same shape as the
        // early-return reconnect path above).
        return {
          didCreate: false,
          joinMode: "PLAYER",
          observedStatus: lockedStatus,
          removedRooms: [],
        };
      }

      // Re-check room status under the lock so a concurrent transition
      // out of WAITING cannot strip the user's membership from another
      // room or insert them as a PLAYER into a started/finished room.
      if (
        lockedStatus === RoomStatus.IN_GAME ||
        lockedStatus === RoomStatus.FINISHED
      ) {
        return {
          didCreate: false,
          joinMode: "SPECTATOR",
          observedStatus: lockedStatus,
          removedRooms: [],
        };
      }
      if (lockedStatus !== RoomStatus.WAITING) {
        throw new RoomError(ErrorCode.ROOM_ALREADY_STARTED);
      }

      // Count players under the row lock. Counting is cheaper
      // than re-fetching the include graph and is sufficient for
      // the capacity check.
      const currentPlayers = await tx.roomPlayer.count({
        where: { roomId: room.id },
      });
      if (currentPlayers >= maxPlayers) {
        throw new RoomError(ErrorCode.ROOM_FULL);
      }

      // Remove prior active room memberships only after target validation
      // succeeds, inside the same transaction so ROOM_FULL / errors keep
      // the user's previous room membership intact.
      const removedRooms = await this.removeOtherActiveRoomsInTx(
        tx,
        userId,
        room.id,
        priorActiveRoomIds,
        preLockedRooms,
        autoLeftBaselineVersions,
      );

      await tx.roomPlayer.create({
        data: {
          roomId: room.id,
          userId,
        },
      });
      return {
        didCreate: true,
        joinMode: "PLAYER",
        observedStatus: lockedStatus,
        removedRooms,
      };
    });

    const { didCreate, joinMode, observedStatus, removedRooms } = outcome;

    // Only update Redis state if this transaction actually created
    // a RoomPlayer row. The no-op rejoin and spectator fallback paths
    // deliberately skip sadd/hincrby to keep cached playerCount
    // consistent with the authoritative DB.
    let shouldSkipRoomCache = false;
    if (didCreate) {
      // Invalidate derived caches immediately after DB commit so subsequent
      // Redis errors (snapshot increment / auto-left cleanup / sadd) cannot
      // leave stale room details or public room list entries behind.
      const [detailsInvalidated] = await Promise.all([
        this.cache.invalidateRoomDetails(room.id),
        this.cache.invalidatePublicRooms(),
      ]);
      shouldSkipRoomCache = !detailsInvalidated;
      if (!joinSnapshotBaseline) {
        // readSnapshotBaselineWithTimeout failed or timed out because Redis
        // is slow/unresponsive. Keep the pending marker and defer reconcile so
        // this join does not stall behind a 5s Redis hgetall;
        // reconcileRoomPlayerCount reads Redis version/baseline before taking
        // the room FOR UPDATE lock and bounds the in-lock CAS write.
        this.markPendingJoinReconcile(room.id);
        void this.reconcileOrRecordPending(room.id, false);
      } else if (this.pendingJoinReconciles.has(room.id)) {
        this.markPendingJoinReconcile(room.id);
        await this.reconcileOrRecordPending(room.id, false);
      } else {
        const triggerPendingReconcile = () => {
          this.markPendingJoinReconcile(room.id);
          void this.reconcileRoomPlayerCount(room.id).catch((error) => {
            this.logger.warn(
              `Failed to reconcile late join cache increment for room ${room.id}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
        };
        const incrementState = await this.incrementJoinCacheWithTimeout(
          room.id,
          triggerPendingReconcile,
          joinSnapshotBaseline,
        );
        if (incrementState === "timed_out") {
          this.markPendingJoinReconcile(room.id);
          this.logger.warn(
            `Timed out incrementing cached playerCount for room ${room.id} after ${JOIN_CACHE_INCREMENT_TIMEOUT_MS}ms; committing DB join`,
          );
        } else if (incrementState !== "incremented") {
          // Conflict (-1), uninitialized snapshot (NaN), or Redis rejection:
          // treat the write outcome as indeterminate and reconcile from DB.
          this.markPendingJoinReconcile(room.id);
          await this.reconcileOrRecordPending(room.id, false);
        }
      }
      await this.cleanupAutoLeftRooms(
        removedRooms,
        userId,
        autoLeftBaselineVersions,
        autoLeftSharedBaselines,
      );

      await this.redis.sadd(roomPlayersKey(room.id), userId);

      this.logger.log(`Player ${userId} joined room ${room.code}`);
    } else if (joinMode === "SPECTATOR") {
      this.logger.log(
        `Spectator ${userId} joined room ${room.code} (status=${observedStatus})`,
      );
    } else {
      this.logger.log(
        `Player ${userId} no-op rejoin room ${room.code} (concurrent insert won the race)`,
      );
    }

    const updatedRoom = await this.getRoom(
      room.id,
      shouldSkipRoomCache ? { skipCache: true } : undefined,
    );
    return {
      ...updatedRoom,
      joined: didCreate,
      joinedAs: joinMode,
    };
  }

  // Leave room (delegates to leaveRoomWithResult for public API compatibility)
  async leaveRoom(roomId: string, userId: string) {
    const { room } = await this.leaveRoomWithResult(roomId, userId);
    return room;
  }

  // Leave room and report whether a PRIVATE WAITING host transfer occurred
  async leaveRoomWithResult(roomId: string, userId: string) {
    this.inFlightLeavesByRoom.set(
      roomId,
      (this.inFlightLeavesByRoom.get(roomId) ?? 0) + 1,
    );
    let room: Awaited<ReturnType<RoomService["getRoom"]>>;
    let newHostId: string | undefined;
    try {
      const pendingKey = `${roomId}:${userId}`;
      const baselineVersionBeforeTx = this.getSnapshotBaselineVersion(roomId);
      const sharedBaselineBeforeTx =
        await this.readSnapshotBaselineWithTimeout(roomId);
      const removed = await this.prisma.$transaction(async (tx) => {
        return this.removeUserFromSingleActiveRoomInTx(tx, userId, roomId);
      });

      const claimedPending = this.pendingLeaveTransfers.get(pendingKey) ?? [];
      if (claimedPending.length > 0) {
        this.pendingLeaveTransfers.delete(pendingKey);
      }

      const hasPending = claimedPending.length > 0;
      const pendingRemovedCount = claimedPending.reduce(
        (sum, item) => sum + (item.redisCleanupPending ? item.removedCount : 0),
        0,
      );
      const pendingMetadataChanged = claimedPending.some(
        (item) => item.metadataChanged,
      );
      const pendingNewHostId = claimedPending.find(
        (item) => item.newHostId,
      )?.newHostId;
      const pendingRedisCleanup = claimedPending.some(
        (item) => item.redisCleanupPending,
      );
      const pendingSnapshotInvalidation = claimedPending.some(
        (item) => item.snapshotInvalidationPending,
      );
      const pendingSnapshotInvalidationItems = claimedPending.filter(
        (item) => item.snapshotInvalidationPending,
      );

      const currentBaselineVersion = this.getSnapshotBaselineVersion(roomId);
      const hasStalePendingBaseline = claimedPending.some(
        (item) =>
          item.redisCleanupPending &&
          (item.baselineVersion !== baselineVersionBeforeTx ||
            !baselinesEqual(item.sharedBaseline, sharedBaselineBeforeTx)),
      );

      const effective = removed
        ? {
            count: removed.count + pendingRemovedCount,
            metadataChanged: Boolean(
              removed.metadataChanged || pendingMetadataChanged,
            ),
            newHostId: removed.newHostId ?? pendingNewHostId,
          }
        : hasPending
          ? {
              count: pendingRemovedCount,
              metadataChanged: pendingMetadataChanged,
              newHostId: pendingNewHostId,
            }
          : {
              count: 0,
              metadataChanged: false,
              newHostId: undefined,
            };

      const shouldCleanupRedis = removed ? true : pendingRedisCleanup;
      const shouldInvalidateSnapshot = removed
        ? Boolean(removed.metadataChanged || pendingSnapshotInvalidation)
        : pendingSnapshotInvalidation;

      let redisCleanupPending = shouldCleanupRedis;
      let snapshotInvalidationPending = shouldInvalidateSnapshot;

      // On retry (!removed), only preserve an existing snapshot when Lua can
      // positively prove it already reflects the post-commit DB metadata
      // (requiredStatus match, or hostVersion >= minHostVersion). Never skip
      // invalidation based on local snapshotBaselineVersions (which also bumps
      // on count-only reconciles) or snapshotGen alone (which may have been
      // rebuilt before the leave transaction committed).
      let retryInvalidateOptions:
        | { minHostVersion?: number; requiredStatus?: string }
        | undefined;
      if (!removed && pendingSnapshotInvalidationItems.length > 0) {
        const allHaveMetadataProof = pendingSnapshotInvalidationItems.every(
          (item) =>
            item.snapshotInvalidationRequiredStatus !== undefined ||
            item.snapshotInvalidationMinHostVersion !== undefined,
        );
        if (allHaveMetadataProof) {
          const requiredStatusItem = pendingSnapshotInvalidationItems.find(
            (item) => item.snapshotInvalidationRequiredStatus !== undefined,
          );
          if (requiredStatusItem?.snapshotInvalidationRequiredStatus) {
            retryInvalidateOptions = {
              requiredStatus:
                requiredStatusItem.snapshotInvalidationRequiredStatus,
            };
          } else {
            retryInvalidateOptions = {
              minHostVersion: Math.max(
                ...pendingSnapshotInvalidationItems.map(
                  (item) => item.snapshotInvalidationMinHostVersion as number,
                ),
              ),
            };
          }
        }
      }

      const persistedInvalidationRequiredStatus =
        removed && removed.newStatus
          ? removed.newStatus
          : pendingSnapshotInvalidationItems.find(
              (item) => item.snapshotInvalidationRequiredStatus !== undefined,
            )?.snapshotInvalidationRequiredStatus;
      const persistedInvalidationMinHostVersion =
        removed && removed.newHostVersion !== undefined
          ? removed.newHostVersion
          : pendingSnapshotInvalidationItems.some(
                (item) =>
                  item.snapshotInvalidationMinHostVersion === undefined &&
                  item.snapshotInvalidationRequiredStatus === undefined,
              )
            ? undefined
            : pendingSnapshotInvalidationItems.some(
                  (item) =>
                    item.snapshotInvalidationMinHostVersion !== undefined,
                )
              ? Math.max(
                  ...pendingSnapshotInvalidationItems
                    .filter(
                      (item) =>
                        item.snapshotInvalidationMinHostVersion !== undefined,
                    )
                    .map(
                      (item) =>
                        item.snapshotInvalidationMinHostVersion as number,
                    ),
                )
              : undefined;

      if (shouldCleanupRedis) {
        try {
          await this.cleanupLeftRoomRedis(roomId, userId, effective.count, {
            skipIfRejoined: !removed,
            reconcilePlayerCount: hasStalePendingBaseline,
            expectedBaselineVersion: baselineVersionBeforeTx,
            expectedSharedBaseline: sharedBaselineBeforeTx,
          });
          redisCleanupPending = false;
        } catch (error) {
          this.logger.warn(
            `Failed to clean up Redis state for left room ${roomId} (user ${userId}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      if (shouldInvalidateSnapshot) {
        try {
          await this.cache.invalidateSnapshot(
            roomId,
            !removed ? retryInvalidateOptions : undefined,
          );
          snapshotInvalidationPending = false;
        } catch (error) {
          this.logger.warn(
            `Failed to invalidate snapshot for left room ${roomId} (user ${userId}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      const latestBaselineVersion = this.getSnapshotBaselineVersion(roomId);
      const baselineBecameStale =
        hasStalePendingBaseline ||
        latestBaselineVersion !== baselineVersionBeforeTx;
      const persistedBaselineVersion =
        baselineBecameStale && redisCleanupPending
          ? hasStalePendingBaseline
            ? Math.min(
                ...claimedPending
                  .filter((item) => item.redisCleanupPending)
                  .map((item) => item.baselineVersion),
              )
            : baselineVersionBeforeTx
          : latestBaselineVersion;
      const persistedSharedBaseline =
        baselineBecameStale ||
        currentBaselineVersion !== baselineVersionBeforeTx
          ? null
          : sharedBaselineBeforeTx;

      let ownItem: PendingLeaveTransfer | undefined;
      if (
        effective.newHostId ||
        effective.metadataChanged ||
        redisCleanupPending ||
        snapshotInvalidationPending
      ) {
        ownItem = {
          id: Symbol("pending-leave-transfer"),
          newHostId: effective.newHostId,
          metadataChanged: effective.metadataChanged,
          redisCleanupPending,
          snapshotInvalidationPending,
          ...(snapshotInvalidationPending
            ? {
                ...(persistedInvalidationMinHostVersion !== undefined
                  ? {
                      snapshotInvalidationMinHostVersion:
                        persistedInvalidationMinHostVersion,
                    }
                  : {}),
                ...(persistedInvalidationRequiredStatus !== undefined
                  ? {
                      snapshotInvalidationRequiredStatus:
                        persistedInvalidationRequiredStatus,
                    }
                  : {}),
              }
            : {}),
          removedCount: redisCleanupPending ? effective.count : 0,
          baselineVersion: persistedBaselineVersion,
          sharedBaseline: persistedSharedBaseline,
        };
        const existing = this.pendingLeaveTransfers.get(pendingKey);
        if (existing) {
          existing.push(ownItem);
        } else {
          this.pendingLeaveTransfers.set(pendingKey, [ownItem]);
        }
      }

      let shouldSkipRoomCache = hasPending;
      if (removed) {
        const [detailsInvalidated] = await Promise.all([
          this.cache.invalidateRoomDetails(roomId),
          this.cache.invalidatePublicRooms(),
        ]);
        shouldSkipRoomCache = !detailsInvalidated;
      }

      this.logger.log(`Player ${userId} left room ${roomId}`);

      room = await this.getRoom(
        roomId,
        shouldSkipRoomCache ? { skipCache: true } : undefined,
      );
      const isReplayed = !removed && hasPending;
      const userStillInRoom =
        isReplayed && Array.isArray(room.players)
          ? room.players.some((player) => player.userId === userId)
          : false;
      newHostId =
        effective.newHostId && !userStillInRoom ? room.hostId : undefined;

      if (ownItem) {
        const items = this.pendingLeaveTransfers.get(pendingKey);
        if (items) {
          const idx = items.findIndex((item) => item.id === ownItem.id);
          if (idx !== -1) {
            if (redisCleanupPending || snapshotInvalidationPending) {
              items[idx] = {
                id: ownItem.id,
                metadataChanged: false,
                redisCleanupPending,
                snapshotInvalidationPending,
                ...(snapshotInvalidationPending
                  ? {
                      ...(persistedInvalidationMinHostVersion !== undefined
                        ? {
                            snapshotInvalidationMinHostVersion:
                              persistedInvalidationMinHostVersion,
                          }
                        : {}),
                      ...(persistedInvalidationRequiredStatus !== undefined
                        ? {
                            snapshotInvalidationRequiredStatus:
                              persistedInvalidationRequiredStatus,
                          }
                        : {}),
                    }
                  : {}),
                removedCount: redisCleanupPending ? effective.count : 0,
                baselineVersion: persistedBaselineVersion,
                sharedBaseline: persistedSharedBaseline,
              };
            } else {
              items.splice(idx, 1);
            }
          }
          if (items.length === 0) {
            this.pendingLeaveTransfers.delete(pendingKey);
          }
        }
      }
    } finally {
      const remaining = (this.inFlightLeavesByRoom.get(roomId) ?? 1) - 1;
      if (remaining <= 0) {
        this.inFlightLeavesByRoom.delete(roomId);
      } else {
        this.inFlightLeavesByRoom.set(roomId, remaining);
      }
    }

    if (room.status === RoomStatus.FINISHED) {
      this.cleanupSnapshotBaselineVersionIfIdle(roomId);
    }

    return {
      room,
      ...(newHostId ? { newHostId } : {}),
    };
  }

  private async lockUserForMembershipChangeInTx(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<void> {
    // Return an integer column rather than pg_advisory_xact_lock's `void`
    // because @prisma/adapter-pg cannot decode PostgreSQL OID 2278 (`void`).
    await tx.$queryRaw`
      SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`room-membership:${userId}`}, 0))
    `;
  }

  private async findOtherActiveRoomIds(
    client: Pick<Prisma.TransactionClient, "roomPlayer">,
    userId: string,
    excludeRoomId?: string,
  ): Promise<string[]> {
    const activeRooms =
      (await client.roomPlayer.findMany({
        where: {
          userId,
          ...(excludeRoomId !== undefined
            ? { roomId: { not: excludeRoomId } }
            : {}),
          room: {
            status: {
              not: RoomStatus.FINISHED,
            },
          },
        },
        select: {
          roomId: true,
        },
      })) ?? [];

    return Array.from(new Set(activeRooms.map((entry) => entry.roomId))).sort(
      (a, b) => a.localeCompare(b),
    );
  }

  private async findOtherActiveRoomIdsInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    excludeRoomId: string,
  ): Promise<string[]> {
    return this.findOtherActiveRoomIds(tx, userId, excludeRoomId);
  }

  private async preloadAutoLeftBaselines(
    userId: string,
    excludeRoomId: string | undefined,
    baselineVersionsByRoom: Map<string, number>,
    sharedBaselinesByRoom: Map<string, SnapshotBaseline | null>,
  ): Promise<void> {
    const priorRoomIds = await this.findOtherActiveRoomIds(
      this.prisma,
      userId,
      excludeRoomId,
    );
    if (priorRoomIds.length === 0) {
      return;
    }
    for (const roomId of priorRoomIds) {
      baselineVersionsByRoom.set(
        roomId,
        this.getSnapshotBaselineVersion(roomId),
      );
    }
    const entries = await Promise.all(
      priorRoomIds.map(async (roomId) => {
        const baseline = await this.readSnapshotBaselineWithTimeout(roomId);
        return [roomId, baseline] as const;
      }),
    );
    for (const [roomId, baseline] of entries) {
      sharedBaselinesByRoom.set(roomId, baseline);
    }
  }

  private async removeOtherActiveRoomsInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    excludeRoomId: string,
    knownRoomIds?: string[],
    preLockedRooms?: Map<
      string,
      { type: string; status: string; hostId: string }
    >,
    baselineVersionsByRoom?: Map<string, number>,
  ): Promise<AutoLeftRoomRecord[]> {
    const uniqueRoomIds =
      knownRoomIds ??
      (await this.findOtherActiveRoomIdsInTx(tx, userId, excludeRoomId));
    if (uniqueRoomIds.length === 0) {
      return [];
    }

    if (baselineVersionsByRoom) {
      for (const roomId of uniqueRoomIds) {
        if (!baselineVersionsByRoom.has(roomId)) {
          baselineVersionsByRoom.set(
            roomId,
            this.getSnapshotBaselineVersion(roomId),
          );
        }
      }
    }

    return uniqueRoomIds.reduce<Promise<AutoLeftRoomRecord[]>>(
      async (accPromise, roomId) => {
        const removed = await accPromise;
        const record = await this.removeUserFromSingleActiveRoomInTx(
          tx,
          userId,
          roomId,
          preLockedRooms?.get(roomId),
        );
        if (record) {
          removed.push(record);
        }
        return removed;
      },
      Promise.resolve([]),
    );
  }

  private async removeUserFromSingleActiveRoomInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    roomId: string,
    preLockedMeta?: { type: string; status: string; hostId: string },
  ): Promise<AutoLeftRoomRecord | null> {
    // Lock the room row before deleting membership and re-read its metadata
    // under the lock so concurrent auto-leaves cannot race host transfer
    // against another member's deletion or act on stale status/hostId.
    const roomMeta =
      preLockedMeta ??
      (
        await tx.$queryRaw<
          Array<{ type: string; status: string; hostId: string }>
        >`
          SELECT type, status, "hostId"
          FROM "rooms"
          WHERE id = ${roomId}
          FOR UPDATE
        `
      )?.[0];
    if (!roomMeta) {
      return null;
    }

    const existingMembership = await tx.roomPlayer.findUnique({
      where: { roomId_userId: { roomId, userId } },
      select: { id: true },
    });

    const deleted = (await tx.roomPlayer.deleteMany({
      where: existingMembership?.id
        ? { id: existingMembership.id }
        : { userId, roomId },
    })) ?? { count: 0 };
    if (deleted.count <= 0) {
      return null;
    }

    let metadataChanged = false;
    let newHostId: string | undefined;
    let newHostVersion: number | undefined;
    let newStatus: RoomStatus | undefined;
    if (
      roomMeta.type === "PRIVATE" &&
      roomMeta.status === RoomStatus.WAITING &&
      roomMeta.hostId === userId
    ) {
      const nextHost = await tx.roomPlayer.findFirst({
        where: { roomId },
        orderBy: { joinedAt: "asc" },
        select: { userId: true },
      });
      if (nextHost) {
        const updatedRoom = await tx.room.update({
          where: { id: roomId },
          data: {
            hostId: nextHost.userId,
            hostVersion: { increment: 1 },
          },
        });
        metadataChanged = true;
        newHostId = nextHost.userId;
        if (typeof updatedRoom?.hostVersion === "number") {
          newHostVersion = updatedRoom.hostVersion;
        }
      } else {
        await tx.room.update({
          where: { id: roomId },
          data: { status: RoomStatus.FINISHED },
        });
        metadataChanged = true;
        newStatus = RoomStatus.FINISHED;
      }
    }

    return {
      roomId,
      count: deleted.count,
      metadataChanged,
      ...(existingMembership?.id
        ? { membershipId: existingMembership.id }
        : {}),
      ...(newHostId ? { newHostId } : {}),
      ...(newHostVersion !== undefined ? { newHostVersion } : {}),
      ...(newStatus ? { newStatus } : {}),
    };
  }

  private async cleanupAutoLeftRooms(
    removedRooms: AutoLeftRoomRecord[],
    userId: string,
    baselineVersionsByRoom?: ReadonlyMap<string, number>,
    sharedBaselinesByRoom?: ReadonlyMap<string, SnapshotBaseline | null>,
  ): Promise<void> {
    if (removedRooms.length === 0) return;

    await Promise.all(
      removedRooms.map(async ({ roomId, count, metadataChanged }) => {
        let cleanupFailed = false;
        try {
          await this.cleanupLeftRoomRedis(roomId, userId, count, {
            skipIfRejoined: true,
            expectedBaselineVersion:
              baselineVersionsByRoom?.get(roomId) ??
              this.getSnapshotBaselineVersion(roomId),
            expectedSharedBaseline: sharedBaselinesByRoom?.get(roomId) ?? null,
          });
        } catch (error) {
          cleanupFailed = true;
          this.logger.warn(
            `Failed to clean up Redis state for auto-left room ${roomId} (user ${userId}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        if (metadataChanged) {
          try {
            await this.cache.invalidateSnapshot(roomId);
          } catch (error) {
            cleanupFailed = true;
            this.logger.warn(
              `Failed to invalidate snapshot for auto-left room ${roomId} (user ${userId}): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        await this.cache.invalidateRoomDetails(roomId);
        if (!cleanupFailed) {
          this.logger.log(`Player ${userId} auto-left room ${roomId}`);
        }
      }),
    );
    await this.cache.invalidatePublicRooms();

    if (this.onAutoLeftRooms) {
      try {
        await this.onAutoLeftRooms(removedRooms, userId);
      } catch (error) {
        this.logger.warn(
          `Failed to run auto-leave lifecycle hook for user ${userId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  private getSnapshotBaselineVersion(roomId: string): number {
    return this.snapshotBaselineVersions.get(roomId) ?? 0;
  }

  private bumpSnapshotBaselineVersion(roomId: string): void {
    this.snapshotBaselineVersions.set(
      roomId,
      this.getSnapshotBaselineVersion(roomId) + 1,
    );
  }

  private cleanupSnapshotBaselineVersionIfIdle(roomId: string): void {
    if (
      (this.inFlightLeavesByRoom.get(roomId) ?? 0) > 0 ||
      this.pendingJoinReconciles.has(roomId)
    ) {
      return;
    }
    const prefix = `${roomId}:`;
    for (const key of this.pendingLeaveTransfers.keys()) {
      if (key.startsWith(prefix)) {
        return;
      }
    }
    this.snapshotBaselineVersions.delete(roomId);
  }

  private async incrementJoinCacheWithTimeout(
    roomId: string,
    onLateSettlement: () => void,
    expectedBaseline?: SnapshotBaseline,
  ): Promise<"incremented" | "conflict" | "failed" | "timed_out"> {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const incrementPromise = this.cache
      .incrementPlayerCount(roomId, {
        throwOnError: true,
        ...(expectedBaseline ? { expectedBaseline } : {}),
      })
      .then(
        (result) => {
          if (settled) {
            onLateSettlement();
          }
          if (result === -1 || Number.isNaN(result)) {
            return "conflict" as const;
          }
          return "incremented" as const;
        },
        () => {
          // A rejected Redis promise (e.g. client timeout or dropped reply)
          // does not prove the Lua script failed to execute; always treat it
          // as indeterminate and trigger reconcile.
          if (settled) {
            onLateSettlement();
          }
          return "failed" as const;
        },
      );

    const timeoutPromise = new Promise<"timed_out">((resolve) => {
      timer = setTimeout(() => {
        resolve("timed_out");
      }, JOIN_CACHE_INCREMENT_TIMEOUT_MS);
    });

    try {
      return await Promise.race([incrementPromise, timeoutPromise]);
    } finally {
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private markPendingJoinReconcile(roomId: string): void {
    this.nextJoinReconcileGen += 1;
    this.pendingJoinReconciles.set(roomId, this.nextJoinReconcileGen);
  }

  private async readSnapshotBaselineWithTimeout(
    roomId: string,
  ): Promise<SnapshotBaseline | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
      }, JOIN_CACHE_INCREMENT_TIMEOUT_MS);
    });
    try {
      return await Promise.race([
        this.cache.readSnapshotBaseline(roomId),
        timeoutPromise,
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async withRedisTimeout<T>(
    operation: Promise<T>,
    timeoutMs: number,
    label: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new RedisTimeoutError(`Timed out after ${timeoutMs}ms: ${label}`),
        );
      }, timeoutMs);
    });
    // Prevent unhandled rejection if the underlying Redis call fails after timeout.
    operation.catch(() => undefined);
    try {
      return await Promise.race([operation, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async reconcileRoomPlayerCount(roomId: string): Promise<void> {
    const observedJoinReconcileGen = this.pendingJoinReconciles.get(roomId);
    let skippedRebuildForFinished = false;

    // Read Redis versioning/baseline state before acquiring the room row lock
    // so slow Redis hgetall calls never hold a PostgreSQL FOR UPDATE lock.
    const expectedVersion = await this.cache.readCountVersion(roomId);
    let missingBaseline: MissingSnapshotBaseline | null = null;
    if (expectedVersion === null) {
      const roomMeta = await this.prisma.room.findUnique({
        where: { id: roomId },
        select: { status: true },
      });
      if (roomMeta?.status === RoomStatus.FINISHED) {
        if (
          observedJoinReconcileGen !== undefined &&
          this.pendingJoinReconciles.get(roomId) === observedJoinReconcileGen
        ) {
          this.pendingJoinReconciles.delete(roomId);
        }
        this.cleanupSnapshotBaselineVersionIfIdle(roomId);
        return;
      }
      missingBaseline = await this.cache.readPendingDeltaForRebuild(roomId);
      if (missingBaseline === null) {
        throw new Error(
          `Failed to rebuild missing snapshot for room ${roomId}: snapshot reappeared`,
        );
      }
      if (isDisbandedSnapshotBaseline(missingBaseline)) {
        if (
          observedJoinReconcileGen !== undefined &&
          this.pendingJoinReconciles.get(roomId) === observedJoinReconcileGen
        ) {
          this.pendingJoinReconciles.delete(roomId);
        }
        this.cleanupSnapshotBaselineVersionIfIdle(roomId);
        return;
      }
    }

    let rebuildTimedOut = false;
    try {
      await this.prisma.$transaction(async (tx) => {
        // Acquire the same room row lock held by joinRoom/leaveRoom so a
        // concurrent join cannot commit a RoomPlayer row between counting
        // DB membership and running the cache CAS.
        const lockedRoom = await tx.$queryRaw<RoomSnapshotInput[]>`
        SELECT id, code, status, "hostId", "hostVersion", "currentMatchId", "timeLimit", category
        FROM "rooms"
        WHERE id = ${roomId}
        FOR UPDATE
      `;
        if (!lockedRoom[0]) {
          throw new Error(
            `Cannot reconcile playerCount for room ${roomId}: room missing`,
          );
        }

        if (expectedVersion === null) {
          // Do not recreate a Redis snapshot for a disbanded/FINISHED room kept
          // in PostgreSQL for match history.
          if (lockedRoom[0].status === RoomStatus.FINISHED) {
            skippedRebuildForFinished = true;
            return;
          }
          const currentCount = await tx.roomPlayer.count({
            where: { roomId },
          });
          let rebuildResult: Awaited<
            ReturnType<RoomCacheStore["rebuildMissingSnapshot"]>
          >;
          try {
            rebuildResult = await this.withRedisTimeout(
              this.cache.rebuildMissingSnapshot(
                lockedRoom[0],
                currentCount,
                missingBaseline!,
              ),
              JOIN_CACHE_INCREMENT_TIMEOUT_MS,
              `rebuildMissingSnapshot for room ${roomId}`,
            );
          } catch (error) {
            if (error instanceof RedisTimeoutError) {
              rebuildTimedOut = true;
            }
            throw error;
          }
          if (rebuildResult.status === "disbanded") {
            skippedRebuildForFinished = true;
            return;
          }
          if (rebuildResult.status !== "rebuilt") {
            throw new Error(
              `Failed to rebuild missing snapshot for room ${roomId}: ${rebuildResult.status}`,
            );
          }
          return;
        }
        const currentCount = await tx.roomPlayer.count({
          where: { roomId },
        });
        const reconcileResult = await this.withRedisTimeout(
          this.cache.reconcilePlayerCount(
            roomId,
            currentCount,
            expectedVersion,
          ),
          JOIN_CACHE_INCREMENT_TIMEOUT_MS,
          `reconcilePlayerCount for room ${roomId}`,
        );
        if (reconcileResult.status !== "reconciled") {
          throw new Error(
            `Failed to reconcile playerCount for room ${roomId}: ${reconcileResult.status}`,
          );
        }
      });
    } catch (error) {
      if (rebuildTimedOut) {
        // Best-effort fence bump outside the DB transaction so an in-flight
        // rebuildMissingSnapshot cannot resurrect a room closed by an older
        // API node that only runs DEL without writing a 'disbanded' tombstone.
        void this.cache.invalidateSnapshot(roomId).catch((invErr) => {
          this.logger.warn(
            `Failed to fence timed-out snapshot rebuild for room ${roomId}: ${
              invErr instanceof Error ? invErr.message : String(invErr)
            }`,
          );
        });
      }
      throw error;
    }
    if (!skippedRebuildForFinished) {
      this.bumpSnapshotBaselineVersion(roomId);
    }
    if (
      observedJoinReconcileGen !== undefined &&
      this.pendingJoinReconciles.get(roomId) === observedJoinReconcileGen
    ) {
      this.pendingJoinReconciles.delete(roomId);
    }
    if (skippedRebuildForFinished) {
      this.cleanupSnapshotBaselineVersionIfIdle(roomId);
    }
  }

  private async reconcileOrRecordPending(
    roomId: string,
    throwOnError: boolean,
  ): Promise<void> {
    try {
      await this.reconcileRoomPlayerCount(roomId);
    } catch (error) {
      this.markPendingJoinReconcile(roomId);
      if (throwOnError) {
        throw error;
      }
      this.logger.warn(
        `Failed to reconcile cached playerCount for room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async applyMembershipRemovalCacheDelta(
    roomId: string,
    removedCount: number,
    expectedBaselineVersion: number,
    options?: {
      throwOnError?: boolean;
      forceReconcile?: boolean;
      expectedSharedBaseline?: SnapshotBaseline | null;
    },
  ): Promise<void> {
    const throwOnError = Boolean(options?.throwOnError);
    if (options?.forceReconcile || this.pendingJoinReconciles.has(roomId)) {
      await this.reconcileOrRecordPending(roomId, throwOnError);
      return;
    }

    if (removedCount <= 0) {
      return;
    }

    if (
      this.getSnapshotBaselineVersion(roomId) !== expectedBaselineVersion ||
      !options?.expectedSharedBaseline
    ) {
      await this.reconcileOrRecordPending(roomId, throwOnError);
      return;
    }

    try {
      const result = await this.cache.decrementPlayerCountClamped(
        roomId,
        removedCount,
        {
          throwOnError: true,
          expectedBaseline: options.expectedSharedBaseline,
        },
      );
      if (result === -1) {
        await this.reconcileOrRecordPending(roomId, throwOnError);
      }
    } catch (error) {
      // Redis may have applied the decrement before commandTimeout rejected
      // the client promise; reconcile from DB on retry instead of replaying
      // the decrement delta a second time.
      this.markPendingJoinReconcile(roomId);
      if (throwOnError) {
        throw error;
      }
    }
  }

  private async cleanupLeftRoomRedis(
    roomId: string,
    userId: string,
    removedCount: number,
    options?: {
      skipIfRejoined?: boolean;
      reconcilePlayerCount?: boolean;
      expectedBaselineVersion?: number;
      expectedSharedBaseline?: SnapshotBaseline | null;
    },
  ): Promise<void> {
    let skipMembershipCleanup = false;
    if (options?.skipIfRejoined) {
      const currentMembership = await this.prisma.roomPlayer.findUnique({
        where: { roomId_userId: { roomId, userId } },
        select: { id: true },
      });
      skipMembershipCleanup = Boolean(currentMembership);
    }

    if (!skipMembershipCleanup) {
      await this.redis.srem(roomPlayersKey(roomId), userId);

      // Clear the per-(room,user) presence key immediately so the sweeper does
      // not see this user as present in a room they have just left.
      try {
        await this.clearPresence(roomId, userId);
      } catch (error) {
        this.logger.warn(
          `Failed to clear presence for user ${userId} in room ${roomId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    await this.applyMembershipRemovalCacheDelta(
      roomId,
      removedCount,
      options?.expectedBaselineVersion ??
        this.getSnapshotBaselineVersion(roomId),
      {
        throwOnError: true,
        forceReconcile: Boolean(options?.reconcilePlayerCount),
        expectedSharedBaseline: options?.expectedSharedBaseline ?? null,
      },
    );
  }

  // Get room details (read-through cached in Redis with generation guard)
  async getRoom(roomId: string, options?: { skipCache?: boolean }) {
    let expectedGeneration: string | undefined;
    if (!options?.skipCache) {
      const cached =
        await this.cache.getRoomDetails<
          NonNullable<Awaited<ReturnType<RoomService["fetchRoomById"]>>>
        >(roomId);
      if (cached.status === "ok" && cached.value) {
        return cached.value;
      }
      if (cached.status === "missing") {
        expectedGeneration = cached.generation;
      }
    }

    const room = await this.fetchRoomById(roomId);
    if (!room) {
      throw new RoomError(ErrorCode.ROOM_NOT_FOUND);
    }

    if (expectedGeneration !== undefined) {
      await this.cache.setRoomDetails(room.id, room, expectedGeneration);
    }
    return room;
  }

  private async fetchRoomById(roomId: string) {
    return this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        players: {
          include: { user: { select: { id: true, username: true } } },
        },
      },
    });
  }

  // Get room by code (code -> roomId index + room details cache)
  async getRoomByCode(code: string) {
    const cachedIndex = await this.cache.getRoomIdByCode(code);
    let expectedCodeGeneration: string | undefined;
    if (cachedIndex.status === "ok") {
      try {
        const cachedRoom = await this.getRoom(cachedIndex.value);
        if (cachedRoom.code === code) {
          return cachedRoom;
        }
      } catch (error) {
        if (
          !(error instanceof RoomError) ||
          error.code !== ErrorCode.ROOM_NOT_FOUND
        ) {
          throw error;
        }
      }
      await this.cache.invalidateRoomCodeIndex(code);
    } else if (cachedIndex.status === "missing") {
      expectedCodeGeneration = cachedIndex.generation;
    }

    const room = await this.prisma.room.findUnique({
      where: { code },
      include: {
        players: {
          include: { user: { select: { id: true, username: true } } },
        },
      },
    });

    if (!room) {
      throw new RoomError(ErrorCode.ROOM_NOT_FOUND);
    }

    if (expectedCodeGeneration !== undefined) {
      await this.cache.setRoomCodeIndex(code, room.id, expectedCodeGeneration);
    }
    return room;
  }

  // List public rooms (short-TTL read-through cache in Redis with generation guard)
  async listPublicRooms() {
    const cached =
      await this.cache.getPublicRooms<
        Awaited<ReturnType<RoomService["fetchPublicRooms"]>>
      >();
    if (cached.status === "ok") {
      return cached.value;
    }
    const expectedGeneration =
      cached.status === "missing" ? cached.generation : undefined;

    const rooms = await this.fetchPublicRooms();
    if (expectedGeneration !== undefined) {
      await this.cache.setPublicRooms(rooms, expectedGeneration);
    }
    return rooms;
  }

  private async fetchPublicRooms() {
    return this.prisma.room.findMany({
      where: {
        type: "PUBLIC",
        status: RoomStatus.WAITING,
      },
      include: {
        _count: { select: { players: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
  }

  /**
   * Invalidate derived room caches (details + public list) and reconcile the
   * Redis snapshot playerCount from PostgreSQL. Used after batch membership
   * writes that bypass joinRoom (e.g. matchmaking human/bot fills).
   */
  async reconcileRoomCaches(roomId: string): Promise<void> {
    await Promise.all([
      this.cache.invalidateRoomDetails(roomId),
      this.cache.invalidatePublicRooms(),
    ]);
    await this.reconcileOrRecordPending(roomId, false);
  }

  private async deleteRoomPlayersSetBestEffort(roomId: string): Promise<void> {
    try {
      await this.redis.del(roomPlayersKey(roomId));
    } catch (error) {
      this.logger.warn(
        `Failed to delete Redis room players set for finished room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // Update room status
  async updateRoomStatus(
    roomId: string,
    status: RoomStatus,
    currentMatchId?: string | null,
    options?: {
      expectedStatus?: RoomStatus;
      expectedCurrentMatchId?: string | null;
    },
  ) {
    const consumedDelta =
      await this.cache.readPendingDeltaIfUninitialized(roomId);

    if (options) {
      const room = await this.prisma.$transaction(async (tx) => {
        const updateResult = await tx.room.updateMany({
          where: {
            id: roomId,
            ...(options.expectedStatus !== undefined
              ? { status: options.expectedStatus }
              : {}),
            ...(options.expectedCurrentMatchId !== undefined
              ? { currentMatchId: options.expectedCurrentMatchId }
              : {}),
          },
          data: {
            status,
            ...(currentMatchId !== undefined ? { currentMatchId } : {}),
          },
        });

        if (updateResult.count === 0) {
          return null;
        }

        return tx.room.findUnique({
          where: { id: roomId },
          include: { players: true },
        });
      });

      if (!room) return null;
      await Promise.all([
        this.cache.invalidateRoomDetails(roomId, room.code),
        this.cache.invalidatePublicRooms(),
      ]);
      await this.cache.syncRoomState(room, consumedDelta);
      this.bumpSnapshotBaselineVersion(roomId);
      if (status === RoomStatus.FINISHED) {
        this.cleanupSnapshotBaselineVersionIfIdle(roomId);
        await this.deleteRoomPlayersSetBestEffort(roomId);
      }
      return room;
    }

    const room = await this.prisma.room.update({
      where: { id: roomId },
      data: {
        status,
        ...(currentMatchId !== undefined ? { currentMatchId } : {}),
      },
      include: { players: true },
    });

    await Promise.all([
      this.cache.invalidateRoomDetails(roomId, room.code),
      this.cache.invalidatePublicRooms(),
    ]);
    await this.cache.syncRoomState(room, consumedDelta);
    this.bumpSnapshotBaselineVersion(roomId);
    if (status === RoomStatus.FINISHED) {
      this.cleanupSnapshotBaselineVersionIfIdle(roomId);
      await this.deleteRoomPlayersSetBestEffort(roomId);
    }
    return room;
  }

  // Get room players from Redis
  async getRoomPlayerIds(roomId: string): Promise<string[]> {
    return this.redis.smembers(roomPlayersKey(roomId));
  }

  // Lightweight lookup for room IDs and match IDs (e.g. auto-cleanup / leaveRoom)
  async getUserActiveRoomIds(userId: string) {
    return await this.prisma.roomPlayer.findMany({
      where: {
        userId,
        room: {
          status: {
            not: RoomStatus.FINISHED,
          },
        },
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
  }

  // Find active rooms for a user (includes full player list for reconnection rehydration)
  async getUserActiveRooms(userId: string) {
    return await this.prisma.roomPlayer.findMany({
      where: {
        userId,
        room: {
          status: {
            not: RoomStatus.FINISHED,
          },
        },
      },
      include: {
        room: {
          include: {
            players: {
              include: {
                user: {
                  select: {
                    id: true,
                    username: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  // ============================================================
  // Presence & Stale Player Management
  // ============================================================

  async updatePresence(roomId: string, userId: string) {
    // TTL must exceed the heartbeat interval (`socket-store.ts` and the k6
    // harness `flows.js` both use 25s) by a comfortable margin so a 6-10s
    // network blip does not falsely expire the key before the next refresh.
    // 40s gives ~15s of buffer over 25s. Stale-detection latency rises from
    // ~20s to ~40s — acceptable for a quiz game, and the 2-consecutive-tick
    // grace in `PresenceService` (`HOST_STALE_CONSECUTIVE_SWEEPS = 2`,
    // sweep every 5s) still fires within TTL.
    await this.redis.set(roomPresenceKey(roomId, userId), "1", 40);
  }

  async clearPresence(roomId: string, userId: string) {
    await this.redis.del(roomPresenceKey(roomId, userId));
  }

  async checkPresence(roomId: string, userId: string): Promise<boolean> {
    return this.redis.exists(roomPresenceKey(roomId, userId));
  }

  async checkPresenceBatch(
    roomId: string,
    userIds: string[],
  ): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    if (userIds.length === 0) {
      return result;
    }
    const uniqueIds = Array.from(new Set(userIds));
    const keys = uniqueIds.map((userId) => roomPresenceKey(roomId, userId));
    const values = await this.redis.mget(...keys);
    uniqueIds.forEach((userId, index) => {
      result.set(userId, values[index] !== null);
    });
    return result;
  }

  async getActiveRooms(options?: { limit?: number; cursor?: string }) {
    const rawLimit =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : DEFAULT_ACTIVE_ROOMS_LIMIT;
    const take = Math.min(Math.max(1, rawLimit), MAX_ACTIVE_ROOMS_LIMIT);

    // FINISHED rooms are excluded: once a room has finished it will never
    // have stale players that need sweeping, and including it would cause
    // the sweep to track FINISHED rooms in hostStaleStrikes indefinitely.
    return await this.prisma.room.findMany({
      where: {
        status: {
          in: [
            RoomStatus.WAITING,
            RoomStatus.COUNTDOWN,
            RoomStatus.STARTING,
            RoomStatus.IN_GAME,
          ],
        },
        ...(options?.cursor ? { id: { gt: options.cursor } } : {}),
      },
      include: {
        players: {
          include: {
            user: { select: { isBot: true, guestId: true } },
          },
        },
      },
      orderBy: { id: "asc" },
      take,
    });
  }

  async disbandRoom(
    roomId: string,
    options?: { expectedHostId?: string },
  ): Promise<{ safetyNetMatchIds: string[]; disbanded?: boolean }> {
    // Snapshot the player set before it's deleted below so the presence
    // keys for each player can be cleared too — otherwise they only
    // expire on their own 20s TTL, leaving a stale presence read window.
    let userIds: string[] = [];
    try {
      userIds = await this.redis.smembers(roomPlayersKey(roomId));
    } catch (error) {
      this.logger.warn(
        `Failed to fetch userIds from Redis for disbanding room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // Match (and its cascading MatchPlayer/MatchRound/Answer/EventLog rows)
    // has no cascade-delete relation to Room, and deleting them here would
    // erase a played match's history and ranking data. A room that has
    // already hosted a match is kept around (its RoomPlayer rows are still
    // cleared so it stops showing up as occupied) instead of being
    // hard-deleted; only a room with no match history is fully removed.
    //
    // matchCount + delete-vs-finish run under a single Room FOR UPDATE
    // lock so a concurrent match create cannot race past a no-history
    // delete (or leave an IN_GAME shell after membership wipe).
    const safetyNetMatchIds: string[] = [];
    let skippedDueToHostChange = false;
    let roomCode: string | undefined;
    await this.prisma.$transaction(async (tx) => {
      const lockedRoom = await tx.$queryRaw<
        Array<{ id: string; hostId?: string; code?: string }>
      >`
        SELECT id, "hostId", code
        FROM "rooms"
        WHERE id = ${roomId}
        FOR UPDATE
      `;
      if (lockedRoom.length === 0) {
        return;
      }
      roomCode = lockedRoom[0].code;
      if (
        options?.expectedHostId !== undefined &&
        lockedRoom[0].hostId !== options.expectedHostId
      ) {
        skippedDueToHostChange = true;
        return;
      }

      const matchCount = await tx.match.count({ where: { roomId } });

      if (matchCount > 0) {
        // Safety net: any non-terminal Match for this room is forced to
        // FINISHED here. Callers that own the live loop (presence host-stale
        // / admin kill-switch) should terminate via the state machine first;
        // this update is idempotent when they already did.
        //
        // Select and lock the Match rows to prevent concurrent updates from
        // racing and to ensure only transitioned match IDs are captured.
        const nonFinishedMatches = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM "matches"
          WHERE "roomId" = ${roomId} AND status != ${MatchStatus.FINISHED}::"MatchStatus"
          FOR UPDATE
        `;
        const terminatedIds = nonFinishedMatches.map((m) => m.id);

        if (terminatedIds.length > 0) {
          const terminated = await tx.match.updateMany({
            where: { id: { in: terminatedIds } },
            data: {
              status: MatchStatus.FINISHED,
              endedAt: new Date(),
            },
          });
          // Immutable audit trail for the safety-net path only when a row
          // actually transitioned (already-FINISHED matches stay a no-op).
          if (terminated.count > 0) {
            safetyNetMatchIds.push(...terminatedIds);
            await tx.eventLog.create({
              data: {
                roomId,
                eventType: "MATCH_FORCE_FINISHED",
                payload: {
                  source: "DISBAND_SAFETY_NET",
                  terminatedCount: terminated.count,
                  matchIds: terminatedIds,
                },
              },
            });
          }
        }
        await tx.room.update({
          where: { id: roomId },
          data: {
            status: RoomStatus.FINISHED,
            currentMatchId: null,
          },
        });
        await tx.roomPlayer.deleteMany({ where: { roomId } });
      } else {
        await tx.roomPlayer.deleteMany({ where: { roomId } });
        await tx.room.delete({ where: { id: roomId } });
      }
    });

    if (skippedDueToHostChange) {
      return { safetyNetMatchIds: [], disbanded: false };
    }

    this.pendingJoinReconciles.delete(roomId);
    this.cleanupSnapshotBaselineVersionIfIdle(roomId);

    // Best-effort Redis cleanup: use allSettled so that a Redis failure
    // cannot reject this function after the DB transaction has already
    // committed. Any rejected cleanup operations are logged individually.
    const cleanupResults = await Promise.allSettled([
      this.redis.del(roomPlayersKey(roomId)),
      this.cache.tombstoneSnapshot(roomId),
      this.cache.invalidateRoomDetails(roomId, roomCode),
      this.cache.invalidatePublicRooms(),
      ...userIds.map((userId) => this.clearPresence(roomId, userId)),
      // Mirrors the admin kill-switch's Redis cleanup so both teardown
      // paths leave no room:countdown:<id> key or room:countdowns
      // membership behind.
      clearPersistedCountdown(this.redis.getClient(), roomId),
      releaseRoomBotReservations(this.redis, roomId),
    ]);
    for (const result of cleanupResults) {
      if (result.status === "rejected") {
        if (result.reason instanceof Error) {
          this.logger.error(
            `disbandRoom Redis cleanup failed for room ${roomId}: ${result.reason.message}`,
            result.reason.stack,
          );
        } else {
          this.logger.warn(
            `disbandRoom Redis cleanup failed for room ${roomId}: ${String(
              result.reason,
            )}`,
          );
        }
      }
    }

    return { safetyNetMatchIds };
  }

  async removePlayer(roomId: string, userId: string) {
    const baselineVersion = this.getSnapshotBaselineVersion(roomId);
    const sharedBaseline = await this.readSnapshotBaselineWithTimeout(roomId);
    const result = await this.prisma.roomPlayer.deleteMany({
      where: { roomId, userId },
    });
    // Invalidate derived caches immediately after DB commit (even when
    // result.count === 0 on retry after a prior Redis cleanup failure).
    await Promise.all([
      this.cache.invalidateRoomDetails(roomId),
      this.cache.invalidatePublicRooms(),
    ]);
    await this.redis.srem(roomPlayersKey(roomId), userId);
    await this.clearPresence(roomId, userId);

    // Atomically decrement or reconcile the room Hash's `playerCount` field so
    // a concurrent reconcile cannot cause this post-commit delta to double-apply.
    if (result.count > 0) {
      await this.applyMembershipRemovalCacheDelta(
        roomId,
        result.count,
        baselineVersion,
        { expectedSharedBaseline: sharedBaseline },
      );
    }
  }

  async removePlayerBatch(roomId: string, userIds: string[]) {
    if (userIds.length === 0) return;

    const baselineVersion = this.getSnapshotBaselineVersion(roomId);
    const sharedBaseline = await this.readSnapshotBaselineWithTimeout(roomId);
    const result = await this.prisma.roomPlayer.deleteMany({
      where: {
        roomId,
        userId: { in: userIds },
      },
    });
    // Invalidate derived caches immediately after DB commit (even when
    // result.count === 0 on retry after a prior Redis cleanup failure).
    await Promise.all([
      this.cache.invalidateRoomDetails(roomId),
      this.cache.invalidatePublicRooms(),
    ]);

    const presenceKeys = userIds.map((userId) =>
      roomPresenceKey(roomId, userId),
    );
    await Promise.all([
      this.redis.srem(roomPlayersKey(roomId), ...userIds),
      ...presenceKeys.map((key) => this.redis.del(key)),
    ]);

    // Atomic clamped decrement or reconcile for the batch. See removePlayer above.
    if (result.count > 0) {
      await this.applyMembershipRemovalCacheDelta(
        roomId,
        result.count,
        baselineVersion,
        { expectedSharedBaseline: sharedBaseline },
      );
    }
  }
}
