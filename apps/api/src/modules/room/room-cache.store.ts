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

export function roomSnapshotFenceKey(roomId: string): string {
  return `room:${roomId}:snapshot-fence`;
}

export function roomPlayersKey(roomId: string): string {
  return `room:${roomId}:players`;
}

const DISBANDED_SNAPSHOT_FENCE = "disbanded";

export function roomDetailsKey(roomId: string): string {
  return `room:details:${roomId}`;
}

export function roomDetailsGenKey(roomId: string): string {
  return `room:details:gen:${roomId}`;
}

export function roomCodeIndexKey(code: string): string {
  return `room:code:${code}`;
}

export function roomCodeIndexGenKey(code: string): string {
  return `room:code:gen:${code}`;
}

export const PUBLIC_ROOMS_CACHE_KEY = "rooms:public:list";
export const PUBLIC_ROOMS_CACHE_GEN_KEY = "rooms:public:gen";

export type CacheReadResult<T> =
  | { status: "ok"; value: T; generation: string }
  | { status: "missing"; generation: string }
  | { status: "error"; error: unknown };

interface CacheEnvelope<T> {
  gen: string;
  data: T;
}

const ROOM_LUA_COMMANDS = {
  DECR_PLAYER_COUNT: "roomCacheDecrPlayerCount",
  INCR_PLAYER_COUNT: "roomCacheIncrPlayerCount",
  SYNC_ROOM_STATE: "roomCacheSyncRoomState",
  RECONCILE_PLAYER_COUNT: "roomCacheReconcilePlayerCount",
  REBUILD_MISSING_SNAPSHOT: "roomCacheRebuildMissingSnapshot",
  SET_IF_GEN_MATCHES: "roomCacheSetIfGenMatches",
  INCR_GEN_AND_DEL: "roomCacheIncrGenAndDel",
} as const;

const SET_IF_GEN_MATCHES_SCRIPT = `
local curGen = redis.call('GET', KEYS[2]) or '0'
if curGen ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;

const INCR_GEN_AND_DEL_SCRIPT = `
local nextGen = redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[1]))
redis.call('DEL', KEYS[1])
return nextGen
`;

const DATE_FIELDS = new Set(["createdAt", "updatedAt", "joinedAt"]);
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function parseCachedJson<T>(raw: string): T {
  return JSON.parse(raw, (key, value: unknown) => {
    if (
      DATE_FIELDS.has(key) &&
      typeof value === "string" &&
      ISO_DATE_PATTERN.test(value)
    ) {
      return new Date(value);
    }
    return value;
  }) as T;
}

const registeredRoomLuaCommands = new WeakMap<object, Set<string>>();

type CommandCapableClient = {
  defineCommand?: (
    name: string,
    def: { lua: string; numberOfKeys: number },
  ) => void;
  [command: string]: unknown;
};

function ensureRoomLuaCommand(
  client: unknown,
  commandName: string,
  lua: string,
  numberOfKeys: number,
): client is Record<string, (...params: string[]) => Promise<unknown>> {
  if (!client || typeof client !== "object") {
    return false;
  }
  const candidate = client as CommandCapableClient;
  let registered = registeredRoomLuaCommands.get(candidate);
  if (registered?.has(commandName)) {
    return typeof candidate[commandName] === "function";
  }
  if (typeof candidate.defineCommand !== "function") {
    return false;
  }
  candidate.defineCommand(commandName, { lua, numberOfKeys });
  if (typeof candidate[commandName] !== "function") {
    return false;
  }
  if (!registered) {
    registered = new Set<string>();
    registeredRoomLuaCommands.set(candidate, registered);
  }
  registered.add(commandName);
  return true;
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
  if ARGV[3] ~= nil and ARGV[3] ~= '' then
    if ARGV[3] ~= '1' then
      return -1
    end
    local curGen = redis.call('hget', KEYS[1], 'snapshotGen') or ''
    local expectedGen = ARGV[4] or ''
    local curReconcileGen = tonumber(redis.call('hget', KEYS[1], 'reconcileGen') or '0') or 0
    local expectedReconcileGen = tonumber(ARGV[5] or '0') or 0
    if curGen ~= expectedGen or curReconcileGen ~= expectedReconcileGen then
      return -1
    end
  end
  local v = tonumber(redis.call('hget', KEYS[1], 'playerCount') or '0') or 0
  v = v - tonumber(ARGV[1])
  if v < 0 then
    v = 0
    redis.call('hincrby', KEYS[1], 'clampGen', 1)
  end
  redis.call('hset', KEYS[1], 'playerCount', tostring(v))
  redis.call('hincrby', KEYS[1], 'countVer', 1)
  if redis.call('ttl', KEYS[1]) < 0 then
    redis.call('expire', KEYS[1], tonumber(ARGV[2]))
  end
  return v
else
  if not existed and ARGV[6] ~= nil and ARGV[6] ~= '' then
    redis.call('hset', KEYS[1], 'uninitGen', ARGV[6])
  end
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
// When ARGV[3] is provided, enforces baseline fencing (matching `exists`,
// `snapshotGen`, `reconcileGen`, and optional `clampGen` in ARGV[6]) and
// returns -1 on conflict so a post-commit increment never double-counts a
// row already included by a concurrent reconcile/rebuild or leaves a stale
// offset after a concurrent clamped leave, while allowing concurrent joins
// (and non-clamped leaves / metadata syncs) to apply directly without
// conflicting on `countVer`.
const INCR_PLAYER_COUNT_SCRIPT = `${DROP_NON_HASH_LEGACY_KEY}
local existed = redis.call('exists', KEYS[1]) == 1
local hasSnapshot = existed and redis.call('hexists', KEYS[1], 'id') == 1
if ARGV[3] ~= nil and ARGV[3] ~= '' then
  local expectedExists = ARGV[3] == '1'
  if hasSnapshot ~= expectedExists then
    return -1
  end
  if hasSnapshot then
    local curGen = redis.call('hget', KEYS[1], 'snapshotGen') or ''
    local expectedGen = ARGV[4] or ''
    local curReconcileGen = tonumber(redis.call('hget', KEYS[1], 'reconcileGen') or '0') or 0
    local expectedReconcileGen = tonumber(ARGV[5] or '0') or 0
    if curGen ~= expectedGen or curReconcileGen ~= expectedReconcileGen then
      return -1
    end
    if ARGV[6] ~= nil and ARGV[6] ~= '' then
      local curClampGen = tonumber(redis.call('hget', KEYS[1], 'clampGen') or '0') or 0
      local expectedClampGen = tonumber(ARGV[6]) or 0
      if curClampGen ~= expectedClampGen then
        return -1
      end
    end
  end
end
local field = hasSnapshot and 'playerCount' or 'pendingDelta'
if not hasSnapshot and not existed and ARGV[2] ~= nil and ARGV[2] ~= '' then
  redis.call('hset', KEYS[1], 'uninitGen', ARGV[2])
end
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
  redis.call('hset', KEYS[1], 'reconcileGen', '0')
  redis.call('hset', KEYS[1], 'clampGen', '0')
end
redis.call('hdel', KEYS[1], 'pendingDelta', 'uninitGen')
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
if ARGV[12] ~= nil and ARGV[12] ~= '' then
  redis.call('hset', KEYS[1], 'hostVersion', ARGV[12])
end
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
  redis.call('hdel', KEYS[1], 'pendingDelta', 'uninitGen')
  redis.call('hincrby', KEYS[1], 'countVer', 1)
  redis.call('hincrby', KEYS[1], 'reconcileGen', 1)
  redis.call('expire', KEYS[1], tonumber(ARGV[2]))
  return count
end
return nil
`;

// Atomic Lua script that rebuilds a missing room snapshot Hash (HEXISTS id == 0)
// from an authoritative DB read when the lifecycle fence (not disbanded and
// matching ARGV[15]), hash existence, `uninitGen`, `countVer`, and
// `pendingDelta` still match the pre-read baseline. Returns:
// - >= 0: rebuilt playerCount (and clears `pendingDelta`/`uninitGen`, resets baseline fields)
// - -1: snapshot appeared, fence bumped, hash expired/replaced, or delta changed (conflict)
// - -2: snapshot fence holds a 'disbanded' tombstone
const REBUILD_MISSING_SNAPSHOT_SCRIPT = `
local curFence = redis.call('get', KEYS[2]) or '0'
if curFence == '${DISBANDED_SNAPSHOT_FENCE}' then
  return -2
end
local expectedFence = ARGV[15] or '0'
if curFence ~= expectedFence then
  return -1
end
if redis.call('hexists', KEYS[1], 'id') == 1 then
  return -1
end
local curExists = redis.call('exists', KEYS[1]) == 1 and '1' or '0'
local expectedExists = ARGV[12] or '0'
if curExists ~= expectedExists then
  return -1
end
local curUninitGen = redis.call('hget', KEYS[1], 'uninitGen') or ''
local expectedUninitGen = ARGV[13] or ''
if curUninitGen ~= expectedUninitGen then
  return -1
end
local curVer = tonumber(redis.call('hget', KEYS[1], 'countVer') or '0') or 0
local expectedVer = tonumber(ARGV[14] or '0') or 0
if curVer ~= expectedVer then
  return -1
end
local delta = tonumber(redis.call('hget', KEYS[1], 'pendingDelta') or '0') or 0
local consumed = tonumber(ARGV[10] or '0') or 0
if delta ~= consumed then
  return -1
end
local count = tonumber(ARGV[8])
if count < 0 then count = 0 end
redis.call('hset', KEYS[1],
  'id', ARGV[1],
  'code', ARGV[2],
  'status', ARGV[3],
  'hostId', ARGV[4],
  'currentMatchId', ARGV[5],
  'timeLimit', ARGV[6],
  'category', ARGV[7],
  'playerCount', tostring(count),
  'snapshotGen', ARGV[11],
  'countVer', '0',
  'reconcileGen', '0',
  'clampGen', '0'
)
if ARGV[16] ~= nil and ARGV[16] ~= '' then
  redis.call('hset', KEYS[1], 'hostVersion', ARGV[16])
end
redis.call('hdel', KEYS[1], 'pendingDelta', 'uninitGen')
redis.call('expire', KEYS[1], tonumber(ARGV[9]))
return count
`;

// Atomically deletes the room snapshot Hash and advances the lifecycle fence
// (preserving any existing 'disbanded' tombstone) so an in-flight
// rebuildMissingSnapshot started before invalidation cannot write stale state.
// When ARGV[2] (minHostVersion) or ARGV[3] (requiredStatus) is non-empty and
// a full snapshot exists, preserves the snapshot and fence (returns 0) ONLY
// when the snapshot positively proves it already reflects that post-commit
// metadata (status == requiredStatus, or hostVersion >= minHostVersion).
// Missing/older metadata fails closed: deletes KEYS[1], bumps KEYS[2], and
// returns 1.
const INVALIDATE_SNAPSHOT_SCRIPT = `
local minHostVersionRaw = ARGV[2] or ''
local requiredStatus = ARGV[3] or ''
if (minHostVersionRaw ~= '' or requiredStatus ~= '') and redis.call('hexists', KEYS[1], 'id') == 1 then
  if requiredStatus ~= '' then
    local curStatus = redis.call('hget', KEYS[1], 'status') or ''
    if curStatus == requiredStatus then
      return 0
    end
  else
    local minHostVersion = tonumber(minHostVersionRaw)
    local curHostVersion = tonumber(redis.call('hget', KEYS[1], 'hostVersion') or '')
    if minHostVersion ~= nil and curHostVersion ~= nil and curHostVersion >= minHostVersion then
      return 0
    end
  end
end
redis.call('del', KEYS[1])
if redis.call('get', KEYS[2]) ~= '${DISBANDED_SNAPSHOT_FENCE}' then
  redis.call('incr', KEYS[2])
end
redis.call('expire', KEYS[2], tonumber(ARGV[1]))
return 1
`;

// Atomically deletes the room snapshot Hash and records a 'disbanded'
// tombstone on the lifecycle fence so late rebuildMissingSnapshot calls can
// never resurrect a torn-down room snapshot.
const TOMBSTONE_SNAPSHOT_SCRIPT = `
redis.call('del', KEYS[1])
redis.call('set', KEYS[2], '${DISBANDED_SNAPSHOT_FENCE}', 'EX', tonumber(ARGV[1]))
return 1
`;

export interface RoomSnapshotInput {
  id: string;
  code: string;
  status: string;
  hostId: string;
  hostVersion?: number;
  currentMatchId: string | null;
  timeLimit: number;
  category: string;
}

export interface InvalidateSnapshotOptions {
  minHostVersion?: number;
  requiredStatus?: string;
}

export interface RoomSnapshot extends RoomSnapshotInput {
  playerCount: number;
}

export interface SnapshotBaseline {
  exists: boolean;
  snapshotGen: string;
  reconcileGen: number;
  clampGen?: number;
}

export interface MissingSnapshotBaseline {
  exists: boolean;
  uninitGen: string;
  countVer: number;
  pendingDelta: number;
  fence?: string;
}

export function isDisbandedSnapshotBaseline(
  baseline: MissingSnapshotBaseline,
): boolean {
  return baseline.fence === DISBANDED_SNAPSHOT_FENCE;
}

function toRoomHashFields(room: RoomSnapshotInput): Record<string, string> {
  return {
    id: room.id,
    code: room.code,
    status: room.status,
    hostId: room.hostId,
    ...(room.hostVersion !== undefined
      ? { hostVersion: String(room.hostVersion) }
      : {}),
    currentMatchId: room.currentMatchId ?? "",
    timeLimit: String(room.timeLimit),
    category: room.category,
  };
}

// TTL applied to the room Hash snapshot.
// Also used as the INCR/DECR scripts' fallback EXPIRE when the Hash key
// had already expired or had no TTL.
export const ROOM_CACHE_TTL_SECONDS = 3600;
export const ROOM_DETAILS_CACHE_TTL_SECONDS = 30;
export const ROOM_CODE_CACHE_TTL_SECONDS = 60;
export const PUBLIC_ROOMS_CACHE_TTL_SECONDS = 5;
export const ROOM_CACHE_GEN_TTL_SECONDS = 86_400;

export class RoomCacheStore {
  private readonly logger = new Logger(RoomCacheStore.name);

  constructor(private readonly redis: RedisService) {}

  private async evalScript(
    commandName: string,
    script: string,
    keys: string[],
    args: string[],
  ): Promise<unknown> {
    const client =
      typeof this.redis.getClient === "function"
        ? this.redis.getClient()
        : undefined;
    if (ensureRoomLuaCommand(client, commandName, script, keys.length)) {
      return client[commandName](...keys, ...args);
    }
    return this.redis.eval(script, keys, args);
  }

  private async readGuardedCache<T>(
    valueKey: string,
    genKey: string,
    label: string,
  ): Promise<CacheReadResult<T>> {
    try {
      const [raw, rawGen] = await this.redis.mget(valueKey, genKey);
      const generation = rawGen ?? "0";
      if (!raw) {
        return { status: "missing", generation };
      }
      const parsed = parseCachedJson<CacheEnvelope<T>>(raw);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.gen !== "string" ||
        !("data" in parsed)
      ) {
        return {
          status: "error",
          error: new Error(`Invalid cache envelope for ${label}`),
        };
      }
      if (parsed.gen !== generation) {
        return { status: "missing", generation };
      }
      return { status: "ok", value: parsed.data, generation };
    } catch (error) {
      this.logger.warn(
        `Failed to read ${label}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { status: "error", error };
    }
  }

  private async writeGuardedCache<T>(
    valueKey: string,
    genKey: string,
    data: T,
    expectedGeneration: string,
    ttlSeconds: number,
    label: string,
  ): Promise<boolean> {
    try {
      const envelope: CacheEnvelope<T> = { gen: expectedGeneration, data };
      const result = await this.evalScript(
        ROOM_LUA_COMMANDS.SET_IF_GEN_MATCHES,
        SET_IF_GEN_MATCHES_SCRIPT,
        [valueKey, genKey],
        [expectedGeneration, JSON.stringify(envelope), String(ttlSeconds)],
      );
      if (result !== 0 && result !== 1 && result !== "0" && result !== "1") {
        throw new Error(
          `Unexpected ${ROOM_LUA_COMMANDS.SET_IF_GEN_MATCHES} Lua reply for ${label}: ${String(result)}`,
        );
      }
      return Number(result) === 1;
    } catch (error) {
      this.logger.warn(
        `Failed to write ${label}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  private async invalidateGuardedCache(
    valueKey: string,
    genKey: string,
    label: string,
  ): Promise<boolean> {
    try {
      const result = await this.evalScript(
        ROOM_LUA_COMMANDS.INCR_GEN_AND_DEL,
        INCR_GEN_AND_DEL_SCRIPT,
        [valueKey, genKey],
        [String(ROOM_CACHE_GEN_TTL_SECONDS)],
      );
      const numeric =
        typeof result === "number"
          ? result
          : typeof result === "string" && /^\d+$/.test(result)
            ? Number(result)
            : Number.NaN;
      if (!Number.isSafeInteger(numeric) || numeric < 1) {
        throw new Error(
          `Unexpected ${ROOM_LUA_COMMANDS.INCR_GEN_AND_DEL} Lua reply for ${label}: ${String(result)}`,
        );
      }
      return true;
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate ${label}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  async getRoomDetails<T>(roomId: string): Promise<CacheReadResult<T>> {
    return this.readGuardedCache<T>(
      roomDetailsKey(roomId),
      roomDetailsGenKey(roomId),
      `room details cache for ${roomId}`,
    );
  }

  async setRoomDetails(
    roomId: string,
    room: unknown,
    expectedGeneration = "0",
  ): Promise<boolean> {
    return this.writeGuardedCache(
      roomDetailsKey(roomId),
      roomDetailsGenKey(roomId),
      room,
      expectedGeneration,
      ROOM_DETAILS_CACHE_TTL_SECONDS,
      `room details cache for ${roomId}`,
    );
  }

  async getRoomIdByCode(code: string): Promise<CacheReadResult<string>> {
    return this.readGuardedCache<string>(
      roomCodeIndexKey(code),
      roomCodeIndexGenKey(code),
      `room code index cache for ${code}`,
    );
  }

  async setRoomCodeIndex(
    code: string,
    roomId: string,
    expectedGeneration = "0",
  ): Promise<boolean> {
    return this.writeGuardedCache(
      roomCodeIndexKey(code),
      roomCodeIndexGenKey(code),
      roomId,
      expectedGeneration,
      ROOM_CODE_CACHE_TTL_SECONDS,
      `room code index cache for ${code}`,
    );
  }

  async invalidateRoomDetails(roomId: string, code?: string): Promise<boolean> {
    const deletes: Promise<boolean>[] = [
      this.invalidateGuardedCache(
        roomDetailsKey(roomId),
        roomDetailsGenKey(roomId),
        `room details cache for ${roomId}`,
      ),
    ];
    if (code) {
      deletes.push(this.invalidateRoomCodeIndex(code));
    }
    const results = await Promise.all(deletes);
    return results.every(Boolean);
  }

  async invalidateRoomCodeIndex(code: string): Promise<boolean> {
    return this.invalidateGuardedCache(
      roomCodeIndexKey(code),
      roomCodeIndexGenKey(code),
      `room code index cache for ${code}`,
    );
  }

  async getPublicRooms<T>(): Promise<CacheReadResult<T>> {
    return this.readGuardedCache<T>(
      PUBLIC_ROOMS_CACHE_KEY,
      PUBLIC_ROOMS_CACHE_GEN_KEY,
      "public rooms cache",
    );
  }

  async setPublicRooms(
    rooms: unknown[],
    expectedGeneration = "0",
  ): Promise<boolean> {
    return this.writeGuardedCache(
      PUBLIC_ROOMS_CACHE_KEY,
      PUBLIC_ROOMS_CACHE_GEN_KEY,
      rooms,
      expectedGeneration,
      PUBLIC_ROOMS_CACHE_TTL_SECONDS,
      "public rooms cache",
    );
  }

  async invalidatePublicRooms(): Promise<boolean> {
    return this.invalidateGuardedCache(
      PUBLIC_ROOMS_CACHE_KEY,
      PUBLIC_ROOMS_CACHE_GEN_KEY,
      "public rooms cache",
    );
  }

  async setSnapshot(room: RoomSnapshotInput, playerCount: number) {
    const key = roomSnapshotKey(room.id);
    const fields = {
      ...toRoomHashFields(room),
      playerCount: String(playerCount),
      snapshotGen: randomUUID(),
      countVer: "0",
      reconcileGen: "0",
      clampGen: "0",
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
    const args = [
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
    ];
    if (room.hostVersion !== undefined) {
      args.push(String(room.hostVersion));
    }
    await this.evalScript(
      ROOM_LUA_COMMANDS.SYNC_ROOM_STATE,
      SYNC_ROOM_STATE_SCRIPT,
      [roomSnapshotKey(room.id)],
      args,
    );
  }

  // Atomically decrements the room Hash's `playerCount` field and clamps
  // the result at 0. Returns the new (clamped) value, NaN if the Hash
  // has no initialized snapshot (delta recorded in `pendingDelta`), or -1
  // when `expectedBaseline` no longer matches the Redis snapshot metadata.
  // On Redis error, returns NaN by default for best-effort callers, or
  // rethrows when `throwOnError` is true so retryable cleanups keep pending state.
  async decrementPlayerCountClamped(
    roomId: string,
    by: number,
    options?: {
      throwOnError?: boolean;
      expectedBaseline?: SnapshotBaseline;
    },
  ): Promise<number> {
    try {
      const args = [
        String(by),
        String(ROOM_CACHE_TTL_SECONDS),
        options?.expectedBaseline
          ? options.expectedBaseline.exists
            ? "1"
            : "0"
          : "",
        options?.expectedBaseline?.snapshotGen ?? "",
        options?.expectedBaseline
          ? String(options.expectedBaseline.reconcileGen)
          : "",
        randomUUID(),
      ];
      const result = await this.evalScript(
        ROOM_LUA_COMMANDS.DECR_PLAYER_COUNT,
        DECR_PLAYER_COUNT_SCRIPT,
        [roomSnapshotKey(roomId)],
        args,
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

  async readSnapshotBaseline(roomId: string): Promise<SnapshotBaseline | null> {
    try {
      const raw = await this.redis.hgetall(roomSnapshotKey(roomId));
      if (!raw || !raw.id) {
        return { exists: false, snapshotGen: "", reconcileGen: 0 };
      }
      const reconcileGen = Number(raw.reconcileGen ?? "0");
      const clampGen = Number(raw.clampGen ?? "0");
      return {
        exists: true,
        snapshotGen: raw.snapshotGen ?? "",
        reconcileGen: Number.isFinite(reconcileGen) ? reconcileGen : 0,
        clampGen: Number.isFinite(clampGen) ? clampGen : 0,
      };
    } catch (error) {
      this.logger.warn(
        `Failed to read snapshot baseline for room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  // Returns null only when Redis confirms no initialized snapshot exists;
  // rethrows Redis errors so callers do not confuse a failed read with a
  // missing snapshot (e.g. skipping reconcile or clearing retry state).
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
      throw error;
    }
  }

  // Reconciles the cached Hash's `playerCount` to an authoritative DB count
  // only when a snapshot already exists and both its `snapshotGen` and
  // `countVer` still match `expected`. Distinguishes success from missing
  // snapshot or concurrent modification conflict.
  async readPendingDeltaForRebuild(
    roomId: string,
  ): Promise<MissingSnapshotBaseline | null> {
    const fence = (await this.redis.get(roomSnapshotFenceKey(roomId))) ?? "0";
    if (fence === DISBANDED_SNAPSHOT_FENCE) {
      return {
        exists: false,
        uninitGen: "",
        countVer: 0,
        pendingDelta: 0,
        fence,
      };
    }
    const raw = await this.redis.hgetall(roomSnapshotKey(roomId));
    if (!raw || Object.keys(raw).length === 0) {
      return {
        exists: false,
        uninitGen: "",
        countVer: 0,
        pendingDelta: 0,
        fence,
      };
    }
    if (raw.id) {
      return null;
    }
    const delta = Number(raw.pendingDelta);
    const countVer = Number(raw.countVer ?? "0");
    return {
      exists: true,
      uninitGen: raw.uninitGen ?? "",
      countVer: Number.isFinite(countVer) ? countVer : 0,
      pendingDelta: Number.isFinite(delta) ? delta : 0,
      fence,
    };
  }

  async invalidateSnapshot(
    roomId: string,
    options?: InvalidateSnapshotOptions,
  ): Promise<boolean> {
    const hasMinHostVersion =
      options?.minHostVersion !== undefined &&
      Number.isFinite(options.minHostVersion);
    const hasRequiredStatus =
      typeof options?.requiredStatus === "string" &&
      options.requiredStatus.length > 0;
    const args =
      hasMinHostVersion || hasRequiredStatus
        ? [
            String(ROOM_CACHE_TTL_SECONDS),
            hasMinHostVersion ? String(options!.minHostVersion) : "",
            hasRequiredStatus ? options!.requiredStatus! : "",
          ]
        : [String(ROOM_CACHE_TTL_SECONDS)];
    const result = await this.redis.eval(
      INVALIDATE_SNAPSHOT_SCRIPT,
      [roomSnapshotKey(roomId), roomSnapshotFenceKey(roomId)],
      args,
    );
    const numeric = Number(result);
    if (
      result === null ||
      result === undefined ||
      (numeric !== 0 && numeric !== 1)
    ) {
      throw new Error(
        `Unexpected invalidateSnapshot Lua reply for room ${roomId}: ${String(result)}`,
      );
    }
    return numeric === 1;
  }

  async tombstoneSnapshot(roomId: string): Promise<void> {
    await this.redis.eval(
      TOMBSTONE_SNAPSHOT_SCRIPT,
      [roomSnapshotKey(roomId), roomSnapshotFenceKey(roomId)],
      [String(ROOM_CACHE_TTL_SECONDS)],
    );
  }

  async rebuildMissingSnapshot(
    room: RoomSnapshotInput,
    playerCount: number,
    expected: MissingSnapshotBaseline,
  ): Promise<
    | { status: "rebuilt"; count: number }
    | { status: "conflict" }
    | { status: "disbanded" }
  > {
    const args = [
      room.id,
      room.code,
      room.status,
      room.hostId,
      room.currentMatchId ?? "",
      String(room.timeLimit),
      room.category,
      String(playerCount),
      String(ROOM_CACHE_TTL_SECONDS),
      String(expected.pendingDelta),
      randomUUID(),
      expected.exists ? "1" : "0",
      expected.uninitGen,
      String(expected.countVer),
      expected.fence ?? "0",
    ];
    if (room.hostVersion !== undefined) {
      args.push(String(room.hostVersion));
    }
    const result = await this.evalScript(
      ROOM_LUA_COMMANDS.REBUILD_MISSING_SNAPSHOT,
      REBUILD_MISSING_SNAPSHOT_SCRIPT,
      [roomSnapshotKey(room.id), roomSnapshotFenceKey(room.id)],
      args,
    );
    if (result === null || result === undefined) {
      return { status: "conflict" };
    }
    const numeric = Number(result);
    if (numeric === -2) {
      return { status: "disbanded" };
    }
    if (numeric === -1) {
      return { status: "conflict" };
    }
    return { status: "rebuilt", count: numeric };
  }

  async reconcilePlayerCount(
    roomId: string,
    playerCount: number,
    expected: { version: number; generation: string },
  ): Promise<
    | { status: "reconciled"; count: number }
    | { status: "no_snapshot" }
    | { status: "conflict" }
    | { status: "error" }
  > {
    try {
      const result = await this.evalScript(
        ROOM_LUA_COMMANDS.RECONCILE_PLAYER_COUNT,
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
      return { status: "error" };
    }
  }

  // Atomically increments the room Hash's `playerCount` field. If the Hash
  // has no initialized snapshot, records the delta in `pendingDelta` and
  // returns NaN. Returns -1 when `expectedBaseline` no longer matches the
  // Redis snapshot metadata. On Redis error, returns NaN by default, or
  // rethrows when `throwOnError` is true so callers can distinguish Redis
  // failures from the uninitialized `pendingDelta` path.
  async incrementPlayerCount(
    roomId: string,
    options?: {
      throwOnError?: boolean;
      expectedBaseline?: SnapshotBaseline;
    },
  ): Promise<number> {
    try {
      const args = [
        String(ROOM_CACHE_TTL_SECONDS),
        randomUUID(),
        options?.expectedBaseline
          ? options.expectedBaseline.exists
            ? "1"
            : "0"
          : "",
        options?.expectedBaseline?.snapshotGen ?? "",
        options?.expectedBaseline
          ? String(options.expectedBaseline.reconcileGen)
          : "",
        options?.expectedBaseline?.clampGen !== undefined
          ? String(options.expectedBaseline.clampGen)
          : "",
      ];
      const result = await this.evalScript(
        ROOM_LUA_COMMANDS.INCR_PLAYER_COUNT,
        INCR_PLAYER_COUNT_SCRIPT,
        [roomSnapshotKey(roomId)],
        args,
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
