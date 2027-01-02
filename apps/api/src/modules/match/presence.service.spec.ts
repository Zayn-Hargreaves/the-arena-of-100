import { Server } from "socket.io";
import { ServerEvent, RoomStatus } from "@arena/shared";
import { vi, beforeEach, afterEach, it, expect, describe } from "vitest";
import { PresenceService } from "./presence.service";
import { RoomService } from "../room/room.service";
import { LobbyCountdownService } from "./lobby-countdown.service";
import {
  GameLoopService,
  MatchDisbandDeferredError,
} from "./game-loop.service";
import { RedisService } from "../redis/redis.service";
import { ClusterService } from "../cluster/cluster.service";
import { MatchOwnershipService } from "./match-ownership.service";
import { MatchCommandService } from "./match-command.service";

/**
 * Build a mock server whose `.to(channel)` returns a fresh emitter
 * that records every event the sweep broadcasts. Each call to `.to()`
 * produces a new emitter so we can inspect emissions per channel.
 */
function makeMockServer() {
  const emissions: Array<{
    channel: string;
    event: string;
    payload: unknown;
  }> = [];
  const to = vi.fn((channel: string) => ({
    emit: vi.fn((event: string, payload: unknown) => {
      emissions.push({ channel, event, payload });
      return true;
    }),
  }));
  return { to, emissions } as unknown as Server & {
    to: ReturnType<typeof vi.fn>;
    emissions: typeof emissions;
  };
}

function makeActiveRoom(
  overrides: Partial<{
    id: string;
    code: string;
    type: "PUBLIC" | "PRIVATE";
    hostId: string;
    status: RoomStatus;
    maxPlayers: number;
    timeLimit: number;
    category: string;
    currentMatchId: string | null;
    createdAt: Date;
    updatedAt: Date;
    players: Array<
      Partial<{
        id: string;
        roomId: string;
        userId: string;
        joinedAt: Date;
        user: { guestId?: string | null; isBot?: boolean | null };
      }>
    >;
  }> = {},
) {
  const roomId = overrides.id || "r1";
  const players = (
    overrides.players || [{ userId: "p1" }, { userId: "p2" }]
  ).map((p, idx) => ({
    id: p.id || `rp-${roomId}-${idx}`,
    roomId: p.roomId || roomId,
    userId: p.userId || `p-${idx}`,
    joinedAt: p.joinedAt || new Date(),
    user: {
      guestId: p.user?.guestId ?? null,
      isBot: p.user?.isBot ?? false,
    },
  }));
  return {
    id: roomId,
    code: "ABC123",
    type: "PUBLIC" as const,
    hostId: "host1",
    status: RoomStatus.WAITING,
    maxPlayers: 100,
    timeLimit: 15,
    category: "ALL",
    currentMatchId: null,
    // Outside ROOM_SWEEP_GRACE_PERIOD_MS (30s) so sweep tests exercise
    // presence logic rather than the new-room grace skip.
    createdAt: new Date(Date.now() - 60_000),
    updatedAt: new Date(),
    ...overrides,
    players,
  };
}

describe("PresenceService", () => {
  let service: PresenceService;
  let roomService: RoomService;
  let lobbyCountdownService: {
    handleRoomPlayerLeft: ReturnType<typeof vi.fn>;
  };
  let gameLoopService: {
    handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
    handlePlayerDisconnect: ReturnType<typeof vi.fn>;
    forceFinishMatchForDisband: ReturnType<typeof vi.fn>;
  };
  let redis: {
    renewLease: ReturnType<typeof vi.fn>;
    acquireLease: ReturnType<typeof vi.fn>;
    incr: ReturnType<typeof vi.fn>;
  };
  let ownership: { isOwner: ReturnType<typeof vi.fn> };
  let matchCommand: { forward: ReturnType<typeof vi.fn> };
  let mockServer: ReturnType<typeof makeMockServer>;

  beforeEach(() => {
    roomService = {
      updatePresence: vi.fn().mockResolvedValue(undefined),
      clearPresence: vi.fn().mockResolvedValue(undefined),
      checkPresence: vi.fn().mockResolvedValue(true),
      checkPresenceBatch: vi
        .fn()
        .mockImplementation(async (roomId: string, userIds: string[]) => {
          const entries = await Promise.all(
            userIds.map(
              async (userId) =>
                [
                  userId,
                  await roomService.checkPresence(roomId, userId),
                ] as const,
            ),
          );
          return new Map(entries);
        }),
      getActiveRooms: vi.fn().mockResolvedValue([]),
      getRoom: vi
        .fn()
        .mockImplementation(async (id: string) => ({ id, hostId: "host1" })),
      removePlayerBatch: vi.fn().mockResolvedValue(undefined),
      disbandRoom: vi.fn().mockResolvedValue({ safetyNetMatchIds: [] }),
    } as unknown as RoomService;

    lobbyCountdownService = {
      handleRoomPlayerLeft: vi.fn().mockResolvedValue(undefined),
    };

    gameLoopService = {
      handleMatchPlayerLeft: vi.fn().mockResolvedValue(undefined),
      handlePlayerDisconnect: vi.fn().mockResolvedValue(undefined),
      forceFinishMatchForDisband: vi.fn().mockResolvedValue(null),
    };

    // B5: redis (leader election), cluster (nodeId), ownership (owner routing),
    // matchCommand (forward). Defaults: this node wins + keeps leadership, and
    // is the owner (so IN_GAME disconnects apply directly, matching legacy tests).
    redis = {
      renewLease: vi.fn().mockResolvedValue(true),
      acquireLease: vi.fn().mockResolvedValue(true),
      incr: vi.fn().mockResolvedValue(1),
    };
    ownership = { isOwner: vi.fn().mockReturnValue(true) };
    matchCommand = { forward: vi.fn().mockResolvedValue(undefined) };

    mockServer = makeMockServer();

    service = new PresenceService(
      roomService,
      lobbyCountdownService as unknown as LobbyCountdownService,
      gameLoopService as unknown as GameLoopService,
      redis as unknown as RedisService,
      { nodeId: "node-a" } as unknown as ClusterService,
      ownership as unknown as MatchOwnershipService,
      matchCommand as unknown as MatchCommandService,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // === Presence passthroughs ===

  describe("presence passthroughs", () => {
    it("updatePresence delegates to roomService", async () => {
      await service.updatePresence("r1", "u1");
      expect(roomService.updatePresence).toHaveBeenCalledWith("r1", "u1");
    });

    it("clearPresence delegates to roomService", async () => {
      await service.clearPresence("r1", "u1");
      expect(roomService.clearPresence).toHaveBeenCalledWith("r1", "u1");
    });

    it("isPresent delegates to roomService and returns the flag", async () => {
      vi.mocked(roomService.checkPresence).mockResolvedValueOnce(true);
      await expect(service.isPresent("r1", "u1")).resolves.toBe(true);
      expect(roomService.checkPresence).toHaveBeenCalledWith("r1", "u1");
    });

    it("arePresent delegates to roomService.checkPresenceBatch", async () => {
      const expected = new Map([
        ["u1", true],
        ["u2", false],
      ]);
      vi.mocked(roomService.checkPresenceBatch).mockResolvedValueOnce(expected);
      await expect(service.arePresent("r1", ["u1", "u2"])).resolves.toEqual(
        expected,
      );
      expect(roomService.checkPresenceBatch).toHaveBeenCalledWith("r1", [
        "u1",
        "u2",
      ]);
    });
  });

  // === sweep() direct invocation ===

  describe("sweep()", () => {
    it("returns early when no server has been injected", async () => {
      // No setServer() call
      await (service as any).sweep();
      expect(roomService.getActiveRooms).not.toHaveBeenCalled();
    });

    it("is a no-op when there are no active rooms", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([]);

      await (service as any).sweep();

      expect(roomService.getActiveRooms).toHaveBeenCalledTimes(1);
      expect(roomService.checkPresence).not.toHaveBeenCalled();
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect(roomService.disbandRoom).not.toHaveBeenCalled();
    });

    it("does nothing when every player is still present", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom(),
      ]);
      vi.mocked(roomService.checkPresence).mockResolvedValue(true);

      await (service as any).sweep();

      expect(roomService.checkPresence).toHaveBeenCalledTimes(2);
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect(mockServer.to).not.toHaveBeenCalled();
      expect(lobbyCountdownService.handleRoomPlayerLeft).not.toHaveBeenCalled();
    });

    it("excludes isBot=true players from presence checks even if guestId does not start with bot_", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rBots",
          hostId: "host1",
          players: [
            { userId: "host1", user: { isBot: false } },
            { userId: "bot-user", user: { isBot: true } },
          ] as never,
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockResolvedValue(true);

      await (service as any).sweep();

      expect(roomService.checkPresence).toHaveBeenCalledTimes(1);
      expect(roomService.checkPresence).toHaveBeenCalledWith("rBots", "host1");
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
    });

    it("excludes legacy bots with bot_ guestId prefix even when isBot is false", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rLegacyBots",
          hostId: "host1",
          players: [
            { userId: "host1", user: { isBot: false, guestId: "guest_1" } },
            { userId: "bot-legacy", user: { isBot: false, guestId: "bot_99" } },
          ] as never,
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockResolvedValue(true);

      await (service as any).sweep();

      expect(roomService.checkPresence).toHaveBeenCalledTimes(1);
      expect(roomService.checkPresence).toHaveBeenCalledWith(
        "rLegacyBots",
        "host1",
      );
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
    });

    it("serializes stale in-game player disconnects within the same match", async () => {
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstDisconnect = new Promise<void>((res) => {
        releaseFirst = res;
      });

      const disconnectSpy = vi
        .spyOn(service as any, "disconnectSingleInGamePlayer")
        .mockImplementation(async (_matchId: unknown, userId: unknown) => {
          order.push(`start:${String(userId)}`);
          if (userId === "p1") {
            await firstDisconnect;
          }
          order.push(`end:${String(userId)}`);
        });

      const room = makeActiveRoom({
        id: "r-serial",
        status: RoomStatus.IN_GAME,
        currentMatchId: "m-serial",
      });

      const run = (service as any).handleStaleInGamePlayers(room, ["p1", "p2"]);
      // Allow microtasks to kick off p1.
      await Promise.resolve();
      expect(order).toEqual(["start:p1"]);

      releaseFirst();
      await run;

      expect(order).toEqual(["start:p1", "end:p1", "start:p2", "end:p2"]);
      expect(disconnectSpy).toHaveBeenCalledTimes(2);
    });

    it("handles a large list of young rooms without stack overflow", async () => {
      service.setServer(mockServer as unknown as Server);
      const youngCreatedAt = new Date();
      const youngRooms = Array.from({ length: 12_000 }, (_, i) =>
        makeActiveRoom({ id: `young-${i}`, createdAt: youngCreatedAt }),
      );
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce(youngRooms);

      await expect((service as any).sweep("tok-1")).resolves.toBeUndefined();
      expect(roomService.checkPresence).not.toHaveBeenCalled();
    });

    it("removes stale non-host players, emits PLAYER_LEFT (STALE), and triggers handleRoomPlayerLeft", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "r9",
          hostId: "host1",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      await (service as any).sweep();

      expect(roomService.removePlayerBatch).toHaveBeenCalledWith("r9", ["p2"]);
      // One PLAYER_LEFT per stale player on `room:r9`
      const playerLeftEmits = mockServer.emissions.filter(
        (e) => e.event === ServerEvent.PLAYER_LEFT,
      );
      expect(playerLeftEmits).toHaveLength(1);
      expect(playerLeftEmits[0]).toMatchObject({
        channel: "room:r9",
        event: ServerEvent.PLAYER_LEFT,
        payload: { roomId: "r9", playerId: "p2", reason: "STALE" },
      });
      expect(lobbyCountdownService.handleRoomPlayerLeft).toHaveBeenCalledWith(
        "r9",
        mockServer,
        ["p2"],
      );
    });

    it("marks stale IN_GAME players DISCONNECTED without deleting their RoomPlayer row (preserves reconnect)", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rGame",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m1",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      await (service as any).sweep();

      // Player is marked DISCONNECTED in the match state machine...
      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
        "m1",
        "p2",
        mockServer,
      );
      // ...but the RoomPlayer row is NOT deleted — deleting it would break
      // syncReconnection -> getUserActiveRooms. handleMatchPlayerLeft (the
      // "STALE"/removal path) must not run for IN_GAME rooms.
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect(gameLoopService.handleMatchPlayerLeft).not.toHaveBeenCalled();
      expect(lobbyCountdownService.handleRoomPlayerLeft).not.toHaveBeenCalled();
    });

    it("leaves FINISHED rooms untouched (excluded from getUserActiveRooms, state machine gone)", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rDone",
          status: RoomStatus.FINISHED,
          currentMatchId: "m1",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      await (service as any).sweep();

      expect(gameLoopService.handlePlayerDisconnect).not.toHaveBeenCalled();
      expect(gameLoopService.handleMatchPlayerLeft).not.toHaveBeenCalled();
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
    });

    it("skips rooms that are younger than ROOM_SWEEP_GRACE_PERIOD_MS", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rGrace",
          createdAt: new Date(), // newly created, inside 30s grace window
        }),
      ]);

      await (service as any).sweep();

      // Should skip presence check entirely.
      expect(roomService.checkPresence).not.toHaveBeenCalled();
    });

    it("drops strike counters for rooms that are no longer active", async () => {
      service.setServer(mockServer as unknown as Server);

      // Inject some strikes for rooms
      (service as any).hostStaleStrikes.set("rInactive1", {
        hostId: "host1",
        strikes: 1,
      });
      (service as any).hostStaleStrikes.set("rInactive2", {
        hostId: "host1",
        strikes: 1,
      });
      (service as any).hostStaleStrikes.set("rActive", {
        hostId: "host1",
        strikes: 0,
      });

      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rActive",
          hostId: "host1",
          type: "PRIVATE",
          players: [{ userId: "host1" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1", // host is stale
      );

      await (service as any).sweep();

      // Inactive rooms should be cleared from strikes map
      expect((service as any).hostStaleStrikes.has("rInactive1")).toBe(false);
      expect((service as any).hostStaleStrikes.has("rInactive2")).toBe(false);
      // Active room's strike should be 1 (incremented from 0) and NOT deleted.
      expect((service as any).hostStaleStrikes.get("rActive")).toEqual({
        hostId: "host1",
        strikes: 1,
      });
    });

    it("gives a stale host in a PRIVATE room one strike on the first sweep and does not disband", async () => {
      service.setServer(mockServer as unknown as Server);
      // No prior strikes.
      expect((service as any).hostStaleStrikes.get("rPriv")).toBeUndefined();

      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPriv",
          code: "PRIV1",
          type: "PRIVATE",
          hostId: "host1",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1", // host is stale
      );

      await (service as any).sweep();

      // Should set strike to 1.
      expect((service as any).hostStaleStrikes.get("rPriv")).toEqual({
        hostId: "host1",
        strikes: 1,
      });
      // Should NOT disband the room.
      expect(roomService.disbandRoom).not.toHaveBeenCalled();
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      // Should NOT emit PLAYER_LEFT or cancellation events.
      expect(mockServer.to).not.toHaveBeenCalled();
    });

    it("resets host stale strikes when private room host changes before second sweep", async () => {
      service.setServer(mockServer as unknown as Server);
      // Prior host1 had 1 stale strike; host then transferred to host2.
      (service as any).hostStaleStrikes.set("rPriv", {
        hostId: "host1",
        strikes: 1,
      });

      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPriv",
          code: "PRIV1",
          type: "PRIVATE",
          hostId: "host2",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host2" }, { userId: "p3" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host2",
      );

      await (service as any).sweep();

      // New host gets a fresh 1st strike instead of inheriting host1's strike.
      expect((service as any).hostStaleStrikes.get("rPriv")).toEqual({
        hostId: "host2",
        strikes: 1,
      });
      expect(roomService.disbandRoom).not.toHaveBeenCalled();
      expect(mockServer.to).not.toHaveBeenCalled();
    });

    it("disbands a PRIVATE room whose host is stale, emitting HOST_STALE events", async () => {
      service.setServer(mockServer as unknown as Server);
      // Outside grace window; one prior strike so this tick disbands.
      (service as any).hostStaleStrikes.set("rPriv", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPriv",
          code: "PRIV1",
          type: "PRIVATE",
          hostId: "host1",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1", // host is stale
      );

      await (service as any).sweep();

      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPriv", {
        expectedHostId: "host1",
      });
      expect(gameLoopService.forceFinishMatchForDisband).not.toHaveBeenCalled();
      // Batch removal MUST NOT be called in the host-stale path
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();

      const cancelled = mockServer.emissions.find(
        (e) => e.event === ServerEvent.ROOM_COUNTDOWN_CANCELLED,
      );
      expect(cancelled).toMatchObject({
        channel: "room:rPriv",
        event: ServerEvent.ROOM_COUNTDOWN_CANCELLED,
        payload: expect.objectContaining({
          roomId: "rPriv",
          reason: "HOST_STALE",
        }),
      });

      const hostLeft = mockServer.emissions.find(
        (e) =>
          e.event === ServerEvent.PLAYER_LEFT &&
          (e.payload as { playerId?: string }).playerId === "host1",
      );
      expect(hostLeft).toMatchObject({
        channel: "room:rPriv",
        event: ServerEvent.PLAYER_LEFT,
        payload: { roomId: "rPriv", playerId: "host1", reason: "HOST_STALE" },
      });

      // No handleRoomPlayerLeft call (the room is being disbanded)
      expect(lobbyCountdownService.handleRoomPlayerLeft).not.toHaveBeenCalled();
    });

    it("force-finishes the active match before disbanding a host-stale IN_GAME private room", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivMatch", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivMatch",
          code: "PRIV2",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-live",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );

      await (service as any).sweep();

      expect(gameLoopService.forceFinishMatchForDisband).toHaveBeenCalledWith(
        "m-live",
        "rPrivMatch",
        "host1",
      );
      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPrivMatch", {
        expectedHostId: "host1",
      });
      const forceOrder = vi.mocked(gameLoopService.forceFinishMatchForDisband)
        .mock.invocationCallOrder[0];
      const disbandOrder = vi.mocked(roomService.disbandRoom).mock
        .invocationCallOrder[0];
      expect(forceOrder).toBeLessThan(disbandOrder);
    });

    it("emits MATCH_FINISHED with finishResult fields when forceFinishMatchForDisband succeeds", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivMatch", {
        hostId: "host1",
        strikes: 1,
      });

      const mockFinishResult = {
        matchId: "m-live",
        winnerId: "winner1",
        totalRounds: 3,
        finishedAt: new Date(1700000000000),
      };
      vi.mocked(
        gameLoopService.forceFinishMatchForDisband,
      ).mockResolvedValueOnce(mockFinishResult);

      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivMatch",
          code: "PRIV2",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-live",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );

      await (service as any).sweep();

      expect(gameLoopService.forceFinishMatchForDisband).toHaveBeenCalledWith(
        "m-live",
        "rPrivMatch",
        "host1",
      );
      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPrivMatch", {
        expectedHostId: "host1",
      });

      const matchFinished = mockServer.emissions.find(
        (e) => e.event === ServerEvent.MATCH_FINISHED,
      );
      expect(matchFinished).toBeDefined();
      expect(matchFinished).toMatchObject({
        channel: "room:rPrivMatch",
        event: ServerEvent.MATCH_FINISHED,
        payload: {
          matchId: "m-live",
          winnerId: "winner1",
          totalRounds: 3,
          finishedAt: 1700000000000,
        },
      });
    });

    it("handles Error during forceFinishMatchForDisband and disbands the room anyway", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivMatch", {
        hostId: "host1",
        strikes: 1,
      });

      const errorSpy = vi.spyOn((service as any).logger, "error");
      vi.mocked(
        gameLoopService.forceFinishMatchForDisband,
      ).mockRejectedValueOnce(new Error("Db connection lost"));

      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivMatch",
          code: "PRIV2",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-live",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );

      await (service as any).sweep();

      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPrivMatch", {
        expectedHostId: "host1",
      });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "forceFinishMatchForDisband failed for match m-live during host-stale disband of room PRIV2: Db connection lost",
        ),
      );
    });

    it("handles non-Error rejection during forceFinishMatchForDisband and disbands the room anyway", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivMatch", {
        hostId: "host1",
        strikes: 1,
      });

      const errorSpy = vi.spyOn((service as any).logger, "error");
      vi.mocked(
        gameLoopService.forceFinishMatchForDisband,
      ).mockRejectedValueOnce("arbitrary-rejection-string");

      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivMatch",
          code: "PRIV2",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-live",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );

      await (service as any).sweep();

      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPrivMatch", {
        expectedHostId: "host1",
      });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "forceFinishMatchForDisband failed for match m-live during host-stale disband of room PRIV2: arbitrary-rejection-string",
        ),
      );
    });

    it("does not call disbandRoom until the deferred forceFinishMatchForDisband promise resolves", async () => {
      // Regression: B1.1 race. `forceFinishMatchForDisband` must await any
      // in-flight natural finish before returning, so the sweep loop does
      // not disband the room while a finish transaction is still running.
      // We simulate "in-flight natural finish" by returning a manually
      // controlled deferred promise from the mock; while the deferred is
      // pending, disbandRoom MUST NOT have been called.
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivMatch", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivMatch",
          code: "PRIV2",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-live",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );

      // `entered` deferred: resolves the instant the mock is called by sweep,
      // giving a deterministic handle on "sweep is now inside
      // forceFinishMatchForDisband" without a busy-poll.
      let resolveEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      let resolveFinish!: () => void;
      const deferred = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });
      vi.mocked(gameLoopService.forceFinishMatchForDisband).mockImplementation(
        async () => {
          resolveEntered(); // signal "we are now inside the mock"
          await deferred; // suspend until the test releases us
        },
      );

      // Kick off the sweep without awaiting it so it suspends on the
      // unresolved deferred, mirroring the real natural-finish-in-flight
      // race that B1.1 closes.
      const sweepPromise = (service as any).sweep();

      // Wait until the sweep has actually reached forceFinishMatchForDisband
      // and is now suspended on the deferred.
      await enteredPromise;
      // Drain any microtasks queued by the mock invocation itself before
      // we assert the negative case.
      await Promise.resolve();
      await Promise.resolve();

      expect(gameLoopService.forceFinishMatchForDisband).toHaveBeenCalledWith(
        "m-live",
        "rPrivMatch",
        "host1",
      );
      // The race surface: disbandRoom must NOT have been called yet
      // because the deferred finish is still pending.
      expect(roomService.disbandRoom).not.toHaveBeenCalled();

      // Release the in-flight finish and let the sweep resume.
      resolveFinish();
      await sweepPromise;

      // After the awaited finish resolves, the sweep must proceed to
      // disband the room.
      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPrivMatch", {
        expectedHostId: "host1",
      });
      expect(roomService.disbandRoom).toHaveBeenCalledTimes(1);
    });

    it("skips disband events when host changed before disbandRoom acquired the lock", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPriv", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPriv",
          code: "PRIV-RACE",
          type: "PRIVATE",
          hostId: "host1",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "host2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );
      vi.mocked(roomService.disbandRoom).mockResolvedValueOnce({
        safetyNetMatchIds: [],
        disbanded: false,
      });

      await (service as any).sweep();

      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPriv", {
        expectedHostId: "host1",
      });
      expect(mockServer.emissions).toEqual([]);
    });

    it("skips force-finishing and disbanding an IN_GAME private room when host already transferred", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivMatch", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "rPrivMatch",
        hostId: "host2",
      } as any);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivMatch",
          code: "PRIV-XFER",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-live",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "host2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );

      await (service as any).sweep();

      expect(gameLoopService.forceFinishMatchForDisband).not.toHaveBeenCalled();
      expect(roomService.disbandRoom).not.toHaveBeenCalled();
      expect(mockServer.emissions).toEqual([]);
    });

    it("still disbands and emits MATCH_FINISHED when forceFinishMatchForDisband throws", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivMatch", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(gameLoopService.forceFinishMatchForDisband).mockRejectedValue(
        new Error("boom"),
      );
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivMatch",
          code: "PRIV2",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-live",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );
      // disbandRoom safety-net terminalized the in-flight match; override
      // the default { safetyNetMatchIds: [] } so the sweep emits MATCH_FINISHED.
      vi.mocked(roomService.disbandRoom).mockResolvedValueOnce({
        safetyNetMatchIds: ["m-live"],
      });

      await (service as any).sweep();

      expect(gameLoopService.forceFinishMatchForDisband).toHaveBeenCalledWith(
        "m-live",
        "rPrivMatch",
        "host1",
      );
      // Disband is preserved after force-finish failure so the safety-net
      // can still terminalize the match and clear membership.
      expect(roomService.disbandRoom).toHaveBeenCalledWith("rPrivMatch", {
        expectedHostId: "host1",
      });
      const matchFinished = mockServer.emissions.find(
        (e) =>
          e.event === ServerEvent.MATCH_FINISHED &&
          (e.payload as { matchId?: string }).matchId === "m-live",
      );
      expect(matchFinished).toBeDefined();
      expect(
        mockServer.emissions.find(
          (e) =>
            e.event === ServerEvent.ROOM_COUNTDOWN_CANCELLED &&
            (e.payload as any).roomId === "rPrivMatch",
        ),
      ).toBeUndefined();
    });

    it("defers disband without tearing down room when forceFinishMatchForDisband throws MatchDisbandDeferredError", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPrivDefer", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(gameLoopService.forceFinishMatchForDisband).mockRejectedValue(
        new MatchDisbandDeferredError("m-defer"),
      );
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPrivDefer",
          code: "PRIVD",
          type: "PRIVATE",
          hostId: "host1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-defer",
          createdAt: new Date(Date.now() - 60_000),
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1",
      );

      await (service as any).sweep();

      expect(gameLoopService.forceFinishMatchForDisband).toHaveBeenCalledWith(
        "m-defer",
        "rPrivDefer",
        "host1",
      );
      expect(roomService.disbandRoom).not.toHaveBeenCalled();
      expect(mockServer.emissions).toEqual([]);
    });

    it("treats a stale host in a PUBLIC room as a regular batch removal (not disband)", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPub",
          type: "PUBLIC",
          hostId: "host1",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "host1", // host is stale
      );

      await (service as any).sweep();

      // Public + stale host must NOT disband
      expect(roomService.disbandRoom).not.toHaveBeenCalled();
      expect(roomService.removePlayerBatch).toHaveBeenCalledWith("rPub", [
        "host1",
      ]);
      const playerLeftEmits = mockServer.emissions.filter(
        (e) => e.event === ServerEvent.PLAYER_LEFT,
      );
      expect(playerLeftEmits).toHaveLength(1);
      expect(playerLeftEmits[0].payload).toMatchObject({
        roomId: "rPub",
        playerId: "host1",
        reason: "STALE",
      });
    });

    it("processes multiple rooms in one sweep", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({ id: "r1", players: [{ userId: "p1" }] }),
        makeActiveRoom({ id: "r2", players: [{ userId: "p2" }] }),
      ]);
      // Both rooms have a stale player so removePlayerBatch fires twice
      vi.mocked(roomService.checkPresence).mockResolvedValue(false);

      await (service as any).sweep();

      expect(roomService.removePlayerBatch).toHaveBeenCalledTimes(2);
      expect(roomService.removePlayerBatch).toHaveBeenNthCalledWith(1, "r1", [
        "p1",
      ]);
      expect(roomService.removePlayerBatch).toHaveBeenNthCalledWith(2, "r2", [
        "p2",
      ]);
    });

    it("retries lobby countdown callback if it fails initially but succeeds on retry", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rRetry",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      // Lobby countdown callback fails twice then succeeds
      vi.mocked(lobbyCountdownService.handleRoomPlayerLeft)
        .mockRejectedValueOnce(new Error("Transient callback error"))
        .mockRejectedValueOnce(new Error("Transient callback error"))
        .mockResolvedValueOnce(undefined);

      await (service as any).sweep();

      expect(lobbyCountdownService.handleRoomPlayerLeft).toHaveBeenCalledTimes(
        3,
      );
      expect(roomService.removePlayerBatch).toHaveBeenCalledWith("rRetry", [
        "p2",
      ]);
      expect(
        mockServer.emissions.filter((e) => e.event === ServerEvent.PLAYER_LEFT),
      ).toHaveLength(1);
    });

    it("aborts removal if lobby countdown callback consistently fails, leaving player in room", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rFail",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      // Lobby countdown callback consistently fails
      vi.mocked(lobbyCountdownService.handleRoomPlayerLeft).mockRejectedValue(
        new Error("Persistent callback error"),
      );

      const logErrorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      await (service as any).sweep();

      expect(lobbyCountdownService.handleRoomPlayerLeft).toHaveBeenCalledTimes(
        3,
      );
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect(
        mockServer.emissions.filter((e) => e.event === ServerEvent.PLAYER_LEFT),
      ).toHaveLength(0);
      expect(logErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to remove stale players [p2] from lobby room",
        ),
        expect.any(Error),
      );
      logErrorSpy.mockRestore();
    });

    it("retries removePlayerBatch if it fails initially but succeeds on retry", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rRemoveRetry",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      // removePlayerBatch fails twice then succeeds
      vi.mocked(roomService.removePlayerBatch)
        .mockRejectedValueOnce(new Error("Transient db error"))
        .mockRejectedValueOnce(new Error("Transient db error"))
        .mockResolvedValueOnce(undefined);

      await (service as any).sweep();

      expect(lobbyCountdownService.handleRoomPlayerLeft).toHaveBeenCalledTimes(
        1,
      );
      expect(roomService.removePlayerBatch).toHaveBeenCalledTimes(3);
      expect(
        mockServer.emissions.filter((e) => e.event === ServerEvent.PLAYER_LEFT),
      ).toHaveLength(1);
    });

    it("does not emit PLAYER_LEFT if removePlayerBatch consistently fails, leaving player in room list", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rRemoveFail",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      // removePlayerBatch consistently fails
      vi.mocked(roomService.removePlayerBatch).mockRejectedValue(
        new Error("Persistent db error"),
      );

      const logErrorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      await (service as any).sweep();

      expect(lobbyCountdownService.handleRoomPlayerLeft).toHaveBeenCalledTimes(
        1,
      );
      expect(roomService.removePlayerBatch).toHaveBeenCalledTimes(3);
      expect(
        mockServer.emissions.filter((e) => e.event === ServerEvent.PLAYER_LEFT),
      ).toHaveLength(0);
      expect(logErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to remove stale players [p2] from lobby room",
        ),
        expect.any(Error),
      );
      logErrorSpy.mockRestore();
    });

    it("retries the match disconnect callback if it fails initially but succeeds on retry", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rMatchRetry",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m1",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2",
      );

      // handlePlayerDisconnect fails twice then succeeds
      vi.mocked(gameLoopService.handlePlayerDisconnect)
        .mockRejectedValueOnce(new Error("Transient match callback error"))
        .mockRejectedValueOnce(new Error("Transient match callback error"))
        .mockResolvedValueOnce(undefined);

      await (service as any).sweep();

      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledTimes(3);
      // Reconnect must stay intact: the row is never deleted.
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
    });

    it("times out handlePlayerDisconnect if it hangs indefinitely, allowing next player in queue to proceed", async () => {
      vi.useFakeTimers();
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rMatchTimeout",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m1",
          players: [{ userId: "host1" }, { userId: "p2" }, { userId: "p3" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId !== "p2" && userId !== "p3",
      );

      // p2 disconnect hangs indefinitely, but p3 resolves immediately
      const p2DisconnectPromise = new Promise<void>(() => {});
      vi.mocked(gameLoopService.handlePlayerDisconnect).mockImplementation(
        async (_match, userId) => {
          if (userId === "p2") {
            return p2DisconnectPromise;
          }
          return;
        },
      );

      const sweepPromise = (service as any).sweep();

      // Trigger the first player's timeout (3000ms)
      await vi.advanceTimersByTimeAsync(3000);

      // Wait for sweep to complete
      await sweepPromise;

      // Both players should have been called
      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
        "m1",
        "p2",
        mockServer,
      );
      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
        "m1",
        "p3",
        mockServer,
      );
    });

    it("logs error and continues processing remaining stale players when disconnectSingleInGamePlayer rejects", async () => {
      vi.useFakeTimers();
      service.setServer(mockServer as unknown as Server);

      vi.mocked(roomService.getActiveRooms).mockResolvedValue([
        makeActiveRoom({
          id: "rMatchErr",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m1",
          players: [{ userId: "host1" }, { userId: "p2" }, { userId: "p3" }],
        }),
      ]);
      vi.mocked(roomService.checkPresence).mockImplementation(
        async (_room, userId) => userId === "host1",
      );

      const disconnectSpy = vi
        .spyOn(service as any, "disconnectSingleInGamePlayer")
        .mockImplementationOnce(async () => {
          throw new Error("Simulated player disconnect failure");
        })
        .mockResolvedValueOnce(undefined);

      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      await (service as any).sweep();

      expect(disconnectSpy).toHaveBeenCalledTimes(2);
      expect(disconnectSpy).toHaveBeenNthCalledWith(1, "m1", "p2", 3000);
      expect(disconnectSpy).toHaveBeenNthCalledWith(2, "m1", "p3", 3000);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to mark stale player p2 disconnected in match room ABC123:",
        ),
        expect.any(Error),
      );
    });
  });

  // === Lifecycle (interval / destroy) ===

  describe("lifecycle", () => {
    it("onModuleInit arms a 5s sweep interval", () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(global, "setInterval");

      service.onModuleInit();

      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 5000);
    });

    it("the interval callback calls sweep and awaits it before re-arming", async () => {
      vi.useFakeTimers();
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValue([]);

      service.onModuleInit();

      // Advance past one tick — this fires the interval AND flushes microtasks
      await vi.advanceTimersByTimeAsync(5000);

      expect(roomService.getActiveRooms).toHaveBeenCalledTimes(1);
    });

    it("the interval callback catches and logs errors thrown by sweep", async () => {
      vi.useFakeTimers();
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockRejectedValueOnce(
        new Error("redis down"),
      );
      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(5000);

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("redis down"),
        expect.any(String),
      );
      // isSweeping must reset even after a throw
      expect((service as any).isSweeping).toBe(false);
    });

    it("the interval callback catches and logs errors when they are non-Error objects", async () => {
      vi.useFakeTimers();
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockRejectedValueOnce(
        "raw string error redis failure",
      );
      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(5000);

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Error during presence sweep: raw string error redis failure",
        ),
        undefined,
      );
      expect((service as any).isSweeping).toBe(false);
    });

    it("isSweeping reentrancy guard: a second tick is skipped while the first sweep is still running", async () => {
      vi.useFakeTimers();
      service.setServer(mockServer as unknown as Server);

      // Make the first sweep hang on getActiveRooms so isSweeping stays true
      const firstCall = new Promise<any[]>(() => {});
      vi.mocked(roomService.getActiveRooms)
        .mockReturnValueOnce(firstCall)
        .mockResolvedValueOnce([]);

      service.onModuleInit();

      // First tick starts the first sweep (which is still pending on the promise)
      await vi.advanceTimersByTimeAsync(5000);
      expect((service as any).isSweeping).toBe(true);

      // Second tick should detect isSweeping=true and bail without calling getActiveRooms again
      await vi.advanceTimersByTimeAsync(5000);
      expect(roomService.getActiveRooms).toHaveBeenCalledTimes(1);
    });

    it("onModuleDestroy clears the interval", () => {
      vi.useFakeTimers();
      const clearIntervalSpy = vi.spyOn(global, "clearInterval");

      service.onModuleInit();
      service.onModuleDestroy();

      expect(clearIntervalSpy).toHaveBeenCalled();
    });

    it("onModuleDestroy is a no-op when onModuleInit was never called", () => {
      // Should not throw when sweepInterval is undefined
      expect(() => service.onModuleDestroy()).not.toThrow();
    });
  });

  // === B5: leader election + owner-routing ===

  describe("leader election (B5)", () => {
    it("acquires leadership with a fenced token when none is held", async () => {
      redis.incr.mockResolvedValue(7);
      redis.acquireLease.mockResolvedValue(true);

      const token = await (service as any).acquireOrRenewLeadership();

      expect(redis.incr).toHaveBeenCalledWith("presence:leader:fence");
      expect(redis.acquireLease).toHaveBeenCalledWith(
        "presence:leader",
        "node-a:7",
        15,
      );
      expect(token).toBe("node-a:7");
    });

    it("a second node that loses the acquire race returns null (skips the sweep)", async () => {
      redis.acquireLease.mockResolvedValue(false); // another node holds it

      const token = await (service as any).acquireOrRenewLeadership();

      expect(token).toBeNull();
    });

    it("renews the held token without minting a new fence while it stays leader", async () => {
      (service as any).leaderToken = "node-a:3";
      redis.renewLease.mockResolvedValue(true);

      const token = await (service as any).acquireOrRenewLeadership();

      expect(redis.renewLease).toHaveBeenCalledWith(
        "presence:leader",
        "node-a:3",
        15,
      );
      expect(redis.incr).not.toHaveBeenCalled();
      expect(token).toBe("node-a:3");
    });

    it("re-acquires with a higher fence after the previous leader died (renew fails)", async () => {
      (service as any).leaderToken = "node-a:3";
      redis.renewLease.mockResolvedValue(false); // lease expired / taken
      redis.incr.mockResolvedValue(8);
      redis.acquireLease.mockResolvedValue(true);

      const token = await (service as any).acquireOrRenewLeadership();

      expect(token).toBe("node-a:8"); // strictly greater fence
    });
  });

  describe("IN_GAME disconnect routing (B5)", () => {
    it("applies directly when this node owns the match", async () => {
      ownership.isOwner.mockReturnValue(true);
      service.setServer(mockServer as unknown as Server);

      await (service as any).routeInGameDisconnect("m1", "p1");

      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
        "m1",
        "p1",
        mockServer,
      );
      expect(matchCommand.forward).not.toHaveBeenCalled();
    });

    it("forwards a player_disconnect command when this node is NOT the owner", async () => {
      ownership.isOwner.mockReturnValue(false);

      await (service as any).routeInGameDisconnect("m1", "p1");

      expect(gameLoopService.handlePlayerDisconnect).not.toHaveBeenCalled();
      expect(matchCommand.forward).toHaveBeenCalledTimes(1);
      const env = matchCommand.forward.mock.calls[0][0];
      expect(env).toMatchObject({
        schemaVersion: 1,
        matchId: "m1",
        emittedByNodeId: "node-a",
        body: { type: "player_disconnect", userId: "p1" },
      });
      // Envelope carries ONLY userId in the body (no roomId injection).
      expect(env.body).not.toHaveProperty("roomId");
      expect(typeof env.eventId).toBe("string");
    });
  });

  describe("mid-sweep demotion (B5)", () => {
    it("aborts the sweep immediately when the per-room leader CAS is rejected", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({ id: "r1", code: "ROOM1" }),
        makeActiveRoom({ id: "r2", code: "ROOM2" }),
      ]);
      // Every player is stale so both rooms WOULD be mutated if leadership held.
      vi.mocked(roomService.checkPresence).mockResolvedValue(false);
      // Leadership CAS: renewed during read phase, before room 1 mutation,
      // after room 1 presence re-check, then lost before room 2 mutation.
      redis.renewLease
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await (service as any).sweep("node-a:5");

      // Room 1 mutated exactly once; room 2 never mutated (sweep aborted).
      expect(roomService.removePlayerBatch).toHaveBeenCalledTimes(1);
      expect(roomService.removePlayerBatch).toHaveBeenCalledWith(
        "r1",
        expect.anything(),
      );
      expect((service as any).leaderToken).toBeUndefined();
    });

    it("paginates through active rooms using cursor when a full page is returned", async () => {
      service.setServer(mockServer as unknown as Server);
      const page1 = Array.from({ length: 200 }, (_, i) =>
        makeActiveRoom({
          id: `r-${String(i).padStart(3, "0")}`,
          createdAt: new Date(),
        }),
      );
      const page2 = [makeActiveRoom({ id: "r-200", createdAt: new Date() })];
      vi.mocked(roomService.getActiveRooms)
        .mockResolvedValueOnce(page1)
        .mockResolvedValueOnce(page2);

      await (service as any).sweep("node-a:5");

      expect(roomService.getActiveRooms).toHaveBeenCalledTimes(2);
      expect(roomService.getActiveRooms).toHaveBeenNthCalledWith(1, {
        limit: 200,
      });
      expect(roomService.getActiveRooms).toHaveBeenNthCalledWith(2, {
        limit: 200,
        cursor: "r-199",
      });
    });

    it("uses checkPresenceBatch (and re-checks stale IDs right before mutating) instead of N+1 checkPresence calls", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rBatch",
          players: [{ userId: "host1" }, { userId: "p2" }, { userId: "p3" }],
        }),
      ]);
      vi.mocked(roomService.checkPresenceBatch)
        .mockResolvedValueOnce(
          new Map([
            ["host1", true],
            ["p2", false],
            ["p3", true],
          ]),
        )
        .mockResolvedValueOnce(new Map([["p2", false]]));

      await (service as any).sweep("node-a:5");

      expect(roomService.checkPresenceBatch).toHaveBeenCalledTimes(2);
      expect(roomService.checkPresenceBatch).toHaveBeenNthCalledWith(
        1,
        "rBatch",
        ["host1", "p2", "p3"],
      );
      expect(roomService.checkPresenceBatch).toHaveBeenNthCalledWith(
        2,
        "rBatch",
        ["p2"],
      );
      expect(roomService.checkPresence).not.toHaveBeenCalled();
      expect(roomService.removePlayerBatch).toHaveBeenCalledWith("rBatch", [
        "p2",
      ]);
    });

    it("skips disbanding a private room when the host reconnects before the mutation phase runs", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rPriv", {
        hostId: "host1",
        strikes: 1,
      });
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rPriv",
          type: "PRIVATE",
          hostId: "host1",
          players: [{ userId: "host1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresenceBatch)
        // Initial bounded read sees host absent
        .mockResolvedValueOnce(
          new Map([
            ["host1", false],
            ["p2", true],
          ]),
        )
        // Re-check immediately before mutation sees host reconnected
        .mockResolvedValueOnce(new Map([["host1", true]]));

      await (service as any).sweep("node-a:5");

      expect(roomService.disbandRoom).not.toHaveBeenCalled();
      expect((service as any).hostStaleStrikes.has("rPriv")).toBe(false);
    });

    it("does not clear obsolete host strikes when the sweep aborts mid-way due to leadership loss", async () => {
      service.setServer(mockServer as unknown as Server);
      (service as any).hostStaleStrikes.set("rUntouched", {
        hostId: "host9",
        strikes: 1,
      });
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({ id: "r1", code: "ROOM1" }),
      ]);
      vi.mocked(roomService.checkPresenceBatch).mockResolvedValueOnce(
        new Map([
          ["p1", false],
          ["p2", false],
        ]),
      );
      redis.renewLease.mockResolvedValueOnce(false);

      await (service as any).sweep("node-a:5");

      expect((service as any).hostStaleStrikes.has("rUntouched")).toBe(true);
    });

    it("skips checkPresenceBatch when a room contains only bots", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rBots",
          players: [
            { userId: "bot1", user: { isBot: true, guestId: null } },
            { userId: "bot2", user: { isBot: false, guestId: "bot_2" } },
          ],
        }),
      ]);

      await (service as any).sweep("node-a:5");

      expect(roomService.checkPresenceBatch).not.toHaveBeenCalled();
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
    });

    it("aborts checkEligibleRoomsBounded mid-read-phase when leadership is lost between chunks", async () => {
      service.setServer(mockServer as unknown as Server);
      // 11 rooms -> 2 chunks (10 + 1)
      const rooms = Array.from({ length: 11 }, (_, i) =>
        makeActiveRoom({
          id: `r-chunk-${i}`,
          code: `C${i}`,
          players: [{ userId: "p1" }, { userId: "p2" }],
        }),
      );
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce(rooms);
      vi.mocked(roomService.checkPresenceBatch).mockResolvedValue(
        new Map([
          ["p1", false],
          ["p2", false],
        ]),
      );
      // First chunk holds leadership; second chunk loses leadership.
      redis.renewLease.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      await (service as any).sweep("node-a:5");

      // Only the 10 rooms from chunk 1 were read; chunk 2 was skipped and no mutation ran.
      expect(roomService.checkPresenceBatch).toHaveBeenCalledTimes(10);
      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect((service as any).leaderToken).toBeUndefined();
    });

    it("prunes hostStaleStrikes when a room disappears or its host changes", () => {
      (service as any).hostStaleStrikes.set("rGone", {
        hostId: "h1",
        count: 1,
      });
      (service as any).hostStaleStrikes.set("rNewHost", {
        hostId: "h1",
        count: 2,
      });
      (service as any).hostStaleStrikes.set("rKeep", {
        hostId: "h3",
        count: 1,
      });

      (service as any).cleanupObsoleteHostStrikes([
        makeActiveRoom({ id: "rNewHost", hostId: "h2" }),
        makeActiveRoom({ id: "rKeep", hostId: "h3" }),
      ]);

      expect((service as any).hostStaleStrikes.has("rGone")).toBe(false);
      expect((service as any).hostStaleStrikes.has("rNewHost")).toBe(false);
      expect((service as any).hostStaleStrikes.has("rKeep")).toBe(true);
    });

    it("skips mutation when fresh presence re-check shows all stale players reconnected", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rRecheck",
          type: "PRIVATE",
          hostId: "h1",
          players: [{ userId: "h1" }, { userId: "p2" }],
        }),
      ]);
      // Initial read phase says p2 is stale; pre-mutation re-check says p2 is back online.
      vi.mocked(roomService.checkPresenceBatch)
        .mockResolvedValueOnce(
          new Map([
            ["h1", true],
            ["p2", false],
          ]),
        )
        .mockResolvedValueOnce(new Map([["p2", true]]));

      await (service as any).sweep("node-a:5");

      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect((service as any).hostStaleStrikes.has("rRecheck")).toBe(false);
    });

    it("aborts mutation when leadership is lost after fresh presence re-check", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rLostAfterRecheck",
          players: [{ userId: "h1" }, { userId: "p2" }],
        }),
      ]);
      vi.mocked(roomService.checkPresenceBatch).mockResolvedValue(
        new Map([
          ["h1", true],
          ["p2", false],
        ]),
      );
      // Chunk check -> true, pre-recheck stillLeader -> true, post-recheck stillLeader -> false.
      redis.renewLease
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      (service as any).leaderToken = "node-a:5";

      await (service as any).sweep("node-a:5");

      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect((service as any).leaderToken).toBeUndefined();
    });

    it("logs unexpected outer error in disconnectStaleInGamePlayers", async () => {
      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});
      const badIds = {
        reduce: () => {
          throw new Error("unexpected reduce boom");
        },
      };

      await (service as any).handleStaleInGamePlayers(
        makeActiveRoom({
          id: "rOuterErr",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m1",
        }),
        badIds,
      );

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Unexpected error during stale players disconnection sweep",
        ),
        expect.any(Error),
      );
      errorSpy.mockRestore();
    });

    it("stops processing subsequent rooms in the reduce chain after mid-sweep demotion", async () => {
      service.setServer(mockServer as unknown as Server);
      vi.mocked(roomService.getActiveRooms).mockResolvedValueOnce([
        makeActiveRoom({
          id: "rDemote1",
          code: "D1",
          players: [{ userId: "h1" }, { userId: "p2" }],
        }),
        makeActiveRoom({
          id: "rDemote2",
          code: "D2",
          players: [{ userId: "h2" }, { userId: "p3" }],
        }),
      ]);
      vi.mocked(roomService.checkPresenceBatch).mockResolvedValue(
        new Map([
          ["h1", true],
          ["p2", false],
          ["h2", true],
          ["p3", false],
        ]),
      );
      // Read phase chunk check -> true, then mutation phase room 1 -> false (demoted).
      redis.renewLease.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      (service as any).leaderToken = "node-a:5";

      await (service as any).sweep("node-a:5");

      expect(roomService.removePlayerBatch).not.toHaveBeenCalled();
      expect((service as any).leaderToken).toBeUndefined();
    });
  });
});
