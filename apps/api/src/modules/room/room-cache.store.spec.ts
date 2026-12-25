import { RedisService } from "../redis/redis.service";
import {
  RoomCacheStore,
  ROOM_CACHE_TTL_SECONDS,
  roomSnapshotKey,
  roomPlayersKey,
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

    it("returns snapshotGen and reconcileGen when snapshot exists", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        snapshotGen: "gen-abc",
        reconcileGen: "4",
      });
      await expect(store.readSnapshotBaseline("r1")).resolves.toEqual({
        exists: true,
        snapshotGen: "gen-abc",
        reconcileGen: 4,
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
    it("reads full uninitialized baseline, returns null if snapshot reappeared, and rethrows Redis errors (including WRONGTYPE) without deleting", async () => {
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});
      await expect(store.readPendingDeltaForRebuild("r1")).resolves.toEqual({
        exists: false,
        uninitGen: "",
        countVer: 0,
        pendingDelta: 0,
      });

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
      });

      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        id: "r1",
        pendingDelta: "1",
      });
      await expect(store.readPendingDeltaForRebuild("r1")).resolves.toBeNull();

      const boom = new Error("Redis unavailable");
      vi.mocked(redis.hgetall).mockRejectedValueOnce(boom);
      await expect(store.readPendingDeltaForRebuild("r1")).rejects.toThrow(
        boom,
      );

      const wrongType = new Error(
        "WRONGTYPE Operation against a key holding the wrong kind",
      );
      vi.mocked(redis.hgetall).mockRejectedValueOnce(wrongType);
      await expect(store.readPendingDeltaForRebuild("r1")).rejects.toThrow(
        wrongType,
      );
      expect(redis.del).not.toHaveBeenCalled();
    });

    it("atomically rebuilds a missing snapshot only when existence, uninitGen, countVer, and pendingDelta all match (without legacy key dropping)", async () => {
      const baseline = {
        exists: true,
        uninitGen: "uninit-1",
        countVer: 3,
        pendingDelta: -1,
      };
      vi.mocked(redis.eval).mockResolvedValueOnce(2);

      const res = await store.rebuildMissingSnapshot(baseRoom, 2, baseline);

      expect(res).toEqual({ status: "rebuilt", count: 2 });
      const [script, keys, args] = vi.mocked(redis.eval).mock.calls[0];
      expect(script).not.toContain("redis.call('type', KEYS[1]).ok");
      expect(script).toContain("if redis.call('hexists', KEYS[1], 'id') == 1");
      expect(script).toContain("if curExists ~= expectedExists then");
      expect(script).toContain("if curUninitGen ~= expectedUninitGen then");
      expect(script).toContain("if curVer ~= expectedVer then");
      expect(script).toContain("if delta ~= consumed then");
      expect(script).toContain(
        "redis.call('hdel', KEYS[1], 'pendingDelta', 'uninitGen')",
      );
      expect(keys).toEqual(["room:r1"]);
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
      ]);

      vi.mocked(redis.eval).mockResolvedValueOnce(-1);
      await expect(
        store.rebuildMissingSnapshot(baseRoom, 2, baseline),
      ).resolves.toEqual({ status: "conflict" });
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
        [String(ROOM_CACHE_TTL_SECONDS), expect.any(String)],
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
        [String(ROOM_CACHE_TTL_SECONDS), expect.any(String)],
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
  });
});
