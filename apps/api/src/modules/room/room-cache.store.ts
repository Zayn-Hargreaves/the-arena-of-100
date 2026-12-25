// ============================================================
// RoomCacheStore — Redis Hash-backed cached room snapshot + atomic
// player-count management. Extracted from RoomService as a plain
// collaborator (constructed as a field, not a DI provider) so the
// concurrency-sensitive Hash/Lua counter logic lives behind named
// methods and is independently unit-testable.
// ============================================================

import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { RedisService } from "../redis/redis.service";

// Shared key builders — the single source of truth for every room-related
// Redis key format (room hash snapshot, players set).
// RoomService and admin cleanup paths must go through these builders so
// key formats never drift apart.
export function roomSnapshotKey(roomId: string): string {
  return `room:${roomId}`;
}

export function roomPlayersKey(roomId: string): string {
  return `room:${roomId}:players`;
}

const DROP_NON_HASH_LEGACY_KEY = `
local keyType = redis.call('type', KEYS[1]).ok
if keyType ~= 'none' and keyType ~= 'hash' then
  redis.call('del', KEYS[1])
end
`;

function isWrongTypeError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("WRONGTYPE");
}

// Atomic Lua script that decrements the `playerCount` field on a fully
// initialized room Hash (HEXISTS id == 1) and clamps the result at 0.
// When the Hash was evicted/expired (HEXISTS id == 0), accumulates the
// negative change into `pendingDelta` instead of fabricating a partial
// `playerCount`, returning nil so callers know no full baseline exists.
const DECR_PLAYER_COUNT_SCRIPT = `${DROP_NON_HASH_LEGACY_KEY}
local existed = redis.call('exists', KEYS[1]) == 1
local hasSnapshot = existed and redis.call('hexists', KEYS[1], 'id') == 1
if hasSnapshot then
  local v = tonumber(redis.call('hget', KEYS[1], 'playerCount') or '0') or 0
  v = v - tonumber(ARGV[1])
  if v < 0 then v = 0 end
  redis.call('hset', KEYS[1], 'playerCount', tostring(v))
  redis.call('hincrby', KEYS[1], 'countVer', 1)
  if redis.call('ttl', KEYS[1]) < 0 then
    redis.call('expire', KEYS[1], tonumber(ARGV[2]))
  end
  return v
else
  redis.call('hincrby', KEYS[1], 'pendingDelta', -tonumber(ARGV[1]))
  redis.call('hincrby', KEYS[1], 'countVer', 1)
  if not existed or redis.call('ttl', KEYS[1]) < 0 then
    redis.call('expire', KEYS[1], tonumber(ARGV[2]))
  end
  return nil
end
`;

// Atomic Lua script that increments the `playerCount` field on a fully
// initialized room Hash (HEXISTS id == 1) via HINCRBY.
// When the Hash was evicted/expired (HEXISTS id == 0), increments
// `pendingDelta` instead and returns nil so a subsequent syncRoomState can
// reconcile the DB baseline with pending deltas.
const INCR_PLAYER_COUNT_SCRIPT = `${DROP_NON_HASH_LEGACY_KEY}
local hasSnapshot = redis.call('hexists', KEYS[1], 'id') == 1
local field = hasSnapshot and 'playerCount' or 'pendingDelta'
local v = redis.call('hincrby', KEYS[1], field, 1)
redis.call('hincrby', KEYS[1], 'countVer', 1)
local ttl = redis.call('ttl', KEYS[1])
if ttl < 0 then
  redis.call('expire', KEYS[1], tonumber(ARGV[1]))
end
if hasSnapshot then
  return v
end
return nil
`;

// Atomic Lua script that updates the room metadata fields on the Hash:
// - If a full Hash already exists (HEXISTS id == 1), keeps `playerCount`
//   untouched so concurrent joins/leaves are never overwritten.
// - If the Hash was missing or only held post-eviction `pendingDelta`
//   (HEXISTS id == 0), only initializes `playerCount` from the DB baseline
//   (ARGV[8]) when `pendingDelta` still equals the pre-read snapshot
//   (ARGV[10]). If a concurrent join/leave changed `pendingDelta` during the
//   DB read window, we cannot know whether it is already included in ARGV[8],
//   so we return 0 without writing `id` or `playerCount` (avoiding double-count)
//   and leave `pendingDelta` intact for a later clean sync.
// Refreshes TTL to ARGV[9] (seconds).
const SYNC_ROOM_STATE_SCRIPT = `${DROP_NON_HASH_LEGACY_KEY}
local hasSnapshot = redis.call('hexists', KEYS[1], 'id') == 1
if not hasSnapshot then
  local delta = tonumber(redis.call('hget', KEYS[1], 'pendingDelta') or '0') or 0
  local consumed = tonumber(ARGV[10] or '0') or 0
  if delta ~= consumed then
    return 0
  end
  local count = tonumber(ARGV[8])
  if count < 0 then count = 0 end
  redis.call('hset', KEYS[1], 'playerCount', tostring(count))
  redis.call('hset', KEYS[1], 'snapshotGen', ARGV[11])
end
redis.call('hdel', KEYS[1], 'pendingDelta')
redis.call('hincrby', KEYS[1], 'countVer', 1)
redis.call('hset', KEYS[1],
  'id', ARGV[1],
  'code', ARGV[2],
  'status', ARGV[3],
  'hostId', ARGV[4],
  'currentMatchId', ARGV[5],
  'timeLimit', ARGV[6],
  'category', ARGV[7]
)
redis.call('expire', KEYS[1], tonumber(ARGV[9]))
return 1
`;

// Atomic Lua script that reconciles `playerCount` to the authoritative DB
// membership count when the snapshot Hash already exists (HEXISTS id == 1),
// its `snapshotGen` matches ARGV[4], and its `countVer` matches ARGV[3].
// Returns:
// - >= 0: reconciled playerCount (and clears stale `pendingDelta`, bumps `countVer`)
// - -1: snapshot exists but `snapshotGen` or `countVer` changed concurrently (conflict)
// - nil: no snapshot exists (HEXISTS id == 0)
const RECONCILE_PLAYER_COUNT_SCRIPT = `${DROP_NON_HASH_LEGACY_KEY}
if redis.call('hexists', KEYS[1], 'id') == 1 then
  local curGen = redis.call('hget', KEYS[1], 'snapshotGen') or ''
  local expectedGen = ARGV[4] or ''
  local curVer = tonumber(redis.call('hget', KEYS[1], 'countVer') or '0') or 0
  local expectedVer = tonumber(ARGV[3] or '0') or 0
  if curGen ~= expectedGen or curVer ~= expectedVer then
    return -1
  end
  local count = tonumber(ARGV[1])
  if count < 0 then count = 0 end
  redis.call('hset', KEYS[1], 'playerCount', tostring(count))
  redis.call('hdel', KEYS[1], 'pendingDelta')
  redis.call('hincrby', KEYS[1], 'countVer', 1)
  redis.call('expire', KEYS[1], tonumber(ARGV[2]))
  return count
end
return nil
`;

interface RoomSnapshotInput {
  id: string;
  code: string;
  status: string;
  hostId: string;
  currentMatchId: string | null;
  timeLimit: number;
  category: string;
}

export interface RoomSnapshot extends RoomSnapshotInput {
  playerCount: number;
}

function toRoomHashFields(room: RoomSnapshotInput): Record<string, string> {
  return {
    id: room.id,
    code: room.code,
    status: room.status,
    hostId: room.hostId,
    currentMatchId: room.currentMatchId ?? "",
    timeLimit: String(room.timeLimit),
    category: room.category,
  };
}

// TTL applied to the room Hash snapshot.
// Also used as the INCR/DECR scripts' fallback EXPIRE when the Hash key
// had already expired or had no TTL.
export const ROOM_CACHE_TTL_SECONDS = 3600;

export class RoomCacheStore {
  private readonly logger = new Logger(RoomCacheStore.name);

  constructor(private readonly redis: RedisService) {}

  async setSnapshot(room: RoomSnapshotInput, playerCount: number) {
    const key = roomSnapshotKey(room.id);
    const fields = {
      ...toRoomHashFields(room),
      playerCount: String(playerCount),
    };
    try {
      await this.redis.hset(key, fields, ROOM_CACHE_TTL_SECONDS);
    } catch (error) {
      if (!isWrongTypeError(error)) {
        throw error;
      }
      await this.redis.del(key);
      await this.redis.hset(key, fields, ROOM_CACHE_TTL_SECONDS);
    }
  }

  async getSnapshot(roomId: string): Promise<RoomSnapshot | null> {
    const key = roomSnapshotKey(roomId);
    let raw: Record<string, string>;
    try {
      raw = await this.redis.hgetall(key);
    } catch (error) {
      if (!isWrongTypeError(error)) {
        throw error;
      }
      await this.redis.del(key).catch(() => undefined);
      return null;
    }
    if (!raw || Object.keys(raw).length === 0 || !raw.id) {
      return null;
    }
    const parsedCount = Number(raw.playerCount);
    const parsedTimeLimit = Number(raw.timeLimit);
    return {
      id: raw.id,
      code: raw.code ?? "",
      status: raw.status ?? "",
      hostId: raw.hostId ?? "",
      playerCount: Number.isFinite(parsedCount) ? parsedCount : 0,
      currentMatchId: raw.currentMatchId ? raw.currentMatchId : null,
      timeLimit: Number.isFinite(parsedTimeLimit) ? parsedTimeLimit : 0,
      category: raw.category ?? "",
    };
  }

  async readPendingDeltaIfUninitialized(roomId: string): Promise<number> {
    try {
      const raw = await this.redis.hgetall(roomSnapshotKey(roomId));
      if (!raw || raw.id) {
        return 0;
      }
      const delta = Number(raw.pendingDelta);
      return Number.isFinite(delta) ? delta : 0;
    } catch (error) {
      if (isWrongTypeError(error)) {
        await this.redis.del(roomSnapshotKey(roomId)).catch(() => undefined);
      }
      return 0;
    }
  }

  async syncRoomState(
    room: RoomSnapshotInput & { players: unknown[] },
    consumedDelta = 0,
  ) {
    await this.redis.eval(
      SYNC_ROOM_STATE_SCRIPT,
      [roomSnapshotKey(room.id)],
      [
        room.id,
        room.code,
        room.status,
        room.hostId,
        room.currentMatchId ?? "",
        String(room.timeLimit),
        room.category,
        String(room.players.length),
        String(ROOM_CACHE_TTL_SECONDS),
        String(consumedDelta),
        randomUUID(),
      ],
    );
  }

  // Atomically decrements the room Hash's `playerCount` field and clamps
  // the result at 0. Returns the new (clamped) value, or NaN if the Hash
  // has no initialized snapshot (delta recorded in `pendingDelta`).
  // On Redis error, returns NaN by default for best-effort callers, or
  // rethrows when `throwOnError` is true so retryable cleanups keep pending state.
  async decrementPlayerCountClamped(
    roomId: string,
    by: number,
    options?: { throwOnError?: boolean },
  ): Promise<number> {
    try {
      const result = await this.redis.eval(
        DECR_PLAYER_COUNT_SCRIPT,
        [roomSnapshotKey(roomId)],
        [String(by), String(ROOM_CACHE_TTL_SECONDS)],
      );
      return result === null || result === undefined
        ? Number.NaN
        : Number(result);
    } catch (error) {
      this.logger.error(
        `Failed to decrement cached player count for room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (options?.throwOnError) {
        throw error;
      }
      return Number.NaN;
    }
  }

  async readCountVersion(
    roomId: string,
  ): Promise<{ version: number; generation: string } | null> {
    try {
      const raw = await this.redis.hgetall(roomSnapshotKey(roomId));
      if (!raw || !raw.id) {
        return null;
      }
      const ver = Number(raw.countVer ?? "0");
      return {
        version: Number.isFinite(ver) ? ver : 0,
        generation: raw.snapshotGen ?? "",
      };
    } catch (error) {
      if (isWrongTypeError(error)) {
        await this.redis.del(roomSnapshotKey(roomId)).catch(() => undefined);
      }
      return null;
    }
  }

  // Reconciles the cached Hash's `playerCount` to an authoritative DB count
  // only when a snapshot already exists and both its `snapshotGen` and
  // `countVer` still match `expected`. Distinguishes success from missing
  // snapshot or concurrent modification conflict.
  async reconcilePlayerCount(
    roomId: string,
    playerCount: number,
    expected: { version: number; generation: string },
  ): Promise<
    | { status: "reconciled"; count: number }
    | { status: "no_snapshot" }
    | { status: "conflict" }
  > {
    try {
      const result = await this.redis.eval(
        RECONCILE_PLAYER_COUNT_SCRIPT,
        [roomSnapshotKey(roomId)],
        [
          String(playerCount),
          String(ROOM_CACHE_TTL_SECONDS),
          String(expected.version),
          expected.generation,
        ],
      );
      if (result === null || result === undefined) {
        return { status: "no_snapshot" };
      }
      const numeric = Number(result);
      if (numeric === -1) {
        return { status: "conflict" };
      }
      return { status: "reconciled", count: numeric };
    } catch (error) {
      this.logger.error(
        `Failed to reconcile cached player count for room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { status: "no_snapshot" };
    }
  }

  // Atomically increments the room Hash's `playerCount` field. If the Hash
  // has no initialized snapshot, records the delta in `pendingDelta` and
  // returns NaN. On Redis error, returns NaN by default, or rethrows when
  // `throwOnError` is true so callers can distinguish Redis failures from
  // the uninitialized `pendingDelta` path.
  async incrementPlayerCount(
    roomId: string,
    options?: { throwOnError?: boolean },
  ): Promise<number> {
    try {
      const result = await this.redis.eval(
        INCR_PLAYER_COUNT_SCRIPT,
        [roomSnapshotKey(roomId)],
        [String(ROOM_CACHE_TTL_SECONDS)],
      );
      return result === null || result === undefined
        ? Number.NaN
        : Number(result);
    } catch (error) {
      this.logger.error(
        `Failed to increment cached player count for room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (options?.throwOnError) {
        throw error;
      }
      return Number.NaN;
    }
  }
}
