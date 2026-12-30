import Redis from "ioredis";
import { luaEval } from "../redis/redis.core";
import { RedisService } from "../redis/redis.service";
import {
  RoomCacheStore,
  ROOM_CACHE_TTL_SECONDS,
  isDisbandedSnapshotBaseline,
  ROOM_DETAILS_CACHE_TTL_SECONDS,
  ROOM_CODE_CACHE_TTL_SECONDS,
  PUBLIC_ROOMS_CACHE_TTL_SECONDS,
  roomSnapshotKey,
  roomSnapshotFenceKey,
  roomPlayersKey,
  roomDetailsKey,
  roomDetailsGenKey,
  roomCodeIndexKey,
  roomCodeIndexGenKey,
  PUBLIC_ROOMS_CACHE_KEY,
  PUBLIC_ROOMS_CACHE_GEN_KEY,
  ROOM_CACHE_GEN_TTL_SECONDS,
} from "./room-cache.store";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRedis(): RedisService {
  return {
    hget: vi.fn().mockResolvedValue(null),
    hgetall: vi.fn().mockResolvedValue({}),
    hset: vi.fn().mockResolvedValue(undefined),
    hsetnx: vi.fn().mockResolvedValue(true),
    hincrby: vi.fn().mockResolvedValue(1),
    hdel: vi.fn().mockResolvedValue(0),
    setJSON: vi.fn(),
    getJSON: vi.fn(),
    get: vi.fn().mockResolvedValue(null),
    mget: vi.fn().mockResolvedValue([null, null]),
    set: vi.fn(),
    setIfAbsent: vi.fn().mockResolvedValue(true),
    del: vi.fn().mockResolvedValue(1),
    eval: vi.fn().mockResolvedValue(0),
    sadd: vi.fn(),
    srem: vi.fn(),
    smembers: vi.fn().mockResolvedValue([]),
    exists: vi.fn(),
    incr: vi.fn(),
    getClient: vi.fn(),
  } as unknown as RedisService;
}

const baseRoom = {
  id: "r1",
  code: "ABC123",
  status: "WAITING",
  hostId: "u1",
  currentMatchId: null as string | null,
  timeLimit: 30,
  category: "SCIENCE",
};

// ---------------------------------------------------------------------------
// Key builder exports
// ---------------------------------------------------------------------------

describe("key builders", () => {
  it("roomSnapshotKey returns the expected format", () => {
    expect(roomSnapshotKey("r1")).toBe("room:r1");
  });

  it("roomSnapshotFenceKey returns the expected format", () => {
    expect(roomSnapshotFenceKey("r1")).toBe("room:r1:snapshot-fence");
  });

  it("roomPlayersKey returns the expected format", () => {
    expect(roomPlayersKey("r1")).toBe("room:r1:players");
  });
});

// ---------------------------------------------------------------------------
// RoomCacheStore
// ---------------------------------------------------------------------------

describe("RoomCacheStore", () => {
  let redis: RedisService;
  let store: RoomCacheStore;

  beforeEach(() => {
    redis = makeRedis();
    store = new RoomCacheStore(redis);
  });

  // -------------------------------------------------------------------------
  // setSnapshot
  // -------------------------------------------------------------------------

  describe("setSnapshot", () => {
    it("writes a Redis Hash snapshot with stringified fields and TTL", async () => {
      await store.setSnapshot(baseRoom, 5);

      expect(redis.hset).toHaveBeenCalledWith(
        "room:r1",
        {
          id: "r1",
          code: "ABC123",
          status: "WAITING",
          hostId: "u1",
          playerCount: "5",
          currentMatchId: "",
          timeLimit: "30",
          category: "SCIENCE",
          snapshotGen: expect.any(String),
          countVer: "0",
          reconcileGen: "0",
          clampGen: "0",
        },
        ROOM_CACHE_TTL_SECONDS,
      );
    });

    it("serialises a non-null currentMatchId", async () => {
      await store.setSnapshot({ ...baseRoom, currentMatchId: "m1" }, 2);

      expect(redis.hset).toHaveBeenCalledWith(
        "room:r1",
        expect.objectContaining({
          currentMatchId: "m1",
          playerCount: "2",
        }),
        ROOM_CACHE_TTL_SECONDS,
      );
    });
  });

  // -------------------------------------------------------------------------
  // getSnapshot
  // -------------------------------------------------------------------------

  describe("getSnapshot", () => {
    it("returns null when the Hash does not exist", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});

      await expect(store.getSnapshot("r1")).resolves.toBeNull();
      expect(redis.hgetall).toHaveBeenCalledWith("room:r1");
    });

    it("returns null when the Hash lacks room metadata (e.g. post-eviction pendingDelta residue)", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({ pendingDelta: "1" });

      await expect(store.getSnapshot("r1")).resolves.toBeNull();
    });

    it("parses Hash string fields back into a typed RoomSnapshot", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        code: "ABC123",
        status: "WAITING",
        hostId: "u1",
        playerCount: "5",
        currentMatchId: "",
        timeLimit: "30",
        category: "SCIENCE",
      });

      await expect(store.getSnapshot("r1")).resolves.toEqual({
        id: "r1",
        code: "ABC123",
        status: "WAITING",
        hostId: "u1",
        playerCount: 5,
        currentMatchId: null,
        timeLimit: 30,
        category: "SCIENCE",
      });
    });

    it("preserves a non-empty currentMatchId", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        code: "ABC123",
        status: "IN_GAME",
        hostId: "u1",
        playerCount: "10",
        currentMatchId: "m1",
        timeLimit: "15",
        category: "ALL",
      });

      await expect(store.getSnapshot("r1")).resolves.toEqual({
        id: "r1",
        code: "ABC123",
        status: "IN_GAME",
        hostId: "u1",
        playerCount: 10,
        currentMatchId: "m1",
        timeLimit: 15,
        category: "ALL",
      });
    });
  });

  // -------------------------------------------------------------------------
  // readPendingDeltaIfUninitialized
  // -------------------------------------------------------------------------

  describe("readPendingDeltaIfUninitialized", () => {
    it("returns 0 when the Hash is missing or already initialized with id", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});
      await expect(store.readPendingDeltaIfUninitialized("r1")).resolves.toBe(
        0,
      );

      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        playerCount: "4",
        pendingDelta: "2",
      });
      await expect(store.readPendingDeltaIfUninitialized("r1")).resolves.toBe(
        0,
      );
    });

    it("returns pendingDelta when the Hash is uninitialized (no id field)", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({ pendingDelta: "2" });
      await expect(store.readPendingDeltaIfUninitialized("r1")).resolves.toBe(
        2,
      );

      vi.mocked(redis.hgetall).mockResolvedValueOnce({ pendingDelta: "-1" });
      await expect(store.readPendingDeltaIfUninitialized("r1")).resolves.toBe(
        -1,
      );
    });

    it("returns 0 on non-finite pendingDelta or Redis error", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({ pendingDelta: "NaN" });
      await expect(store.readPendingDeltaIfUninitialized("r1")).resolves.toBe(
        0,
      );

      vi.mocked(redis.hgetall).mockRejectedValueOnce(new Error("Redis down"));
      await expect(store.readPendingDeltaIfUninitialized("r1")).resolves.toBe(
        0,
      );
    });
  });

  // -------------------------------------------------------------------------
  // syncRoomState
  // -------------------------------------------------------------------------

  describe("syncRoomState", () => {
    const roomWithPlayers = {
      ...baseRoom,
      players: [{ userId: "u1" }, { userId: "u2" }],
    };

    it("runs atomic script distinguishing full Hash vs pendingDelta baseline recovery", async () => {
      await store.syncRoomState(roomWithPlayers, 1);

      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r1"],
        [
          "r1",
          "ABC123",
          "WAITING",
          "u1",
          "",
          "30",
          "SCIENCE",
          "2",
          String(ROOM_CACHE_TTL_SECONDS),
          "1",
          expect.any(String),
        ],
      );
      const [script] = vi.mocked(redis.eval).mock.calls[0];
      expect(script).toContain("if delta ~= consumed then");
      expect(script).not.toContain("(delta - consumed)");
      expect(script).toContain("redis.call('type', KEYS[1]).ok");
      expect(script).toContain(
        "redis.call('hset', KEYS[1], 'reconcileGen', '0')",
      );
      expect(script).toContain("redis.call('hset', KEYS[1], 'clampGen', '0')");
    });

    it("deletes legacy non-Hash keys on WRONGTYPE in setSnapshot and getSnapshot", async () => {
      vi.mocked(redis.hset)
        .mockRejectedValueOnce(
          new Error("WRONGTYPE Operation against a key holding the wrong kind"),
        )
        .mockResolvedValueOnce(undefined);
      await store.setSnapshot(baseRoom, 3);
      expect(redis.del).toHaveBeenCalledWith("room:r1");
      expect(redis.hset).toHaveBeenCalledTimes(2);

      vi.mocked(redis.hgetall).mockRejectedValueOnce(
        new Error("WRONGTYPE Operation against a key holding the wrong kind"),
      );
      await expect(store.getSnapshot("r1")).resolves.toBeNull();
      expect(redis.del).toHaveBeenCalledTimes(2);
    });

    it("rethrows non-WRONGTYPE errors in setSnapshot and getSnapshot", async () => {
      const boom = new Error("Redis unavailable");
      vi.mocked(redis.hset).mockRejectedValueOnce(boom);
      await expect(store.setSnapshot(baseRoom, 3)).rejects.toThrow(boom);

      vi.mocked(redis.hgetall).mockRejectedValueOnce(boom);
      await expect(store.getSnapshot("r1")).rejects.toThrow(boom);
    });

    it("deletes legacy non-Hash key on WRONGTYPE in readPendingDeltaIfUninitialized", async () => {
      vi.mocked(redis.hgetall).mockRejectedValueOnce(
        new Error("WRONGTYPE Operation against a key holding the wrong kind"),
      );
      await expect(store.readPendingDeltaIfUninitialized("r1")).resolves.toBe(
        0,
      );
      expect(redis.del).toHaveBeenCalledWith("room:r1");
    });

    it("passes non-null currentMatchId, empty players count, and default consumedDelta=0", async () => {
      await store.syncRoomState({
        ...baseRoom,
        status: "IN_GAME",
        currentMatchId: "m9",
        players: [],
      });

      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("hexists"),
        ["room:r1"],
        [
          "r1",
          "ABC123",
          "IN_GAME",
          "u1",
          "m9",
          "30",
          "SCIENCE",
          "0",
          String(ROOM_CACHE_TTL_SECONDS),
          "0",
          expect.any(String),
        ],
      );
    });
  });

  // -------------------------------------------------------------------------
  // decrementPlayerCountClamped
  // -------------------------------------------------------------------------

  describe("decrementPlayerCountClamped", () => {
    it("returns the Lua script result cast to a number", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(4);

      const result = await store.decrementPlayerCountClamped("r1", 1);

      expect(result).toBe(4);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("pendingDelta"),
        ["room:r1"],
        ["1", String(ROOM_CACHE_TTL_SECONDS), "", "", "", expect.any(String)],
      );
    });

    it("returns NaN when the Lua script returns nil (uninitialized post-eviction delta path)", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(null);

      const result = await store.decrementPlayerCountClamped("r1", 1);

      expect(Number.isNaN(result)).toBe(true);
    });

    it("passes the correct `by` decrement argument", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(3);

      await store.decrementPlayerCountClamped("r1", 2);

      expect(redis.eval).toHaveBeenCalledWith(
        expect.any(String),
        ["room:r1"],
        ["2", String(ROOM_CACHE_TTL_SECONDS), "", "", "", expect.any(String)],
      );
    });

    it("returns NaN and does not throw when Redis errors (Error instance)", async () => {
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("timeout"));

      const result = await store.decrementPlayerCountClamped("r1", 1);

      expect(Number.isNaN(result)).toBe(true);
    });

    it("returns NaN and does not throw when Redis errors (non-Error rejection)", async () => {
      vi.mocked(redis.eval).mockRejectedValueOnce("connection refused");

      const result = await store.decrementPlayerCountClamped("r1", 1);

      expect(Number.isNaN(result)).toBe(true);
    });

    it("rethrows on Redis error when throwOnError is true", async () => {
      const err = new Error("redis eval failed");
      vi.mocked(redis.eval).mockRejectedValueOnce(err);

      await expect(
        store.decrementPlayerCountClamped("r1", 1, { throwOnError: true }),
      ).rejects.toThrow(err);
    });

    it("still returns NaN without throwing on nil Lua result when throwOnError is true", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(null);

      const result = await store.decrementPlayerCountClamped("r1", 1, {
        throwOnError: true,
      });

      expect(Number.isNaN(result)).toBe(true);
    });

    it("passes shared baseline args and returns -1 on cross-instance conflict", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(-1);

      const result = await store.decrementPlayerCountClamped("r1", 1, {
        throwOnError: true,
        expectedBaseline: {
          exists: true,
          snapshotGen: "gen-1",
          reconcileGen: 2,
        },
      });

      expect(result).toBe(-1);
      const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0];
      expect(script).toContain("curReconcileGen ~= expectedReconcileGen");
      expect(script).toContain("if v < 0 then");
      expect(script).toContain("redis.call('hincrby', KEYS[1], 'clampGen', 1)");
      expect(keys).toEqual(["room:r1"]);
      expect(args).toEqual([
        "1",
        String(ROOM_CACHE_TTL_SECONDS),
        "1",
        "gen-1",
        "2",
        expect.any(String),
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // readSnapshotBaseline & reconcilePlayerCount
  // -------------------------------------------------------------------------

  describe("readSnapshotBaseline", () => {
    it("returns exists=false when snapshot is absent or uninitialized", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});
      await expect(store.readSnapshotBaseline("r1")).resolves.toEqual({
        exists: false,
        snapshotGen: "",
        reconcileGen: 0,
      });

      vi.mocked(redis.hgetall).mockResolvedValueOnce({ pendingDelta: "1" });
      await expect(store.readSnapshotBaseline("r1")).resolves.toEqual({
        exists: false,
        snapshotGen: "",
        reconcileGen: 0,
      });
    });

    it("returns snapshotGen, reconcileGen, and clampGen when snapshot exists", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        snapshotGen: "gen-abc",
        reconcileGen: "4",
        clampGen: "2",
      });
      await expect(store.readSnapshotBaseline("r1")).resolves.toEqual({
        exists: true,
        snapshotGen: "gen-abc",
        reconcileGen: 4,
        clampGen: 2,
      });
    });

    it("returns null on Redis errors (including WRONGTYPE) without deleting the key", async () => {
      vi.mocked(redis.hgetall).mockRejectedValueOnce(new Error("timeout"));
      await expect(store.readSnapshotBaseline("r1")).resolves.toBeNull();
      expect(redis.del).not.toHaveBeenCalled();

      vi.mocked(redis.hgetall).mockRejectedValueOnce(
        new Error("WRONGTYPE Operation against a key holding the wrong kind"),
      );
      await expect(store.readSnapshotBaseline("r1")).resolves.toBeNull();
      expect(redis.del).not.toHaveBeenCalled();
    });
  });

  describe("readCountVersion", () => {
    it("returns null only when snapshot is absent or uninitialized", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});
      await expect(store.readCountVersion("r1")).resolves.toBeNull();

      vi.mocked(redis.hgetall).mockResolvedValueOnce({ pendingDelta: "1" });
      await expect(store.readCountVersion("r1")).resolves.toBeNull();
    });

    it("returns parsed version and generation when snapshot exists", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        countVer: "7",
        snapshotGen: "gen-xyz",
      });
      await expect(store.readCountVersion("r1")).resolves.toEqual({
        version: 7,
        generation: "gen-xyz",
      });
    });

    it("rethrows transient Redis errors without deleting the key", async () => {
      const err = new Error("redis read timeout");
      vi.mocked(redis.hgetall).mockRejectedValueOnce(err);

      await expect(store.readCountVersion("r1")).rejects.toThrow(err);
      expect(redis.del).not.toHaveBeenCalled();
    });

    it("deletes legacy non-hash key and still rethrows on WRONGTYPE", async () => {
      const wrongType = new Error(
        "WRONGTYPE Operation against a key holding the wrong kind",
      );
      vi.mocked(redis.hgetall).mockRejectedValueOnce(wrongType);

      await expect(store.readCountVersion("r1")).rejects.toThrow(wrongType);
      expect(redis.del).toHaveBeenCalledWith("room:r1");
    });
  });

  describe("reconcilePlayerCount", () => {
    it("increments reconcileGen in the Lua script when reconciling", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(3);

      const res = await store.reconcilePlayerCount("r1", 3, {
        version: 5,
        generation: "gen-1",
      });

      expect(res).toEqual({ status: "reconciled", count: 3 });
      const [script] = vi.mocked(redis.eval).mock.calls[0];
      expect(script).toContain(
        "redis.call('hincrby', KEYS[1], 'reconcileGen', 1)",
      );
    });
  });

  describe("readPendingDeltaForRebuild & rebuildMissingSnapshot", () => {
    it("reads full uninitialized baseline with fence, handles disbanded tombstone, returns null if snapshot reappeared, and rethrows Redis errors (including WRONGTYPE) without deleting", async () => {
      vi.mocked(redis.get).mockResolvedValueOnce(null);
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});
      await expect(store.readPendingDeltaForRebuild("r1")).resolves.toEqual({
        exists: false,
        uninitGen: "",
        countVer: 0,
        pendingDelta: 0,
        fence: "0",
      });

      vi.mocked(redis.get).mockResolvedValueOnce("2");
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        pendingDelta: "-2",
        countVer: "5",
        uninitGen: "uninit-1",
      });
      await expect(store.readPendingDeltaForRebuild("r1")).resolves.toEqual({
        exists: true,
        uninitGen: "uninit-1",
        countVer: 5,
        pendingDelta: -2,
        fence: "2",
      });

      vi.mocked(redis.get).mockResolvedValueOnce("disbanded");
      const disbanded = await store.readPendingDeltaForRebuild("r1");
      expect(disbanded).toEqual({
        exists: false,
        uninitGen: "",
        countVer: 0,
        pendingDelta: 0,
        fence: "disbanded",
      });
      expect(isDisbandedSnapshotBaseline(disbanded!)).toBe(true);

      vi.mocked(redis.get).mockResolvedValueOnce("0");
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        pendingDelta: "1",
      });
      await expect(store.readPendingDeltaForRebuild("r1")).resolves.toBeNull();

      const fenceBoom = new Error("Redis fence read failed");
      vi.mocked(redis.get).mockRejectedValueOnce(fenceBoom);
      await expect(store.readPendingDeltaForRebuild("r1")).rejects.toThrow(
        fenceBoom,
      );

      const boom = new Error("Redis unavailable");
      vi.mocked(redis.get).mockResolvedValueOnce("0");
      vi.mocked(redis.hgetall).mockRejectedValueOnce(boom);
      await expect(store.readPendingDeltaForRebuild("r1")).rejects.toThrow(
        boom,
      );

      const wrongType = new Error(
        "WRONGTYPE Operation against a key holding the wrong kind",
      );
      vi.mocked(redis.get).mockResolvedValueOnce("0");
      vi.mocked(redis.hgetall).mockRejectedValueOnce(wrongType);
      await expect(store.readPendingDeltaForRebuild("r1")).rejects.toThrow(
        wrongType,
      );
      expect(redis.del).not.toHaveBeenCalled();
    });

    it("atomically invalidates and tombstones snapshots using the lifecycle fence key", async () => {
      await store.invalidateSnapshot("r1");
      const [invScript, invKeys, invArgs] = vi.mocked(redis.eval).mock.calls[0];
      expect(invScript).toContain("redis.call('del', KEYS[1])");
      expect(invScript).toContain(
        "if redis.call('get', KEYS[2]) ~= 'disbanded'",
      );
      expect(invScript).toContain("redis.call('incr', KEYS[2])");
      expect(invScript).toContain(
        "redis.call('expire', KEYS[2], tonumber(ARGV[1]))",
      );
      expect(invKeys).toEqual(["room:r1", "room:r1:snapshot-fence"]);
      expect(invArgs).toEqual([String(ROOM_CACHE_TTL_SECONDS)]);

      await store.tombstoneSnapshot("r1");
      const [tombScript, tombKeys, tombArgs] = vi.mocked(redis.eval).mock
        .calls[1];
      expect(tombScript).toContain("redis.call('del', KEYS[1])");
      expect(tombScript).toContain(
        "redis.call('set', KEYS[2], 'disbanded', 'EX', tonumber(ARGV[1]))",
      );
      expect(tombKeys).toEqual(["room:r1", "room:r1:snapshot-fence"]);
      expect(tombArgs).toEqual([String(ROOM_CACHE_TTL_SECONDS)]);
    });

    it("passes minHostVersion and requiredStatus to invalidateSnapshot, returns false when satisfied, and throws on unexpected Lua replies", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(0);
      await expect(
        store.invalidateSnapshot("r1", { minHostVersion: 2 }),
      ).resolves.toBe(false);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("minHostVersion"),
        ["room:r1", "room:r1:snapshot-fence"],
        [String(ROOM_CACHE_TTL_SECONDS), "2", ""],
      );

      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      await expect(
        store.invalidateSnapshot("r1", { requiredStatus: "FINISHED" }),
      ).resolves.toBe(true);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("requiredStatus"),
        ["room:r1", "room:r1:snapshot-fence"],
        [String(ROOM_CACHE_TTL_SECONDS), "", "FINISHED"],
      );

      vi.mocked(redis.eval).mockResolvedValueOnce(null);
      await expect(store.invalidateSnapshot("r1")).rejects.toThrow(
        "Unexpected invalidateSnapshot Lua reply",
      );

      vi.mocked(redis.eval).mockResolvedValueOnce(2);
      await expect(store.invalidateSnapshot("r1")).rejects.toThrow(
        "Unexpected invalidateSnapshot Lua reply",
      );
    });

    it("atomically rebuilds a missing snapshot only when fence, existence, uninitGen, countVer, and pendingDelta all match (without legacy key dropping)", async () => {
      const baseline = {
        exists: true,
        uninitGen: "uninit-1",
        countVer: 3,
        pendingDelta: -1,
        fence: "4",
      };
      vi.mocked(redis.eval).mockResolvedValueOnce(2);

      const res = await store.rebuildMissingSnapshot(baseRoom, 2, baseline);

      expect(res).toEqual({ status: "rebuilt", count: 2 });
      const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0];
      expect(script).not.toContain("redis.call('type', KEYS[1]).ok");
      expect(script).toContain("if curFence == 'disbanded' then");
      expect(script).toContain("if curFence ~= expectedFence then");
      expect(script).toContain("if redis.call('hexists', KEYS[1], 'id') == 1");
      expect(script).toContain("if curExists ~= expectedExists then");
      expect(script).toContain("if curUninitGen ~= expectedUninitGen then");
      expect(script).toContain("if curVer ~= expectedVer then");
      expect(script).toContain("if delta ~= consumed then");
      expect(script).toContain(
        "redis.call('hdel', KEYS[1], 'pendingDelta', 'uninitGen')",
      );
      expect(script).toContain("'clampGen', '0'");
      expect(keys).toEqual(["room:r1", "room:r1:snapshot-fence"]);
      expect(args).toEqual([
        "r1",
        "ABC123",
        "WAITING",
        "u1",
        "",
        "30",
        "SCIENCE",
        "2",
        String(ROOM_CACHE_TTL_SECONDS),
        "-1",
        expect.any(String),
        "1",
        "uninit-1",
        "3",
        "4",
      ]);

      vi.mocked(redis.eval).mockResolvedValueOnce(-1);
      await expect(
        store.rebuildMissingSnapshot(baseRoom, 2, baseline),
      ).resolves.toEqual({ status: "conflict" });

      vi.mocked(redis.eval).mockResolvedValueOnce(-2);
      await expect(
        store.rebuildMissingSnapshot(baseRoom, 2, baseline),
      ).resolves.toEqual({ status: "disbanded" });
    });
  });

  // -------------------------------------------------------------------------
  // incrementPlayerCount
  // -------------------------------------------------------------------------

  describe("incrementPlayerCount", () => {
    it("returns the Lua script result cast to a number", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(5);

      const result = await store.incrementPlayerCount("r1");

      expect(result).toBe(5);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("hincrby"),
        ["room:r1"],
        [String(ROOM_CACHE_TTL_SECONDS), expect.any(String), "", "", "", ""],
      );
    });

    it("returns NaN when the Lua script returns nil (uninitialized post-eviction delta path)", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(null);

      const result = await store.incrementPlayerCount("r1");

      expect(Number.isNaN(result)).toBe(true);
    });

    it("passes ROOM_CACHE_TTL_SECONDS as the fallback TTL argument", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(1);

      await store.incrementPlayerCount("r1");

      expect(redis.eval).toHaveBeenCalledWith(
        expect.any(String),
        ["room:r1"],
        [String(ROOM_CACHE_TTL_SECONDS), expect.any(String), "", "", "", ""],
      );
    });

    it("returns NaN and does not throw when Redis errors (Error instance)", async () => {
      vi.mocked(redis.eval).mockRejectedValueOnce(
        new Error("Redis ECONNRESET"),
      );

      const result = await store.incrementPlayerCount("r1");

      expect(Number.isNaN(result)).toBe(true);
    });

    it("returns NaN and does not throw when Redis errors (non-Error rejection)", async () => {
      vi.mocked(redis.eval).mockRejectedValueOnce(42);

      const result = await store.incrementPlayerCount("r1");

      expect(Number.isNaN(result)).toBe(true);
    });

    it("rethrows on Redis error when throwOnError is true", async () => {
      const err = new Error("redis incr failed");
      vi.mocked(redis.eval).mockRejectedValueOnce(err);

      await expect(
        store.incrementPlayerCount("r1", { throwOnError: true }),
      ).rejects.toThrow(err);
    });

    it("passes expectedBaseline fencing args (using clampGen, not countVer) and returns -1 on conflict", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(-1);

      const result = await store.incrementPlayerCount("r1", {
        throwOnError: true,
        expectedBaseline: {
          exists: true,
          snapshotGen: "gen-1",
          reconcileGen: 2,
          clampGen: 7,
        },
      });

      expect(result).toBe(-1);
      const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0];
      expect(script).toContain("reconcileGen");
      expect(script).toContain("curClampGen ~= expectedClampGen");
      expect(script).not.toContain("curVer ~= expectedVer");
      expect(keys).toEqual(["room:r1"]);
      expect(args).toEqual([
        String(ROOM_CACHE_TTL_SECONDS),
        expect.any(String),
        "1",
        "gen-1",
        "2",
        "7",
      ]);
    });
  });

  describe("rebuildMissingSnapshot & reconcilePlayerCount edge replies", () => {
    it("returns conflict when rebuildMissingSnapshot Lua returns null or undefined", async () => {
      const expected = {
        exists: false,
        uninitGen: "u-1",
        countVer: 0,
        pendingDelta: 0,
        fence: "0",
      };
      vi.mocked(redis.eval).mockResolvedValueOnce(null);
      await expect(
        store.rebuildMissingSnapshot(baseRoom, 2, expected),
      ).resolves.toEqual({ status: "conflict" });

      vi.mocked(redis.eval).mockResolvedValueOnce(undefined);
      await expect(
        store.rebuildMissingSnapshot(baseRoom, 2, expected),
      ).resolves.toEqual({ status: "conflict" });
    });

    it("returns no_snapshot when reconcilePlayerCount Lua returns null or undefined", async () => {
      const expected = { version: 3, generation: "gen-1" };
      vi.mocked(redis.eval).mockResolvedValueOnce(null);
      await expect(
        store.reconcilePlayerCount("r1", 4, expected),
      ).resolves.toEqual({ status: "no_snapshot" });

      vi.mocked(redis.eval).mockResolvedValueOnce(undefined);
      await expect(
        store.reconcilePlayerCount("r1", 4, expected),
      ).resolves.toEqual({ status: "no_snapshot" });
    });

    it("returns conflict when reconcilePlayerCount Lua returns -1", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(-1);
      await expect(
        store.reconcilePlayerCount("r1", 4, {
          version: 3,
          generation: "gen-1",
        }),
      ).resolves.toEqual({ status: "conflict" });
    });

    it("logs error and returns error status when reconcilePlayerCount Lua throws", async () => {
      const errorSpy = vi
        .spyOn((store as any).logger, "error")
        .mockImplementation(() => {});
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("eval failed"));

      await expect(
        store.reconcilePlayerCount("r1", 4, {
          version: 3,
          generation: "gen-1",
        }),
      ).resolves.toEqual({ status: "error" });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to reconcile cached player count for room r1: eval failed",
        ),
      );
      errorSpy.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // defineCommand / EVALSHA registration + fallback
  // -------------------------------------------------------------------------

  describe("defineCommand / EVALSHA", () => {
    it("registers Lua commands once per client via defineCommand and invokes them directly", async () => {
      const cmdFn = vi.fn().mockResolvedValue(7);
      const mockClient: Record<string, unknown> = {
        defineCommand: vi.fn((name: string) => {
          mockClient[name] = cmdFn;
        }),
      };
      vi.mocked(redis.getClient).mockReturnValue(mockClient as any);

      const first = await store.incrementPlayerCount("r1");
      const second = await store.incrementPlayerCount("r2");

      expect(first).toBe(7);
      expect(second).toBe(7);
      expect(mockClient.defineCommand).toHaveBeenCalledTimes(1);
      expect(mockClient.defineCommand).toHaveBeenCalledWith(
        "roomCacheIncrPlayerCount",
        expect.objectContaining({
          numberOfKeys: 1,
          lua: expect.stringContaining("hincrby"),
        }),
      );
      expect(cmdFn).toHaveBeenCalledTimes(2);
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it("falls back to redis.eval when defineCommand does not attach the command method", async () => {
      const mockClient = {
        defineCommand: vi.fn(),
      };
      vi.mocked(redis.getClient).mockReturnValue(mockClient as any);
      vi.mocked(redis.eval).mockResolvedValueOnce(3);

      const result = await store.incrementPlayerCount("r1");

      expect(result).toBe(3);
      expect(mockClient.defineCommand).toHaveBeenCalledTimes(1);
      expect(redis.eval).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Read-through room details / code index / public rooms cache
  // -------------------------------------------------------------------------

  describe("room details & public rooms cache", () => {
    it("serializes and revives Date fields for guarded getRoomDetails/setRoomDetails", async () => {
      const createdAt = new Date("2026-12-25T10:00:00.000Z");
      const joinedAt = new Date("2026-12-25T10:01:00.000Z");
      const room = {
        ...baseRoom,
        createdAt,
        players: [{ userId: "u1", joinedAt }],
      };

      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      await expect(store.setRoomDetails("r1", room, "3")).resolves.toBe(true);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("curGen ~= ARGV[1]"),
        [roomDetailsKey("r1"), roomDetailsGenKey("r1")],
        [
          "3",
          JSON.stringify({ gen: "3", data: room }),
          String(ROOM_DETAILS_CACHE_TTL_SECONDS),
        ],
      );

      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      await expect(store.setRoomCodeIndex("ABC123", "r1", "2")).resolves.toBe(
        true,
      );
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("curGen ~= ARGV[1]"),
        [roomCodeIndexKey("ABC123"), roomCodeIndexGenKey("ABC123")],
        [
          "2",
          JSON.stringify({ gen: "2", data: "r1" }),
          String(ROOM_CODE_CACHE_TTL_SECONDS),
        ],
      );

      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({ gen: "3", data: room }),
        "3",
      ]);
      const parsed = await store.getRoomDetails<typeof room>("r1");
      expect(parsed.status).toBe("ok");
      if (parsed.status === "ok") {
        expect(parsed.generation).toBe("3");
        expect(parsed.value.createdAt).toBeInstanceOf(Date);
        expect(parsed.value.createdAt.toISOString()).toBe(
          createdAt.toISOString(),
        );
        expect(parsed.value.players[0].joinedAt).toBeInstanceOf(Date);
        expect(parsed.value.players[0].joinedAt.toISOString()).toBe(
          joinedAt.toISOString(),
        );
      }
    });

    it("treats mismatched generation as cache miss on read", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({ gen: "1", data: baseRoom }),
        "2",
      ]);
      await expect(store.getRoomDetails("r1")).resolves.toEqual({
        status: "missing",
        generation: "2",
      });
    });

    it("returns discriminated ERROR on corrupt JSON, invalid envelope, or Redis error in getRoomDetails", async () => {
      vi.mocked(redis.mget).mockResolvedValueOnce(["{not-json", "1"]);
      await expect(store.getRoomDetails("r1")).resolves.toMatchObject({
        status: "error",
      });

      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({ wrong: true }),
        "1",
      ]);
      await expect(store.getRoomDetails("r1")).resolves.toMatchObject({
        status: "error",
      });

      vi.mocked(redis.mget).mockRejectedValueOnce(new Error("Redis down"));
      await expect(store.getRoomDetails("r1")).resolves.toMatchObject({
        status: "error",
      });
    });

    it("returns false and warns when writeGuardedCache fails on Redis error or getClient is absent", async () => {
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("write boom"));
      await expect(store.setRoomDetails("r1", baseRoom, "1")).resolves.toBe(
        false,
      );

      const noGetClientRedis = {
        eval: vi.fn().mockResolvedValueOnce(1),
      } as unknown as RedisService;
      const fallbackStore = new RoomCacheStore(noGetClientRedis);
      await expect(
        fallbackStore.setRoomDetails("r1", baseRoom, "1"),
      ).resolves.toBe(true);
      expect(noGetClientRedis.eval).toHaveBeenCalledTimes(1);
    });

    it("invalidates room details and optional code index by incrementing generation and deleting key", async () => {
      vi.mocked(redis.eval).mockResolvedValue(2);
      await store.invalidateRoomDetails("r1", "ABC123");
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("INCR"),
        [roomDetailsKey("r1"), roomDetailsGenKey("r1")],
        [String(ROOM_CACHE_GEN_TTL_SECONDS)],
      );
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("INCR"),
        [roomCodeIndexKey("ABC123"), roomCodeIndexGenKey("ABC123")],
        [String(ROOM_CACHE_GEN_TTL_SECONDS)],
      );
    });

    it("caches, revives dates, and invalidates public rooms list with generation guard", async () => {
      const createdAt = new Date("2026-12-25T12:00:00.000Z");
      const list = [{ id: "r1", createdAt }];

      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      await expect(store.setPublicRooms(list, "5")).resolves.toBe(true);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("curGen ~= ARGV[1]"),
        [PUBLIC_ROOMS_CACHE_KEY, PUBLIC_ROOMS_CACHE_GEN_KEY],
        [
          "5",
          JSON.stringify({ gen: "5", data: list }),
          String(PUBLIC_ROOMS_CACHE_TTL_SECONDS),
        ],
      );

      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({ gen: "5", data: list }),
        "5",
      ]);
      const cached = await store.getPublicRooms<typeof list>();
      expect(cached.status).toBe("ok");
      if (cached.status === "ok") {
        expect(cached.value[0].createdAt).toBeInstanceOf(Date);
      }

      await store.invalidatePublicRooms();
      expect(redis.eval).toHaveBeenCalledWith(
        expect.stringContaining("INCR"),
        [PUBLIC_ROOMS_CACHE_KEY, PUBLIC_ROOMS_CACHE_GEN_KEY],
        [String(ROOM_CACHE_GEN_TTL_SECONDS)],
      );
    });

    it("handles defineCommand that does not attach a function by falling back to eval", async () => {
      const brokenClient: any = {
        defineCommand: vi.fn(),
      };
      const localRedis = {
        getClient: () => brokenClient,
        eval: vi.fn().mockResolvedValueOnce(1),
      } as unknown as RedisService;
      const localStore = new RoomCacheStore(localRedis);

      await expect(
        localStore.setRoomDetails("r1", baseRoom, "0"),
      ).resolves.toBe(true);
      expect(brokenClient.defineCommand).toHaveBeenCalledTimes(1);
      expect(localRedis.eval).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["missing gen", { data: baseRoom }],
      ["missing data", { gen: "0" }],
      ["non-string gen", { gen: 123, data: baseRoom }],
    ])(
      "returns error for malformed guarded cache envelope (%s)",
      async (_label, envelope) => {
        vi.mocked(redis.mget).mockResolvedValueOnce([
          JSON.stringify(envelope),
          "0",
        ]);
        const result = await store.getRoomDetails("r1");
        expect(result.status).toBe("error");
      },
    );

    it("returns false when writeGuardedCache gets an unexpected Lua reply", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(42);
      await expect(store.setRoomDetails("r1", baseRoom, "0")).resolves.toBe(
        false,
      );
    });

    it("returns false when invalidateGuardedCache gets an unexpected reply or throws", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(0);
      await expect(store.invalidateRoomDetails("r1")).resolves.toBe(false);

      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("redis down"));
      await expect(store.invalidateRoomDetails("r1")).resolves.toBe(false);
    });

    it("forwards hostVersion in syncRoomState and clampGen in incrementPlayerCount", async () => {
      vi.mocked(redis.eval).mockResolvedValue(1);
      await store.syncRoomState(
        { ...baseRoom, hostVersion: 7, players: [] } as any,
        0,
      );
      expect(redis.eval).toHaveBeenNthCalledWith(
        1,
        expect.any(String),
        [roomSnapshotKey(baseRoom.id)],
        [
          baseRoom.id,
          baseRoom.code,
          baseRoom.status,
          baseRoom.hostId,
          baseRoom.currentMatchId ?? "",
          String(baseRoom.timeLimit),
          baseRoom.category,
          "0",
          String(ROOM_CACHE_TTL_SECONDS),
          "0",
          expect.any(String),
          "7",
        ],
      );

      await store.incrementPlayerCount(baseRoom.id, {
        expectedBaseline: {
          exists: true,
          snapshotGen: "g1",
          reconcileGen: 2,
          clampGen: 3,
        },
      });
      expect(redis.eval).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        [roomSnapshotKey(baseRoom.id)],
        [
          String(ROOM_CACHE_TTL_SECONDS),
          expect.any(String),
          "1",
          "g1",
          "2",
          "3",
        ],
      );
    });

    it("returns conflict when rebuildMissingSnapshot receives null reply", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(null);
      await expect(
        store.rebuildMissingSnapshot(baseRoom, 2, {
          exists: false,
          uninitGen: "",
          countVer: 0,
          pendingDelta: 0,
          fence: "0",
        }),
      ).resolves.toEqual({ status: "conflict" });
    });

    it("covers missing guarded cache, string numeric invalidate reply, no-defineCommand client, and hostVersion/exists=false paths", async () => {
      // ensureRoomLuaCommand: client without defineCommand falls back to eval
      const noDefineClient = {};
      const noDefineRedis = {
        getClient: () => noDefineClient,
        eval: vi.fn().mockResolvedValueOnce(1),
      } as unknown as RedisService;
      const noDefineStore = new RoomCacheStore(noDefineRedis);
      await expect(
        noDefineStore.setRoomDetails("r1", baseRoom, "0"),
      ).resolves.toBe(true);

      // toRoomHashFields with hostVersion defined
      await store.setSnapshot({ ...baseRoom, hostVersion: 3 }, 1);
      expect(redis.hset).toHaveBeenCalledWith(
        roomSnapshotKey(baseRoom.id),
        expect.objectContaining({ hostVersion: "3" }),
        expect.any(Number),
      );

      // readGuardedCache missing raw value returns missing status
      vi.mocked(redis.mget).mockResolvedValueOnce([null, "2"]);
      await expect(store.getRoomIdByCode("ABC123")).resolves.toEqual({
        status: "missing",
        generation: "2",
      });

      // setRoomCodeIndex + invalidateGuardedCache string numeric reply ("3")
      vi.mocked(redis.eval).mockResolvedValueOnce(1).mockResolvedValueOnce("3");
      await expect(store.setRoomCodeIndex("ABC123", "r1", "2")).resolves.toBe(
        true,
      );
      await expect(store.invalidateRoomDetails("r1")).resolves.toBe(true);

      // decrementPlayerCountClamped & incrementPlayerCount with expectedBaseline.exists = false
      vi.mocked(redis.eval).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
      await store.decrementPlayerCountClamped("r1", 1, {
        expectedBaseline: {
          exists: false,
          snapshotGen: "",
          reconcileGen: 0,
        },
      });
      await store.incrementPlayerCount("r1", {
        expectedBaseline: {
          exists: false,
          snapshotGen: "",
          reconcileGen: 0,
        },
      });

      // rebuildMissingSnapshot with hostVersion defined
      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      await expect(
        store.rebuildMissingSnapshot({ ...baseRoom, hostVersion: 5 }, 2, {
          exists: false,
          uninitGen: "",
          countVer: 0,
          pendingDelta: 0,
          fence: "0",
        }),
      ).resolves.toEqual({ status: "rebuilt", count: 1 });
    });
  });
});

describe("RoomCacheStore (real Redis Lua lifecycle fence)", () => {
  let client: Redis | null = null;
  let redisAvailable = false;
  let prefix = "";
  const createdKeys = new Set<string>();

  beforeEach(async () => {
    prefix = `test:room-cache-lua:${Date.now()}:${Math.random().toString(36).slice(2)}:`;
    createdKeys.clear();
    const url = process.env.REDIS_URL || "redis://127.0.0.1:6379";
    client = new Redis(url, {
      keyPrefix: prefix,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      commandTimeout: 2000,
    });
    client.on("error", () => undefined);
    try {
      await client.connect();
      await client.ping();
      redisAvailable = true;
    } catch {
      redisAvailable = false;
    }
  });

  afterEach(async () => {
    if (client) {
      if (redisAvailable && createdKeys.size > 0) {
        await client.del(...createdKeys).catch(() => undefined);
      }
      client.disconnect();
      client = null;
    }
  });

  function buildRealRedisStore(activeClient: Redis): RoomCacheStore {
    const redisService = {
      get: async (key: string) => activeClient.get(key),
      hgetall: async (key: string) => activeClient.hgetall(key),
      hset: async (
        key: string,
        fields: Record<string, string>,
        ttl?: number,
      ) => {
        createdKeys.add(key);
        if (Object.keys(fields).length === 0) return;
        if (ttl) {
          const results = await activeClient
            .multi()
            .hset(key, fields)
            .expire(key, ttl)
            .exec();
          if (results) {
            for (const [err] of results) {
              if (err) throw err;
            }
          }
        } else {
          await activeClient.hset(key, fields);
        }
      },
      del: async (key: string) => {
        createdKeys.add(key);
        await activeClient.del(key);
      },
      eval: async (script: string, keys: string[], args: string[]) => {
        keys.forEach((k) => createdKeys.add(k));
        return luaEval(activeClient, script, keys, args);
      },
    } as unknown as RedisService;

    return new RoomCacheStore(redisService);
  }

  it("returns disbanded and does not create a snapshot after tombstoneSnapshot", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const store = buildRealRedisStore(client);
    const baseline = await store.readPendingDeltaForRebuild("r1");
    expect(baseline).toEqual({
      exists: false,
      uninitGen: "",
      countVer: 0,
      pendingDelta: 0,
      fence: "0",
    });

    await store.tombstoneSnapshot("r1");

    await expect(
      store.rebuildMissingSnapshot(baseRoom, 3, baseline!),
    ).resolves.toEqual({ status: "disbanded" });
    await expect(client.exists(roomSnapshotKey("r1"))).resolves.toBe(0);
    await expect(client.hgetall(roomSnapshotKey("r1"))).resolves.toEqual({});
    await expect(client.get(roomSnapshotFenceKey("r1"))).resolves.toBe(
      "disbanded",
    );

    // Subsequent invalidation must preserve the 'disbanded' tombstone.
    await store.invalidateSnapshot("r1");
    await expect(client.get(roomSnapshotFenceKey("r1"))).resolves.toBe(
      "disbanded",
    );
  });

  it("returns conflict for a stale fence without creating a snapshot and rebuilds when fence matches current", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const room = { ...baseRoom, id: "r2" };
    const store = buildRealRedisStore(client);
    const staleBaseline = await store.readPendingDeltaForRebuild(room.id);
    expect(staleBaseline).toEqual({
      exists: false,
      uninitGen: "",
      countVer: 0,
      pendingDelta: 0,
      fence: "0",
    });

    await store.invalidateSnapshot(room.id);

    await expect(
      store.rebuildMissingSnapshot(room, 3, staleBaseline!),
    ).resolves.toEqual({ status: "conflict" });
    await expect(client.exists(roomSnapshotKey(room.id))).resolves.toBe(0);
    await expect(client.hgetall(roomSnapshotKey(room.id))).resolves.toEqual({});

    const currentBaseline = await store.readPendingDeltaForRebuild(room.id);
    expect(currentBaseline).toEqual({
      exists: false,
      uninitGen: "",
      countVer: 0,
      pendingDelta: 0,
      fence: "1",
    });

    await expect(
      store.rebuildMissingSnapshot(room, 4, currentBaseline!),
    ).resolves.toEqual({ status: "rebuilt", count: 4 });
    await expect(store.getSnapshot(room.id)).resolves.toEqual({
      ...room,
      playerCount: 4,
    });
  });

  it("preserves a snapshot only when metadata proves post-commit freshness (hostVersion / status)", async (ctx) => {
    if (!redisAvailable || !client) {
      ctx.skip();
      return;
    }

    const room = { ...baseRoom, id: "r3", hostVersion: 0 };
    const store = buildRealRedisStore(client);
    // Snapshot rebuilt with a new snapshotGen BEFORE the host transfer committed (hostVersion still 0).
    await store.setSnapshot(room, 2);

    await expect(
      store.invalidateSnapshot(room.id, { minHostVersion: 1 }),
    ).resolves.toBe(true);
    await expect(store.getSnapshot(room.id)).resolves.toBeNull();
    await expect(client.get(roomSnapshotFenceKey(room.id))).resolves.toBe("1");

    // Snapshot rebuilt AFTER the host transfer committed (hostVersion == 1).
    await store.setSnapshot({ ...room, hostId: "u2", hostVersion: 1 }, 3);

    await expect(
      store.invalidateSnapshot(room.id, { minHostVersion: 1 }),
    ).resolves.toBe(false);
    await expect(store.getSnapshot(room.id)).resolves.toEqual({
      ...baseRoom,
      id: "r3",
      hostId: "u2",
      playerCount: 3,
    });
    await expect(client.get(roomSnapshotFenceKey(room.id))).resolves.toBe("1");

    // requiredStatus: WAITING does not satisfy FINISHED (deletes and bumps fence).
    await expect(
      store.invalidateSnapshot(room.id, { requiredStatus: "FINISHED" }),
    ).resolves.toBe(true);
    await expect(client.get(roomSnapshotFenceKey(room.id))).resolves.toBe("2");

    // Snapshot already marked FINISHED is preserved.
    await store.setSnapshot(
      { ...room, hostId: "u2", hostVersion: 1, status: "FINISHED" },
      0,
    );
    await expect(
      store.invalidateSnapshot(room.id, { requiredStatus: "FINISHED" }),
    ).resolves.toBe(false);
    await expect(client.get(roomSnapshotFenceKey(room.id))).resolves.toBe("2");
  });
});
