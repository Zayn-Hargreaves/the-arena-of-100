import { Socket } from "socket.io";
import {
  ServerEvent,
  ErrorCode,
  ERROR_MESSAGES,
  ERROR_MESSAGE_KEYS,
} from "@arena/shared";
import { AuthHandler } from "./auth.handler";
import { AuthService } from "../../modules/auth/auth.service";
import { RoomService } from "../../modules/room/room.service";
import { MatchService } from "../../modules/match/match.service";
import { GameLoopService } from "../../modules/match/game-loop.service";
import { LobbyCountdownService } from "../../modules/match/lobby-countdown.service";
import { PresenceService } from "../../modules/match/presence.service";
import { MatchCommandService } from "../../modules/match/match-command.service";
import { ClusterService } from "../../modules/cluster/cluster.service";

describe("AuthHandler", () => {
  let handler: AuthHandler;
  let authService: AuthService;
  let roomService: RoomService;
  let matchService: MatchService;
  let gameLoopService: GameLoopService;
  let lobbyCountdownService: LobbyCountdownService;
  let presenceService: PresenceService;
  let matchCommand: MatchCommandService;
  let cluster: ClusterService;
  let client: Socket;

  let mockSockets: Map<string, any>;

  beforeEach(() => {
    authService = { verifyToken: vi.fn() } as unknown as AuthService;
    roomService = {
      getUserActiveRooms: vi.fn().mockResolvedValue([]),
    } as unknown as RoomService;
    matchService = {
      getStateMachine: vi.fn(),
      getActiveRoomIdByMatchId: vi
        .fn()
        .mockImplementation(async (matchId: string) => {
          const activeRooms =
            (await roomService.getUserActiveRooms("any")) ?? [];
          const found = activeRooms.find(
            (rp: { room?: { currentMatchId?: string | null; id?: string } }) =>
              rp.room?.currentMatchId === matchId,
          );
          return found?.room?.id;
        }),
      persistStateMachine: vi.fn(),
      isOwnedMatch: vi.fn().mockReturnValue(false),
      evictStateMachine: vi.fn(),
    } as unknown as MatchService;
    gameLoopService = {
      handlePlayerDisconnect: vi.fn(),
    } as unknown as GameLoopService;
    lobbyCountdownService = {
      getCountdownEnd: vi.fn().mockResolvedValue(null),
    } as unknown as LobbyCountdownService;
    presenceService = {
      isPresent: vi.fn().mockResolvedValue(true),
      arePresent: vi
        .fn()
        .mockImplementation(
          async (_roomId: string, userIds: string[]) =>
            new Map(userIds.map((id) => [id, true])),
        ),
      updatePresence: vi.fn().mockResolvedValue(undefined),
    } as unknown as PresenceService;
    matchCommand = {
      forward: vi.fn().mockResolvedValue(undefined),
      waitForApplied: vi.fn().mockResolvedValue(true),
    } as unknown as MatchCommandService;
    cluster = { nodeId: "node-a" } as unknown as ClusterService;
    handler = new AuthHandler(
      authService,
      roomService,
      matchService,
      gameLoopService,
      lobbyCountdownService,
      presenceService,
      matchCommand,
      cluster,
    );
    mockSockets = new Map();
    client = {
      id: "socket-1",
      emit: vi.fn(),
      disconnect: vi.fn(),
      join: vi.fn(),
      leave: vi.fn(),
      data: {},
      // Default empty rooms set — tests that exercise the sync
      // `client.leave(room:*)` cleanup override this with the rooms
      // they expect the socket to be joined to.
      rooms: new Set<string>(),
      nsp: {
        sockets: mockSockets,
        // Required for handleDisconnect's match-notification path.
        server: { to: vi.fn() },
      },
    } as unknown as Socket;
  });

  describe("handleAuthenticate", () => {
    it("sets client data and emits AUTHENTICATED on valid token", async () => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });

      await handler.handleAuthenticate(client, { token: "valid-token" });

      expect(client.data.userId).toBe("u1");
      expect(client.data.username).toBe("Alice");
      expect(client.emit).toHaveBeenCalledWith(ServerEvent.AUTHENTICATED, {
        userId: "u1",
        username: "Alice",
      });
    });

    it("emits error on invalid token", async () => {
      vi.mocked(authService.verifyToken).mockImplementation(() => {
        throw new Error("Invalid token");
      });

      await handler.handleAuthenticate(client, { token: "bad" });

      expect(client.emit).toHaveBeenCalledWith(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: ERROR_MESSAGES[ErrorCode.INVALID_TOKEN],
      });
    });

    it("handles non-Error thrown values", async () => {
      vi.mocked(authService.verifyToken).mockImplementation(() => {
        throw "string error";
      });

      await handler.handleAuthenticate(client, { token: "bad" });

      expect(client.emit).toHaveBeenCalledWith(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: ERROR_MESSAGES[ErrorCode.INVALID_TOKEN],
      });
    });

    // L2 fix: when the validation pipe (WsValidationPipe) throws
    // a `WsValidationError` (a `RoomError` with code
    // `INVALID_PAYLOAD`), the handler surfaces that error code
    // directly to the client instead of mapping it to the
    // generic `INVALID_TOKEN`. The client can then distinguish
    // "your payload is malformed" from "your token is bad" and
    // fix the right thing.
    //
    // In the spec we call `handleAuthenticate` directly (the
    // pipe runs at the gateway layer, before the handler), so
    // we exercise the handler's catch by mocking `verifyToken`
    // to throw the same `RoomError(INVALID_PAYLOAD)` that the
    // pipe would have thrown.
    it("emits INVALID_PAYLOAD (not INVALID_TOKEN) when a RoomError(INVALID_PAYLOAD) bubbles up", async () => {
      const { RoomError } = await import("@arena/shared");
      vi.mocked(authService.verifyToken).mockImplementation(() => {
        throw new RoomError(ErrorCode.INVALID_PAYLOAD, "Missing token");
      });

      await handler.handleAuthenticate(client, { token: "bad" });

      // The handler must emit the payload-shape error, NOT
      // the generic INVALID_TOKEN, so the client knows to
      // fix the request shape rather than the credentials.
      expect(client.emit).toHaveBeenCalledWith(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_PAYLOAD,
        message: expect.stringContaining("Missing token"),
      });
      // Defensive: the handler must NOT have emitted
      // INVALID_TOKEN. A regression to the old code that
      // would map every error to INVALID_TOKEN would fail
      // this assertion.
      const emitCalls = vi.mocked(client.emit).mock.calls;
      const invalidTokenEmits = emitCalls.filter(
        (call) =>
          call[0] === ServerEvent.ERROR &&
          (call[1] as { code: string }).code === ErrorCode.INVALID_TOKEN,
      );
      expect(invalidTokenEmits).toHaveLength(0);
    });

    it("kicks previous socket connection when same user authenticates", async () => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });

      const oldSocket = {
        id: "socket-old",
        emit: vi.fn(),
        disconnect: vi.fn(),
        join: vi.fn(),
        leave: vi.fn(),
        data: { userId: "u1" },
        nsp: { sockets: mockSockets },
      } as unknown as Socket;
      mockSockets.set(oldSocket.id, oldSocket);

      // First authentication
      await handler.handleAuthenticate(oldSocket, { token: "t1" });

      // Second authentication with same userId on different socket
      const newSocket = {
        id: "socket-new",
        emit: vi.fn(),
        disconnect: vi.fn(),
        join: vi.fn(),
        leave: vi.fn(),
        data: {},
        nsp: { sockets: mockSockets },
      } as unknown as Socket;
      mockSockets.set(newSocket.id, newSocket);

      await handler.handleAuthenticate(newSocket, { token: "t2" });

      // Verify old socket was kicked
      expect(oldSocket.emit).toHaveBeenCalledWith(ServerEvent.ERROR, {
        code: ErrorCode.UNAUTHORIZED,
        message: ERROR_MESSAGES[ErrorCode.UNAUTHORIZED],
      });
      expect(oldSocket.disconnect).toHaveBeenCalledWith(true);

      // Verify new socket authenticated successfully
      expect(newSocket.data.userId).toBe("u1");
      expect(newSocket.emit).toHaveBeenCalledWith(ServerEvent.AUTHENTICATED, {
        userId: "u1",
        username: "Alice",
      });
    });

    it("cleans up previous user mapping when same socket re-authenticates as a different user", async () => {
      // C3/previousUserId branch: when a socket was previously
      // authenticated as user "u1" and then re-authenticates as
      // "u2", the handler must clean up u1's tracked connection
      // (connectedPlayers + connectionGeneration) and notify u1's
      // active matches of the disconnect.
      vi.mocked(authService.verifyToken)
        .mockReturnValueOnce({
          userId: "u1",
          username: "Alice",
          role: "GUEST" as any,
        })
        .mockReturnValueOnce({
          userId: "u2",
          username: "Bob",
          role: "GUEST" as any,
        });

      // First auth as u1 — client is joined to room:r1 so the
      // disconnect cleanup will leave it. Empty rooms mock for the
      // first auth's syncReconnection.
      (client as any).rooms = new Set<string>(["socket-1", "room:r1"]);
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValueOnce([]);
      await handler.handleAuthenticate(client, { token: "t1" });
      expect(client.data.userId).toBe("u1");

      // Mock getUserActiveRooms for u1's disconnect cleanup
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValueOnce([
        {
          room: { id: "r1", currentMatchId: "m1" },
        },
      ] as any);

      // Re-authenticate the SAME socket as u2
      await handler.handleAuthenticate(client, { token: "t2" });

      // u1's active rooms should have been notified of disconnect
      expect(roomService.getUserActiveRooms).toHaveBeenCalledWith("u1");
      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
        "m1",
        "u1",
        expect.anything(),
      );

      // The socket must leave every room channel u1 was joined to so
      // the reused client cannot receive broadcasts for the old user.
      expect(client.leave).toHaveBeenCalledWith("room:r1");

      // Socket now belongs to u2
      expect(client.data.userId).toBe("u2");
      expect(client.data.username).toBe("Bob");
      expect(client.emit).toHaveBeenCalledWith(ServerEvent.AUTHENTICATED, {
        userId: "u2",
        username: "Bob",
      });

      // u1's mapping should be cleaned up
      expect((handler as any).connectedPlayers.has("u1")).toBe(false);
      expect((handler as any).connectionGeneration.has("u1")).toBe(false);
      // u2's mapping should exist
      expect((handler as any).connectedPlayers.get("u2")).toBe(client.id);
    });

    it("skips user-switch cleanup when previousUserId matches the new decoded userId", async () => {
      // Edge case: the socket's client.data.userId is already the
      // same as the newly decoded userId. The previousUserId check
      // must NOT fire handleTrackedUserSwitchDisconnect.
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });

      // First auth
      await handler.handleAuthenticate(client, { token: "t1" });
      expect(client.data.userId).toBe("u1");

      // Record call count after first auth (syncReconnection calls getUserActiveRooms)
      const callsAfterFirst = vi.mocked(gameLoopService.handlePlayerDisconnect)
        .mock.calls.length;

      // Re-authenticate the SAME socket with the SAME user
      await handler.handleAuthenticate(client, { token: "t1" });

      // handlePlayerDisconnect should NOT have been called again —
      // same user means the previousUserId branch is skipped entirely.
      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledTimes(
        callsAfterFirst,
      );
    });

    // Regression for the reconnect-during-await race in
    // handleTrackedUserSwitchDisconnect: when a new socket
    // authenticates as the same user during the awaited
    // getUserActiveRooms call, the match-notify path must be
    // skipped (the new socket's session is canonical). Without
    // the re-check of `connectedPlayers.has(userId)`, the old
    // socket's disconnect would propagate to the state machine
    // and mark a live player as DISCONNECTED.
    it("skips handlePlayerDisconnect when a newer socket authenticates during the awaited disconnect cleanup", async () => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u-race",
        username: "Alice",
        role: "GUEST" as any,
      });

      // First socket authenticates as u-race.
      const socket1 = {
        id: "socket-1",
        emit: vi.fn(),
        disconnect: vi.fn(),
        join: vi.fn(),
        leave: vi.fn(),
        data: {},
        // Simulate the socket having been joined to r1 so the
        // sync leave loop has something to iterate.
        rooms: new Set<string>(["socket-1", "room:r1"]),
        nsp: { sockets: mockSockets, server: { to: vi.fn() } },
      } as unknown as Socket;
      mockSockets.set(socket1.id, socket1);
      await handler.handleAuthenticate(socket1, { token: "t1" });
      expect((handler as any).connectedPlayers.get("u-race")).toBe(socket1.id);

      // Drive handleDisconnect on socket1 — but do NOT await it yet
      // because we want to interleave a re-authenticate during the
      // awaited getUserActiveRooms. We mock getUserActiveRooms to
      // expose a controllable promise so the interleaving is
      // deterministic.
      let resolveGetRooms!: (rooms: any) => void;
      const getRoomsPromise = new Promise<any>((resolve) => {
        resolveGetRooms = resolve;
      });
      vi.mocked(roomService.getUserActiveRooms).mockReturnValueOnce(
        getRoomsPromise as any,
      );

      const disconnectPromise = handler.handleDisconnect(socket1);

      // While handleDisconnect is awaiting getUserActiveRooms,
      // simulate a NEW socket authenticating as u-race. This
      // populates connectedPlayers[u-race] again.
      const socket2 = {
        id: "socket-2",
        emit: vi.fn(),
        disconnect: vi.fn(),
        join: vi.fn(),
        leave: vi.fn(),
        data: {},
        nsp: { sockets: mockSockets, server: { to: vi.fn() } },
      } as unknown as Socket;
      mockSockets.set(socket2.id, socket2);
      await handler.handleAuthenticate(socket2, { token: "t2" });
      expect((handler as any).connectedPlayers.get("u-race")).toBe(socket2.id);

      // Now resolve the pending getUserActiveRooms with an active
      // match. The re-check inside the notify loop must see that
      // connectedPlayers[u-race] is non-empty (a new socket took
      // over) and skip handlePlayerDisconnect.
      resolveGetRooms([{ room: { id: "r1", currentMatchId: "m1" } }]);
      await disconnectPromise;

      // The new session must NOT be marked as DISCONNECTED — the
      // notify path was correctly skipped because a newer socket
      // took over u-race during the await.
      expect(gameLoopService.handlePlayerDisconnect).not.toHaveBeenCalled();
      // socket1 was still told to leave the room channel (sync,
      // before the await), so a future broadcast for the old user
      // does not reach this reused socket.
      expect(socket1.leave).toHaveBeenCalledWith("room:r1");
    });
  });

  describe("handleDisconnect", () => {
    it("removes player from connected map on disconnect", async () => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });
      await handler.handleAuthenticate(client, { token: "t" });

      handler.handleDisconnect(client);

      // Authenticate again with new socket to verify old mapping removed
      const client2 = {
        id: "socket-2",
        emit: vi.fn(),
        join: vi.fn(),
        leave: vi.fn(),
        data: {},
        nsp: {
          sockets: mockSockets,
        },
      } as unknown as Socket;
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });
      await handler.handleAuthenticate(client2, { token: "t" });
      expect(client2.data.userId).toBe("u1");
    });

    it("handles disconnect for unknown socket gracefully", () => {
      expect(() => handler.handleDisconnect(client)).not.toThrow();
    });

    it("does not delete mapping if active session socket ID is different", async () => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });

      const oldSocket = {
        id: "socket-old",
        emit: vi.fn(),
        disconnect: vi.fn(),
        join: vi.fn(),
        data: { userId: "u1" },
        nsp: { sockets: mockSockets },
      } as unknown as Socket;
      mockSockets.set(oldSocket.id, oldSocket);

      // Authenticate old socket
      await handler.handleAuthenticate(oldSocket, { token: "t1" });

      // Authenticate new socket
      const newSocket = {
        id: "socket-new",
        emit: vi.fn(),
        disconnect: vi.fn(),
        join: vi.fn(),
        leave: vi.fn(),
        data: { userId: "u1" },
        nsp: { sockets: mockSockets },
      } as unknown as Socket;
      mockSockets.set(newSocket.id, newSocket);
      await handler.handleAuthenticate(newSocket, { token: "t2" });

      // Trigger disconnect on old socket
      handler.handleDisconnect(oldSocket);

      // Try authenticating a third socket.
      // If the map entry was deleted, the kick logic wouldn't run.
      // We check that the mapping still exists by showing newSocket is still in the map and will be kicked if we connect socket3
      const thirdSocket = {
        id: "socket-third",
        emit: vi.fn(),
        disconnect: vi.fn(),
        join: vi.fn(),
        leave: vi.fn(),
        data: {},
        nsp: { sockets: mockSockets },
      } as unknown as Socket;
      mockSockets.set(thirdSocket.id, thirdSocket);

      await handler.handleAuthenticate(thirdSocket, { token: "t3" });

      // newSocket should have been kicked because it was still in the map
      expect(newSocket.disconnect).toHaveBeenCalledWith(true);
    });

    it("notifies active matches of player disconnect", async () => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });
      await handler.handleAuthenticate(client, { token: "t" });

      (client.nsp as any).server = { to: vi.fn() } as any;

      vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
        {
          joinedAt: new Date(),
          room: {
            id: "r1",
            currentMatchId: "m1",
          },
        },
      ] as any);

      await handler.handleDisconnect(client);

      expect(roomService.getUserActiveRooms).toHaveBeenCalledWith("u1");
      expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
        "m1",
        "u1",
        client.nsp.server,
      );
    });

    it("handles getUserActiveRooms error on disconnect gracefully", async () => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });
      await handler.handleAuthenticate(client, { token: "t" });

      vi.mocked(roomService.getUserActiveRooms).mockRejectedValue(
        new Error("db failure"),
      );

      const warnSpy = vi.spyOn(handler["logger"], "warn");

      await expect(handler.handleDisconnect(client)).resolves.not.toThrow();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to notify match of disconnect for u1"),
        expect.any(Error),
      );
    });
  });

  describe("reconnection sync", () => {
    beforeEach(() => {
      vi.mocked(authService.verifyToken).mockReturnValue({
        userId: "u1",
        username: "Alice",
        role: "GUEST" as any,
      });
    });

    it("rejoins active rooms after authentication", async () => {
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
        {
          joinedAt: new Date(),
          room: {
            id: "r1",
            code: "ABC",
            type: "PUBLIC",
            status: "WAITING",
            hostId: "u1",
            hostVersion: 2,
            maxPlayers: 100,
            currentMatchId: null,
            players: [{ userId: "u1", user: { username: "Alice" } }],
          },
        },
      ] as any);

      await handler.handleAuthenticate(client, { token: "t" });

      expect(client.join).toHaveBeenCalledWith("room:r1");
      expect(presenceService.updatePresence).toHaveBeenCalledWith("r1", "u1");
      // updatePresence must run before the ROOM_JOINED emit so the player
      // list sent to the client reflects the user as online.
      const updatePresenceOrder = vi.mocked(presenceService.updatePresence).mock
        .invocationCallOrder[0];
      const emitOrder = (client.emit as any).mock.invocationCallOrder.find(
        (n: number) => n > updatePresenceOrder,
      );
      expect(updatePresenceOrder).toBeDefined();
      expect(emitOrder).toBeDefined();
      expect(updatePresenceOrder).toBeLessThan(emitOrder as number);
      expect(presenceService.arePresent).toHaveBeenCalledTimes(1);
      expect(presenceService.arePresent).toHaveBeenCalledWith("r1", ["u1"]);
      expect(presenceService.isPresent).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          roomId: "r1",
          code: "ABC",
          hostId: "u1",
          hostVersion: 2,
          roomType: "PUBLIC",
          roomStatus: "WAITING",
          players: expect.arrayContaining([
            expect.objectContaining({
              playerId: "u1",
              playerName: "Alice",
              isOnline: true,
            }),
          ]),
        }),
      );
    });

    it("emits snapshot, restores player status to active, and persists state machine when active match exists", async () => {
      const snapshot = { matchId: "m1", status: "ROUND_ACTIVE" };
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
        {
          joinedAt: new Date(),
          room: {
            id: "r1",
            code: "ABC",
            currentMatchId: "m1",
            players: [{ userId: "u1", user: { username: "Alice" } }],
          },
        },
      ] as any);

      const mockStateMachine = {
        reconnectPlayer: vi.fn(),
        getHeadSeqNo: vi.fn().mockReturnValue(17),
        getSnapshot: vi.fn().mockReturnValue(snapshot),
      };
      vi.mocked(matchService.getStateMachine).mockResolvedValue(
        mockStateMachine as any,
      );
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("APPLIED");

      await handler.handleAuthenticate(client, { token: "t" });

      expect(matchCommand.forward).toHaveBeenCalledWith(
        expect.objectContaining({
          schemaVersion: 1,
          matchId: "m1",
          emittedByNodeId: "node-a",
          body: { type: "player_reconnect", userId: "u1" },
        }),
      );
      const forwardedEnv = vi.mocked(matchCommand.forward).mock.calls[0][0];
      expect(matchCommand.waitForApplied).toHaveBeenCalledWith(
        "m1",
        forwardedEnv.eventId,
      );
      expect(matchService.evictStateMachine).toHaveBeenCalledWith("m1");
      expect(mockStateMachine.reconnectPlayer).not.toHaveBeenCalled();
      expect(matchService.persistStateMachine).not.toHaveBeenCalled();
      expect(mockStateMachine.getSnapshot).toHaveBeenCalledWith(17, "u1");
      expect(client.emit).toHaveBeenCalledWith(ServerEvent.SNAPSHOT, snapshot);
    });

    it("skips presence lookup when most recent room has no players", async () => {
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
        {
          joinedAt: new Date(),
          room: {
            id: "r-empty",
            code: "EMP",
            currentMatchId: null,
            players: [],
          },
        },
      ] as any);

      await handler.handleAuthenticate(client, { token: "t" });

      expect(presenceService.arePresent).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          roomId: "r-empty",
          players: [],
        }),
      );
    });

    it("aborts snapshot emit if socket auth changes while waitForApplied is pending", async () => {
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
        {
          joinedAt: new Date(),
          room: {
            id: "r1",
            code: "ABC",
            currentMatchId: "m1",
            players: [{ userId: "u1", user: { username: "Alice" } }],
          },
        },
      ] as any);
      vi.mocked(matchCommand.waitForApplied).mockImplementationOnce(
        async () => {
          // Simulate socket re-authentication / disconnect during waitForApplied.
          client.data.userId = "other-user";
          return true;
        },
      );

      await handler.handleAuthenticate(client, { token: "t" });

      expect(matchCommand.waitForApplied).toHaveBeenCalled();
      expect(matchService.evictStateMachine).not.toHaveBeenCalled();
      expect(matchService.getStateMachine).not.toHaveBeenCalled();
      expect(client.emit).not.toHaveBeenCalledWith(
        ServerEvent.SNAPSHOT,
        expect.anything(),
      );
    });

    it("skips emitting SNAPSHOT when waitForApplied returns false (timeout or Redis failure)", async () => {
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
        {
          joinedAt: new Date(),
          room: {
            id: "r1",
            code: "ABC",
            currentMatchId: "m1",
            players: [{ userId: "u1", user: { username: "Alice" } }],
          },
        },
      ] as any);
      vi.mocked(matchCommand.waitForApplied).mockResolvedValueOnce(false);
      const warnSpy = vi.spyOn(
        (handler as unknown as { logger: { warn: (...a: unknown[]) => void } })
          .logger,
        "warn",
      );

      await handler.handleAuthenticate(client, { token: "t" });

      expect(matchCommand.waitForApplied).toHaveBeenCalled();
      expect(matchService.evictStateMachine).toHaveBeenCalledWith("m1");
      expect(matchService.getStateMachine).not.toHaveBeenCalled();
      expect(client.emit).not.toHaveBeenCalledWith(
        ServerEvent.SNAPSHOT,
        expect.anything(),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("skipping stale SNAPSHOT"),
      );
    });

    it("skips forwarding player_reconnect when match is no longer active", async () => {
      vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
        {
          joinedAt: new Date(),
          room: {
            id: "r1",
            code: "ABC",
            currentMatchId: "m-finished",
            players: [{ userId: "u1", user: { username: "Alice" } }],
          },
        },
      ] as any);
      vi.mocked(matchService.getActiveRoomIdByMatchId).mockResolvedValueOnce(
        undefined,
      );

      await handler.handleAuthenticate(client, { token: "t" });

      expect(matchService.getActiveRoomIdByMatchId).toHaveBeenCalledWith(
        "m-finished",
      );
      expect(matchCommand.forward).not.toHaveBeenCalled();
      expect(matchCommand.waitForApplied).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          roomId: "r1",
          code: "ABC",
          currentMatchId: "m-finished",
        }),
      );
    });

    it("handles reconnection errors gracefully", async () => {
      vi.mocked(roomService.getUserActiveRooms).mockRejectedValue(
        new Error("db error"),
      );

      await expect(
        handler.handleAuthenticate(client, { token: "t" }),
      ).resolves.not.toThrow();
      // Auth still succeeded
      expect(client.data.userId).toBe("u1");
    });

    // ---- C3 fix: multi-room reconnection ----
    describe("C3: multi-room reconnection", () => {
      it("joins ALL active rooms' channels, not just the most recent", async () => {
        // C3 fix: previously the reconnect path took the single most
        // recent active room and re-joined only its channel. A user
        // with RoomPlayer rows in two rooms (e.g. an IN_GAME match
        // and a public lobby) would silently stop receiving
        // broadcasts from the dropped room. The fix joins all
        // channels and reconnects the player to every live match's
        // state machine.
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            joinedAt: new Date("2026-06-14T10:00:00Z"),
            room: {
              id: "r1",
              code: "MATCH",
              type: "PRIVATE",
              status: "IN_GAME",
              hostId: "u1",
              maxPlayers: 100,
              currentMatchId: "m1",
              players: [{ userId: "u1", user: { username: "Alice" } }],
            },
          },
          {
            joinedAt: new Date("2026-06-14T10:05:00Z"),
            room: {
              id: "r2",
              code: "LOBBY",
              type: "PUBLIC",
              status: "WAITING",
              hostId: "u2",
              currentMatchId: null,
              players: [
                { userId: "u1", user: { username: "Alice" } },
                { userId: "u2", user: { username: "Bob" } },
              ],
            },
          },
        ] as any);
        const mockSm1 = {
          reconnectPlayer: vi.fn(),
          getHeadSeqNo: vi.fn().mockReturnValue(0),
          getSnapshot: vi.fn().mockReturnValue({ matchId: "m1" }),
        };
        vi.mocked(matchService.getStateMachine).mockResolvedValue(
          mockSm1 as any,
        );

        await handler.handleAuthenticate(client, { token: "t" });

        // The socket is joined to BOTH room channels, AND to its
        // per-player `player:${userId}` channel (B4b — submitter-private
        // destination for ANSWER_RESULT). join() is called three times.
        const joinedChannels = (client.join as any).mock.calls.map(
          (call: unknown[]) => call[0],
        );
        expect(joinedChannels).toContain("room:r1");
        expect(joinedChannels).toContain("room:r2");
        expect(joinedChannels).toContain("player:u1");
        expect(joinedChannels).toHaveLength(3);

        // C3 + presence fix: updatePresence is called for EVERY
        // rejoined room, not just the most recent. The sweeper
        // uses the presence key to mark non-reconnected players
        // stale, so all rooms' presence records must be refreshed
        // on reconnect. We don't assume the call order.
        const presenceCalls = vi.mocked(presenceService.updatePresence).mock
          .calls;
        const presenceRooms = presenceCalls.map(
          (call) => (call[0] as string) ?? "",
        );
        expect(presenceRooms).toContain("r1");
        expect(presenceRooms).toContain("r2");
        expect(presenceCalls).toHaveLength(2);

        // The match reconnect command is forwarded to the owner for r1.
        expect(matchCommand.forward).toHaveBeenCalledWith(
          expect.objectContaining({
            matchId: "m1",
            emittedByNodeId: "node-a",
            body: { type: "player_reconnect", userId: "u1" },
          }),
        );
        expect(mockSm1.reconnectPlayer).not.toHaveBeenCalled();
        expect(matchService.persistStateMachine).not.toHaveBeenCalled();

        expect(presenceService.arePresent).toHaveBeenCalledTimes(1);
        expect(presenceService.arePresent).toHaveBeenCalledWith("r2", [
          "u1",
          "u2",
        ]);
        expect(presenceService.isPresent).not.toHaveBeenCalled();

        // ROOM_JOINED is emitted ONCE — for the most recent room
        // (r2, joinedAt=10:05). The web store has a single
        // `room` slot; emitting twice would race and clobber.
        const roomJoinedCalls = (client.emit as any).mock.calls.filter(
          (call: unknown[]) => call[0] === ServerEvent.ROOM_JOINED,
        );
        expect(roomJoinedCalls).toHaveLength(1);
        expect(roomJoinedCalls[0][1]).toEqual(
          expect.objectContaining({ roomId: "r2", code: "LOBBY" }),
        );

        // SNAPSHOT is emitted once for the most recent room's match.
        // r2 has no currentMatchId, so no snapshot for it. r1's
        // match is also the most recent in the sort order
        // (joinedAt desc: r2 first), so r2 gets the user-facing
        // ROOM_JOINED; r1's match is not the "primary" room and
        // does not get a snapshot — the user can REQUEST_SNAPSHOT
        // on demand.
        const snapshotCalls = (client.emit as any).mock.calls.filter(
          (call: unknown[]) => call[0] === ServerEvent.SNAPSHOT,
        );
        expect(snapshotCalls).toHaveLength(0);
      });

      it("emits ROOM_JOINED + SNAPSHOT for the most recent active match", async () => {
        // Variant: the most recent room is the one WITH a current
        // matchId. ROOM_JOINED is emitted for that room, and a
        // SNAPSHOT is replayed for its match.
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            joinedAt: new Date("2026-06-14T10:00:00Z"),
            room: {
              id: "r1",
              code: "LOBBY",
              type: "PUBLIC",
              status: "WAITING",
              hostId: "u1",
              maxPlayers: 100,
              currentMatchId: null,
              players: [{ userId: "u1", user: { username: "Alice" } }],
            },
          },
          {
            joinedAt: new Date("2026-06-14T10:05:00Z"),
            room: {
              id: "r2",
              code: "MATCH",
              type: "PRIVATE",
              status: "IN_GAME",
              hostId: "u1",
              maxPlayers: 100,
              currentMatchId: "m2",
              players: [{ userId: "u1", user: { username: "Alice" } }],
            },
          },
        ] as any);
        const snapshot = { matchId: "m2", status: "ROUND_ACTIVE" };
        const mockSm = {
          reconnectPlayer: vi.fn(),
          getHeadSeqNo: vi.fn().mockReturnValue(9),
          getSnapshot: vi.fn().mockReturnValue(snapshot),
        };
        vi.mocked(matchService.getStateMachine).mockResolvedValue(
          mockSm as any,
        );

        await handler.handleAuthenticate(client, { token: "t" });

        const roomJoinedCalls = (client.emit as any).mock.calls.filter(
          (call: unknown[]) => call[0] === ServerEvent.ROOM_JOINED,
        );
        expect(roomJoinedCalls).toHaveLength(1);
        expect(roomJoinedCalls[0][1]).toEqual(
          expect.objectContaining({ roomId: "r2" }),
        );

        // Snapshot is emitted for the most recent room's match.
        const snapshotCalls = (client.emit as any).mock.calls.filter(
          (call: unknown[]) => call[0] === ServerEvent.SNAPSHOT,
        );
        expect(snapshotCalls).toHaveLength(1);
        expect(snapshotCalls[0][1]).toEqual(snapshot);
        expect(mockSm.getSnapshot).toHaveBeenCalledWith(9, "u1");
      });

      it("still works with a single active room (regression)", async () => {
        // The single-room case must still work as before.
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            joinedAt: new Date(),
            room: {
              id: "r1",
              code: "ABC",
              type: "PUBLIC",
              status: "WAITING",
              hostId: "u1",
              maxPlayers: 100,
              currentMatchId: null,
              players: [{ userId: "u1", user: { username: "Alice" } }],
            },
          },
        ] as any);

        await handler.handleAuthenticate(client, { token: "t" });

        expect(client.join).toHaveBeenCalledWith("room:r1");
        expect(client.emit).toHaveBeenCalledWith(
          ServerEvent.ROOM_JOINED,
          expect.objectContaining({ roomId: "r1" }),
        );
      });

      it("maps batched arePresent online/offline statuses into ROOM_JOINED", async () => {
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            joinedAt: new Date(),
            room: {
              id: "r-batch",
              code: "BAT",
              type: "PUBLIC",
              status: "WAITING",
              hostId: "u1",
              maxPlayers: 100,
              currentMatchId: null,
              players: [
                { userId: "u1", user: { username: "Alice" } },
                { userId: "u2", user: { username: "Bob" } },
                { userId: "u3", user: { username: "Carol" } },
              ],
            },
          },
        ] as any);
        vi.mocked(presenceService.arePresent).mockResolvedValueOnce(
          new Map([
            ["u1", true],
            ["u2", false],
          ]),
        );

        await handler.handleAuthenticate(client, { token: "t" });

        expect(presenceService.arePresent).toHaveBeenCalledTimes(1);
        expect(presenceService.arePresent).toHaveBeenCalledWith("r-batch", [
          "u1",
          "u2",
          "u3",
        ]);
        expect(client.emit).toHaveBeenCalledWith(
          ServerEvent.ROOM_JOINED,
          expect.objectContaining({
            roomId: "r-batch",
            players: [
              { playerId: "u1", playerName: "Alice", isOnline: true },
              { playerId: "u2", playerName: "Bob", isOnline: false },
              { playerId: "u3", playerName: "Carol", isOnline: false },
            ],
          }),
        );
      });

      it("returns early when the user has no active rooms", async () => {
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([]);

        await handler.handleAuthenticate(client, { token: "t" });

        // B4b: the per-player `player:${userId}` channel is always joined on
        // auth (submitter-private ANSWER_RESULT destination). Room channels
        // are NOT joined when the user has no active rooms.
        expect(client.join).toHaveBeenCalledWith("player:u1");
        expect(client.join).not.toHaveBeenCalledWith(
          expect.stringMatching(/^room:/),
        );
        expect(client.emit).not.toHaveBeenCalledWith(
          ServerEvent.ROOM_JOINED,
          expect.anything(),
        );
      });
    });

    // ---- L1 fix: stale connectedPlayers cleanup ----
    describe("L1: stale connectedPlayers cleanup", () => {
      it("removes a connectedPlayers entry when the old socket is gone from the namespace", async () => {
        // L1: if a socket was force-closed (e.g. process OOM-killed)
        // and Socket.IO cleaned up its internal map, our
        // connectedPlayers map would still hold a stale entry.
        // A subsequent authenticate would silently no-op the kick
        // and the map would grow unbounded.
        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-stale",
          username: "Stale",
          role: "GUEST" as any,
        });

        // Pre-populate connectedPlayers with a socket id that does
        // NOT exist in the namespace's socket map.
        const staleSocket = {
          id: "socket-stale-gone",
          emit: vi.fn(),
          disconnect: vi.fn(),
        } as unknown as Socket;
        (handler as any).connectedPlayers.set("u-stale", staleSocket.id);
        // Note: we do NOT add staleSocket to mockSockets.

        // New socket for the same user authenticates.
        await handler.handleAuthenticate(client, { token: "t" });

        // The new socket is the active session now.
        expect((handler as any).connectedPlayers.get("u-stale")).toBe(
          client.id,
        );
        // The stale socket was NOT kicked (it didn't exist to be kicked).
        expect(staleSocket.disconnect).not.toHaveBeenCalled();
      });
    });

    // ---- L2 fix: generation counter for socket disconnect race ----
    describe("L2: generation counter for socket disconnect race", () => {
      it("ignores a stale disconnect from a superseded socket", async () => {
        // L2: when a user opens a second tab, the first socket is
        // kicked and the connectionGeneration is bumped. The first
        // socket's eventual disconnect event should be a no-op
        // because its captured generation no longer matches the
        // live one.
        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-race",
          username: "Race",
          role: "GUEST" as any,
        });

        const socket1 = {
          id: "socket-1",
          emit: vi.fn(),
          disconnect: vi.fn(),
          join: vi.fn(),
          leave: vi.fn(),
          data: {},
          nsp: { sockets: mockSockets, server: { to: vi.fn() } },
        } as unknown as Socket;
        mockSockets.set(socket1.id, socket1);
        await handler.handleAuthenticate(socket1, { token: "t1" });

        const socket2 = {
          id: "socket-2",
          emit: vi.fn(),
          disconnect: vi.fn(),
          join: vi.fn(),
          leave: vi.fn(),
          data: {},
          nsp: { sockets: mockSockets, server: { to: vi.fn() } },
        } as unknown as Socket;
        mockSockets.set(socket2.id, socket2);
        await handler.handleAuthenticate(socket2, { token: "t2" });

        // socket1 was kicked and the generation bumped. socket2 is
        // the live one.
        const liveGen = (handler as any).connectionGeneration.get("u-race");
        const socket1Gen = (socket1 as any).data.connectionGen;
        expect(socket1Gen).toBeLessThan(liveGen);

        // Now socket1 fires its disconnect event. This is a no-op
        // because socket1's captured generation is stale.
        // We do NOT expect any match notification.
        vi.mocked(roomService.getUserActiveRooms).mockClear();
        await handler.handleDisconnect(socket1);

        // No DB lookup, no match notification.
        expect(roomService.getUserActiveRooms).not.toHaveBeenCalled();
      });

      it("processes a disconnect from the current (non-superseded) socket", async () => {
        // L2 regression: a normal disconnect from the LIVE socket
        // must still be processed (notify matches, clear the map).
        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-live",
          username: "Live",
          role: "GUEST" as any,
        });
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            room: { currentMatchId: "m-live" },
          },
        ] as any);

        await handler.handleAuthenticate(client, { token: "t" });
        await handler.handleDisconnect(client);

        // The user was removed from the map and the active match
        // was notified.
        expect((handler as any).connectedPlayers.has("u-live")).toBe(false);
        expect((handler as any).connectionGeneration.has("u-live")).toBe(false);
        expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
          "m-live",
          "u-live",
          expect.anything(),
        );
      });

      it("leaves previously joined player:* channels on reused socket re-authentication", async () => {
        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-new",
          username: "NewUser",
          role: "GUEST" as any,
        });
        (client as any).rooms = new Set([client.id, "player:u-old", "room:r1"]);

        await handler.handleAuthenticate(client, { token: "t-new" });

        expect(client.leave).toHaveBeenCalledWith("player:u-old");
        expect(client.leave).not.toHaveBeenCalledWith(client.id);
        expect(client.leave).not.toHaveBeenCalledWith("room:r1");
        expect(client.join).toHaveBeenCalledWith("player:u-new");
      });

      it("binds versioned room membership channel on reconnect and drops stale tag", async () => {
        const joinOrder: string[] = [];
        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-rec",
          username: "RecUser",
          role: "GUEST" as any,
        });
        (client as any).rooms = new Set([
          client.id,
          "room-sub:r1:u-rec:rp-stale",
        ]);
        client.join = vi.fn().mockImplementation(async (ch: string) => {
          joinOrder.push(ch);
        });
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            id: "rp-live",
            joinedAt: new Date("2026-01-01T10:00:00Z"),
            room: {
              id: "r1",
              code: "REC001",
              hostId: "u-rec",
              type: "PUBLIC",
              status: "WAITING",
              maxPlayers: 100,
              currentMatchId: null,
              players: [{ userId: "u-rec", user: { username: "RecUser" } }],
            },
          },
        ] as any);

        await handler.handleAuthenticate(client, { token: "t-rec" });

        expect(client.leave).toHaveBeenCalledWith("room-sub:r1:u-rec:rp-stale");
        expect(joinOrder).toEqual([
          "player:u-rec",
          "room-sub:r1:u-rec:rp-live",
          "room:r1",
        ]);
      });

      it("aborts superseded user A reconnection sync after user B authenticates on the same socket", async () => {
        let resolveAliceRooms!: (rooms: any[]) => void;
        const aliceRoomsPromise = new Promise<any[]>((resolve) => {
          resolveAliceRooms = resolve;
        });
        const aliceStateMachine = {
          reconnectPlayer: vi.fn(),
          getHeadSeqNo: vi.fn().mockReturnValue(7),
          getSnapshot: vi.fn().mockReturnValue({
            matchId: "match-a",
            status: "TOPIC_VOTING",
            seqNo: 7,
            myVotedTopic: "SCIENCE",
            players: [],
          }),
        };

        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        let markAliceWaiting!: () => void;
        const aliceWaiting = new Promise<void>((resolve) => {
          markAliceWaiting = resolve;
        });
        let aliceLookupCalls = 0;
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") {
              aliceLookupCalls += 1;
              // First call is Alice's syncReconnection; second call is
              // handleTrackedUserSwitchDisconnect when Bob takes over.
              if (aliceLookupCalls === 1) {
                markAliceWaiting();
                return aliceRoomsPromise;
              }
              return [];
            }
            return [];
          },
        );
        vi.mocked(matchService.getStateMachine).mockResolvedValue(
          aliceStateMachine as any,
        );

        const aliceAuthPromise = handler.handleAuthenticate(client, {
          token: "token-a",
        });
        // Wait until Alice actually reaches getUserActiveRooms.
        await aliceWaiting;

        // Bob authenticates on the same socket and has no active rooms.
        await handler.handleAuthenticate(client, { token: "token-b" });

        vi.mocked(client.emit).mockClear();
        vi.mocked(client.join).mockClear();
        vi.mocked(presenceService.updatePresence).mockClear();

        // Now Alice's delayed getUserActiveRooms resolves with an active match.
        resolveAliceRooms([
          {
            id: "rp-a",
            joinedAt: new Date("2026-01-01T10:00:00Z"),
            room: {
              id: "room-a",
              code: "ALICE1",
              hostId: "u-a",
              type: "CUSTOM",
              status: "IN_GAME",
              maxPlayers: 100,
              currentMatchId: "match-a",
              players: [{ userId: "u-a", user: { username: "Alice" } }],
            },
          },
        ]);
        await aliceAuthPromise;

        expect(client.join).not.toHaveBeenCalledWith("room:room-a");
        expect(client.join).not.toHaveBeenCalledWith(
          "room-sub:room-a:u-a:rp-a",
        );
        expect(presenceService.updatePresence).not.toHaveBeenCalled();
        expect(aliceStateMachine.reconnectPlayer).not.toHaveBeenCalled();
        expect(client.emit).not.toHaveBeenCalledWith(
          ServerEvent.ROOM_JOINED,
          expect.anything(),
        );
        expect(client.emit).not.toHaveBeenCalledWith(
          ServerEvent.SNAPSHOT,
          expect.anything(),
        );
      });

      it("leaves room channel if user B supersedes user A while A's room join is in flight", async () => {
        let resolveRoomJoin!: () => void;
        const roomJoinGate = new Promise<void>((resolve) => {
          resolveRoomJoin = resolve;
        });

        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        let aliceLookupCalls = 0;
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a" && aliceLookupCalls++ === 0) {
              return [
                {
                  id: "rp-a",
                  joinedAt: new Date("2026-01-01T10:00:00Z"),
                  room: {
                    id: "room-a",
                    code: "ALICE1",
                    hostId: "u-a",
                    type: "CUSTOM",
                    status: "WAITING",
                    maxPlayers: 100,
                    currentMatchId: null,
                    players: [{ userId: "u-a", user: { username: "Alice" } }],
                  },
                },
              ] as any;
            }
            return [];
          },
        );

        let markAliceJoining!: () => void;
        const aliceJoining = new Promise<void>((resolve) => {
          markAliceJoining = resolve;
        });
        client.join = vi.fn().mockImplementation(async (ch: string) => {
          if (ch === "room:room-a") {
            markAliceJoining();
            await roomJoinGate;
          }
        });

        const aliceAuthPromise = handler.handleAuthenticate(client, {
          token: "token-a",
        });
        // Wait until Alice actually enters client.join("room:room-a").
        await aliceJoining;

        // Bob authenticates on the same socket while Alice's room join is pending.
        await handler.handleAuthenticate(client, { token: "token-b" });

        vi.mocked(client.emit).mockClear();
        vi.mocked(client.leave).mockClear();

        // Alice's room join completes after Bob already took over the socket.
        resolveRoomJoin();
        await aliceAuthPromise;

        expect(client.leave).toHaveBeenCalledWith("room:room-a");
        expect(client.emit).not.toHaveBeenCalledWith(
          ServerEvent.ROOM_JOINED,
          expect.anything(),
        );
        expect(client.emit).not.toHaveBeenCalledWith(
          ServerEvent.SNAPSHOT,
          expect.anything(),
        );
      });

      it("does not leave a room channel when a stale sync join resolves after a newer auth epoch joined the same channel", async () => {
        let resolveStaleJoin!: () => void;
        const staleJoinGate = new Promise<void>((resolve) => {
          resolveStaleJoin = resolve;
        });
        let markStaleJoining!: () => void;
        const staleJoining = new Promise<void>((resolve) => {
          markStaleJoining = resolve;
        });

        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-same",
          username: "Same",
          role: "GUEST" as any,
        });
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            id: "rp-same",
            joinedAt: new Date("2026-01-01T10:00:00Z"),
            room: {
              id: "room-same",
              code: "SAME01",
              hostId: "u-same",
              type: "CUSTOM",
              status: "WAITING",
              maxPlayers: 100,
              currentMatchId: null,
              players: [{ userId: "u-same", user: { username: "Same" } }],
            },
          },
        ] as any);

        let roomJoinCount = 0;
        client.join = vi.fn().mockImplementation(async (ch: string) => {
          if (ch === "room:room-same") {
            roomJoinCount += 1;
            if (roomJoinCount === 1) {
              markStaleJoining();
              await staleJoinGate;
            }
          }
        });

        const firstAuth = handler.handleAuthenticate(client, {
          token: "token-1",
        });
        await staleJoining;

        // Second auth epoch for the same user joins the same room channel.
        await handler.handleAuthenticate(client, { token: "token-2" });
        vi.mocked(client.leave).mockClear();

        // First auth's delayed join finishes and must NOT leave the channel owned by epoch 2.
        resolveStaleJoin();
        await firstAuth;

        expect(client.leave).not.toHaveBeenCalledWith("room:room-same");
      });

      it("keeps same-user room channel when epoch 1 resolves after epoch 2 owns it and epoch 3 starts before syncReconnection", async () => {
        let resolveEpoch1Join!: () => void;
        const epoch1JoinGate = new Promise<void>((resolve) => {
          resolveEpoch1Join = resolve;
        });
        let markEpoch1Joining!: () => void;
        const epoch1Joining = new Promise<void>((resolve) => {
          markEpoch1Joining = resolve;
        });
        let resolveEpoch3PlayerJoin!: () => void;
        const epoch3PlayerJoinGate = new Promise<void>((resolve) => {
          resolveEpoch3PlayerJoin = resolve;
        });
        let markEpoch3PlayerJoining!: () => void;
        const epoch3PlayerJoining = new Promise<void>((resolve) => {
          markEpoch3PlayerJoining = resolve;
        });

        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-same",
          username: "Same",
          role: "GUEST" as any,
        });
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValue([
          {
            id: "rp-same",
            joinedAt: new Date("2026-01-01T10:00:00Z"),
            room: {
              id: "room-same",
              code: "SAME01",
              hostId: "u-same",
              type: "CUSTOM",
              status: "WAITING",
              maxPlayers: 100,
              currentMatchId: null,
              players: [{ userId: "u-same", user: { username: "Same" } }],
            },
          },
        ] as any);

        let roomJoinCount = 0;
        let playerJoinCount = 0;
        client.join = vi.fn().mockImplementation(async (ch: string) => {
          if (ch === "player:u-same") {
            playerJoinCount += 1;
            if (playerJoinCount === 3) {
              markEpoch3PlayerJoining();
              await epoch3PlayerJoinGate;
            }
          }
          if (ch === "room:room-same") {
            roomJoinCount += 1;
            if (roomJoinCount === 1) {
              markEpoch1Joining();
              await epoch1JoinGate;
            }
          }
        });

        const auth1 = handler.handleAuthenticate(client, { token: "t1" });
        await epoch1Joining;

        // Epoch 2 of the same user finishes and owns room:room-same.
        await handler.handleAuthenticate(client, { token: "t2" });

        // Epoch 3 of the same user starts and waits on player:u-same before syncReconnection.
        const auth3 = handler.handleAuthenticate(client, { token: "t3" });
        await epoch3PlayerJoining;
        expect(playerJoinCount).toBe(3);
        vi.mocked(client.leave).mockClear();

        // Epoch 1's delayed join finishes while epoch 3 is pending.
        resolveEpoch1Join();
        await auth1;

        expect(client.leave).not.toHaveBeenCalledWith("room:room-same");

        resolveEpoch3PlayerJoin();
        await auth3;

        expect(client.leave).not.toHaveBeenCalledWith("room:room-same");
        expect(
          (
            client.data.ownedRoomChannels as Map<
              string,
              { epoch: number; userId: string }
            >
          )?.get("room:room-same"),
        ).toEqual({ epoch: 3, userId: "u-same" });
      });

      it("leaves room channel when stale epoch 1 join resolves after user left R and epoch 3 no longer has R", async () => {
        let resolveEpoch1Join!: () => void;
        const epoch1JoinGate = new Promise<void>((resolve) => {
          resolveEpoch1Join = resolve;
        });
        let markEpoch1Joining!: () => void;
        const epoch1Joining = new Promise<void>((resolve) => {
          markEpoch1Joining = resolve;
        });

        const roomsSet = new Set<string>([client.id]);
        (client as any).rooms = roomsSet;

        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-same",
          username: "Same",
          role: "GUEST" as any,
        });
        const activeRoom = [
          {
            id: "rp-r",
            joinedAt: new Date("2026-01-01T10:00:00Z"),
            room: {
              id: "r1",
              code: "ROOMR1",
              hostId: "u-same",
              type: "CUSTOM",
              status: "WAITING",
              maxPlayers: 100,
              currentMatchId: null,
              players: [{ userId: "u-same", user: { username: "Same" } }],
            },
          },
        ] as any;
        vi.mocked(roomService.getUserActiveRooms)
          .mockResolvedValueOnce(activeRoom) // epoch 1
          .mockResolvedValueOnce(activeRoom) // epoch 2
          .mockResolvedValueOnce([]); // epoch 3: user already left r1

        let roomJoinCount = 0;
        client.join = vi.fn().mockImplementation(async (ch: string) => {
          if (ch === "room:r1") {
            roomJoinCount += 1;
            if (roomJoinCount === 1) {
              markEpoch1Joining();
              await epoch1JoinGate;
            }
          }
          roomsSet.add(ch);
        });
        client.leave = vi.fn().mockImplementation(async (ch: string) => {
          roomsSet.delete(ch);
        });

        // Epoch 1 suspends inside join("room:r1").
        const auth1 = handler.handleAuthenticate(client, { token: "t1" });
        await epoch1Joining;

        // Epoch 2 completes and owns room:r1.
        await handler.handleAuthenticate(client, { token: "t2" });
        expect(roomsSet.has("room:r1")).toBe(true);

        // User leaves r1 (removes ownership entry and leaves channel).
        (client.data.ownedRoomChannels as Map<string, unknown>).delete(
          "room:r1",
        );
        (client.data.ownedRoomChannels as Map<string, unknown>).delete(
          "room-sub:r1:u-same:rp-r",
        );
        roomsSet.delete("room:r1");
        roomsSet.delete("room-sub:r1:u-same:rp-r");

        // Epoch 3 authenticates same userId with no active rooms.
        await handler.handleAuthenticate(client, { token: "t3" });

        // Epoch 1's delayed join completes (adds room:r1 back) and MUST leave it.
        resolveEpoch1Join();
        await auth1;

        expect(client.leave).toHaveBeenCalledWith("room:r1");
        expect(roomsSet.has("room:r1")).toBe(false);
      });

      it("aborts takeover without kicking active socket when pendingUserDisconnects exceeds AUTH_HANDOFF_TIMEOUT_MS", async () => {
        vi.useFakeTimers();
        try {
          const oldSocket = {
            id: "sock-old-b",
            data: { userId: "u-b", username: "Bob" },
            rooms: new Set<string>(["sock-old-b"]),
            emit: vi.fn(),
            join: vi.fn().mockResolvedValue(undefined),
            leave: vi.fn().mockResolvedValue(undefined),
            nsp: client.nsp,
            disconnected: false,
            disconnect: vi.fn(),
          } as any;
          (client.nsp as any).sockets = new Map([[oldSocket.id, oldSocket]]);

          vi.mocked(authService.verifyToken).mockImplementation((token) => {
            if (token === "token-a") {
              return { userId: "u-a", username: "Alice", role: "GUEST" as any };
            }
            return { userId: "u-b", username: "Bob", role: "GUEST" as any };
          });

          // Authenticate Bob on oldSocket and Alice on client.
          vi.mocked(roomService.getUserActiveRooms).mockResolvedValueOnce([]);
          await handler.handleAuthenticate(oldSocket, { token: "token-b" });
          vi.mocked(roomService.getUserActiveRooms).mockResolvedValueOnce([]);
          await handler.handleAuthenticate(client, { token: "token-a" });

          // Alice's disconnect cleanup hangs past 5s AUTH_HANDOFF_TIMEOUT_MS.
          let resolveAliceDisconnect!: () => void;
          vi.mocked(roomService.getUserActiveRooms).mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolveAliceDisconnect = () => resolve([]);
              }),
          );

          const takeoverPromise = handler.handleAuthenticate(client, {
            token: "token-b",
          });
          await vi.advanceTimersByTimeAsync(5_001);
          resolveAliceDisconnect();
          await takeoverPromise;

          expect(oldSocket.disconnect).not.toHaveBeenCalled();
          expect(client.emit).not.toHaveBeenCalledWith(
            ServerEvent.AUTHENTICATED,
            expect.objectContaining({ userId: "u-b" }),
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it("does not drop previous user cleanup when two AUTHENTICATE calls for user B interleave on a socket previously owned by user A", async () => {
        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        // First auth as Alice; socket joins Alice's room/membership/player channels.
        vi.mocked(roomService.getUserActiveRooms).mockResolvedValueOnce([]);
        await handler.handleAuthenticate(client, { token: "token-a" });
        (client as any).rooms = new Set<string>([
          client.id,
          "player:u-a",
          "room:room-a",
          "room-sub:room-a:u-a:rp-a",
        ]);

        // Alice's active room for disconnect notification.
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") {
              return [
                { room: { id: "room-a", currentMatchId: "match-a" } },
              ] as any;
            }
            return [];
          },
        );

        let resolveFirstJoin!: () => void;
        const firstJoinGate = new Promise<void>((resolve) => {
          resolveFirstJoin = resolve;
        });
        let resolveRoomLeave!: () => void;
        const roomLeaveGate = new Promise<void>((resolve) => {
          resolveRoomLeave = resolve;
        });

        let bobJoinCalls = 0;
        client.join = vi.fn().mockImplementation(async (ch: string) => {
          if (ch === "player:u-b") {
            bobJoinCalls += 1;
            if (bobJoinCalls === 1) {
              await firstJoinGate;
            }
          }
        });
        client.leave = vi.fn().mockImplementation(async (ch: string) => {
          if (ch === "room:room-a") {
            await roomLeaveGate;
          }
          (client as any).rooms?.delete(ch);
        });
        vi.mocked(client.emit).mockClear();

        // B1 starts and suspends on client.join("player:u-b").
        const b1 = handler.handleAuthenticate(client, { token: "token-b" });
        // B2 arrives before B1 resumes.
        const b2 = handler.handleAuthenticate(client, { token: "token-b" });

        // Alice's tracking entry was already cleared synchronously, while
        // Bob's takeover is deferred until Alice's pending room leaves settle.
        expect((handler as any).connectedPlayers.get("u-a")).toBeUndefined();
        expect((handler as any).connectedPlayers.get("u-b")).toBeUndefined();

        // B2 must wait for Alice's pending room leave before emitting AUTHENTICATED.
        await Promise.resolve();
        await Promise.resolve();
        expect(client.emit).not.toHaveBeenCalledWith(
          ServerEvent.AUTHENTICATED,
          expect.anything(),
        );

        resolveRoomLeave();
        resolveFirstJoin();
        await Promise.all([b1, b2]);

        expect((handler as any).connectedPlayers.get("u-b")).toBe(client.id);

        expect(client.leave).toHaveBeenCalledWith("room:room-a");
        expect(client.leave).toHaveBeenCalledWith("room-sub:room-a:u-a:rp-a");
        expect(client.leave).toHaveBeenCalledWith("player:u-a");
        expect(gameLoopService.handlePlayerDisconnect).toHaveBeenCalledWith(
          "match-a",
          "u-a",
          expect.anything(),
        );
        expect(
          vi
            .mocked(client.emit)
            .mock.calls.filter(([ev]) => ev === ServerEvent.AUTHENTICATED),
        ).toHaveLength(1);

        // Alice re-authenticating on a new socket must NOT kick Bob's socket.
        const aliceNewSocket = {
          id: "socket-alice-new",
          emit: vi.fn(),
          disconnect: vi.fn(),
          join: vi.fn(),
          leave: vi.fn(),
          data: {},
          nsp: { sockets: mockSockets, server: { to: vi.fn() } },
        } as unknown as Socket;
        mockSockets.set(aliceNewSocket.id, aliceNewSocket);
        await handler.handleAuthenticate(aliceNewSocket, { token: "token-a" });
        expect(client.disconnect).not.toHaveBeenCalled();
      });

      it("still kicks old socket S0 when two AUTHENTICATE calls for the same user overlap on S1", async () => {
        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-dup",
          username: "Dup",
          role: "GUEST" as any,
        });

        const s0 = {
          id: "socket-0",
          emit: vi.fn(),
          disconnect: vi.fn(),
          join: vi.fn(),
          leave: vi.fn(),
          data: {},
          nsp: { sockets: mockSockets, server: { to: vi.fn() } },
        } as unknown as Socket;
        mockSockets.set(s0.id, s0);
        await handler.handleAuthenticate(s0, { token: "t0" });

        let resolveFirstJoin!: () => void;
        const firstJoinGate = new Promise<void>((resolve) => {
          resolveFirstJoin = resolve;
        });
        let joinCount = 0;
        const s1 = {
          id: "socket-1",
          emit: vi.fn(),
          disconnect: vi.fn(),
          join: vi.fn().mockImplementation(async () => {
            joinCount += 1;
            if (joinCount === 1) {
              await firstJoinGate;
            }
          }),
          leave: vi.fn(),
          data: {},
          nsp: { sockets: mockSockets, server: { to: vi.fn() } },
        } as unknown as Socket;
        mockSockets.set(s1.id, s1);

        const auth1 = handler.handleAuthenticate(s1, { token: "t1" });
        // While auth1 is still suspended on join, S0 is NOT prematurely evicted.
        await Promise.resolve();
        expect(s0.disconnect).not.toHaveBeenCalled();

        const auth2 = handler.handleAuthenticate(s1, { token: "t1" });
        // Once auth2 completes its own join and commits handoff (even while
        // auth1 is still suspended on firstJoinGate), S0 IS evicted.
        await auth2;
        expect(s0.emit).toHaveBeenCalledWith(ServerEvent.ERROR, {
          code: ErrorCode.UNAUTHORIZED,
          message: ERROR_MESSAGE_KEYS[ErrorCode.UNAUTHORIZED],
        });
        expect(s0.disconnect).toHaveBeenCalledWith(true);

        resolveFirstJoin();
        await auth1;
        expect((handler as any).connectedPlayers.get("u-dup")).toBe(s1.id);
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });

      it("kicks both S0 and intermediate S1 when S2 takes over while S1 is awaiting user-switch cleanup", async () => {
        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-u", username: "UserU", role: "GUEST" as any };
        });

        const makeSocket = (id: string) => {
          const sock: any = {
            id,
            disconnected: false,
            emit: vi.fn(),
            disconnect: vi.fn(() => {
              sock.disconnected = true;
            }),
            join: vi.fn(),
            leave: vi.fn(),
            rooms: new Set<string>([id]),
            data: {},
            nsp: { sockets: mockSockets, server: { to: vi.fn() } },
          };
          mockSockets.set(id, sock);
          return sock as Socket;
        };

        const s0 = makeSocket("socket-0");
        const s1 = makeSocket("socket-1");
        const s2 = makeSocket("socket-2");

        await handler.handleAuthenticate(s0, { token: "token-u" });
        await handler.handleAuthenticate(s1, { token: "token-a" });

        // Suspend S1 during Alice's disconnect DB lookup.
        let resolveAliceLookup!: (rooms: any[]) => void;
        const aliceLookupGate = new Promise<any[]>((resolve) => {
          resolveAliceLookup = resolve;
        });
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") return aliceLookupGate;
            return [];
          },
        );

        const s1Auth = handler.handleAuthenticate(s1, { token: "token-u" });
        // S2 takes over for u-u while S1 is still suspended.
        await handler.handleAuthenticate(s2, { token: "token-u" });

        resolveAliceLookup([]);
        await s1Auth;

        expect(s0.disconnect).toHaveBeenCalledWith(true);
        expect(s1.disconnect).toHaveBeenCalledWith(true);
        expect(s2.disconnect).not.toHaveBeenCalled();
        expect((handler as any).connectedPlayers.get("u-u")).toBe(s2.id);
        expect((handler as any).connectedPlayers.get("u-a")).toBeUndefined();
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });

      it("does not evict B's active socket (or trigger disconnect cleanup) while S1 awaits A's disconnect cleanup, and preserves S0 if S1 aborts", async () => {
        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        const leaveQueueOnDisconnect = vi.fn();
        const makeSocket = (id: string) => {
          const sock: any = {
            id,
            disconnected: false,
            emit: vi.fn(),
            disconnect: vi.fn(() => {
              sock.disconnected = true;
              // Simulate GameGateway.handleDisconnect -> MatchmakingHandler.handleDisconnect
              if (sock.data?.userId) {
                leaveQueueOnDisconnect(sock.data.userId, sock.id);
              }
            }),
            join: vi.fn(),
            leave: vi.fn(),
            rooms: new Set<string>([id]),
            data: {},
            nsp: { sockets: mockSockets, server: { to: vi.fn() } },
          };
          mockSockets.set(id, sock);
          return sock as Socket;
        };

        const s0 = makeSocket("socket-b-old");
        const s1 = makeSocket("socket-a-switch");

        await handler.handleAuthenticate(s0, { token: "token-b" });
        await handler.handleAuthenticate(s1, { token: "token-a" });

        let resolveAliceLookup!: (rooms: any[]) => void;
        const aliceLookupGate = new Promise<any[]>((resolve) => {
          resolveAliceLookup = resolve;
        });
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") return aliceLookupGate;
            return [];
          },
        );

        const s1Auth = handler.handleAuthenticate(s1, { token: "token-b" });
        // Flush microtasks so s1 joins player:u-b and suspends on Alice's cleanup.
        await Promise.resolve();
        await Promise.resolve();

        // During A's cleanup wait, B's old socket S0 MUST remain active and
        // its matchmaking ticket must NOT be deleted prematurely.
        expect(s0.disconnect).not.toHaveBeenCalled();
        expect(leaveQueueOnDisconnect).not.toHaveBeenCalled();
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s0.id);

        // Now S1 disconnects before handoff completes.
        (s1 as any).disconnected = true;
        await handler.handleDisconnect(s1);
        resolveAliceLookup([]);
        await s1Auth;

        // S0 is STILL the live session for B and was never evicted.
        expect(s0.disconnect).not.toHaveBeenCalled();
        expect(leaveQueueOnDisconnect).not.toHaveBeenCalled();
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s0.id);
        expect((handler as any).connectedPlayers.get("u-a")).toBeUndefined();
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });

      it("defers evicting B's old socket until A's cleanup completes even when two B auths overlap on S1", async () => {
        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        const makeSocket = (id: string) => {
          const sock: any = {
            id,
            disconnected: false,
            emit: vi.fn(),
            disconnect: vi.fn(() => {
              sock.disconnected = true;
            }),
            join: vi.fn(),
            leave: vi.fn(),
            rooms: new Set<string>([id]),
            data: {},
            nsp: { sockets: mockSockets, server: { to: vi.fn() } },
          };
          mockSockets.set(id, sock);
          return sock as Socket;
        };

        const s0 = makeSocket("socket-b-old");
        const s1 = makeSocket("socket-a-switch");

        await handler.handleAuthenticate(s0, { token: "token-b" });
        await handler.handleAuthenticate(s1, { token: "token-a" });

        let resolveAliceLookup!: (rooms: any[]) => void;
        const aliceLookupGate = new Promise<any[]>((resolve) => {
          resolveAliceLookup = resolve;
        });
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") return aliceLookupGate;
            return [];
          },
        );

        const b1 = handler.handleAuthenticate(s1, { token: "token-b" });
        const b2 = handler.handleAuthenticate(s1, { token: "token-b" });
        await Promise.resolve();
        await Promise.resolve();

        // Neither b1 nor b2 may evict S0 while Alice's disconnect cleanup is still pending.
        expect(s0.disconnect).not.toHaveBeenCalled();
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s0.id);

        resolveAliceLookup([]);
        await Promise.all([b1, b2]);

        expect(s0.disconnect).toHaveBeenCalledTimes(1);
        expect(s0.disconnect).toHaveBeenCalledWith(true);
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s1.id);
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });

      it("does not evict B's S0 or S1 when S1 switches A->B->C mid-cleanup and S2 takes over B", async () => {
        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          if (token === "token-c") {
            return { userId: "u-c", username: "Carol", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        const makeSocket = (id: string) => {
          const sock: any = {
            id,
            disconnected: false,
            emit: vi.fn(),
            disconnect: vi.fn(() => {
              sock.disconnected = true;
            }),
            join: vi.fn(),
            leave: vi.fn(),
            rooms: new Set<string>([id]),
            data: {},
            nsp: { sockets: mockSockets, server: { to: vi.fn() } },
          };
          mockSockets.set(id, sock);
          return sock as Socket;
        };

        const s0 = makeSocket("socket-b-old");
        const s1 = makeSocket("socket-a-to-b-to-c");
        const s2 = makeSocket("socket-b-new");

        await handler.handleAuthenticate(s0, { token: "token-b" });
        await handler.handleAuthenticate(s1, { token: "token-a" });

        let resolveAliceLookup!: (rooms: any[]) => void;
        const aliceLookupGate = new Promise<any[]>((resolve) => {
          resolveAliceLookup = resolve;
        });
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") return aliceLookupGate;
            return [];
          },
        );

        const s1AuthB = handler.handleAuthenticate(s1, { token: "token-b" });
        // Before Alice's cleanup settles, S1 switches to Carol instead.
        const s1AuthC = handler.handleAuthenticate(s1, { token: "token-c" });
        await Promise.resolve();
        await Promise.resolve();

        // S0 was NOT kicked by S1's aborted B attempt.
        expect(s0.disconnect).not.toHaveBeenCalled();

        // S2 takes over B: kicks S0, must NOT kick S1 (which already moved to C).
        await handler.handleAuthenticate(s2, { token: "token-b" });
        expect(s0.disconnect).toHaveBeenCalledWith(true);
        expect(s1.disconnect).not.toHaveBeenCalled();

        resolveAliceLookup([]);
        await Promise.all([s1AuthB, s1AuthC]);

        expect(s1.disconnect).not.toHaveBeenCalled();
        expect(s2.disconnect).not.toHaveBeenCalled();
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s2.id);
        expect((handler as any).connectedPlayers.get("u-c")).toBe(s1.id);
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });

      it("still emits AUTHENTICATED when committed socket S0 finishes re-auth while newer S1 is awaiting Alice's cleanup and then aborts", async () => {
        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        let resolveS0ReauthJoin!: () => void;
        const s0ReauthJoinGate = new Promise<void>((resolve) => {
          resolveS0ReauthJoin = resolve;
        });
        let s0JoinCount = 0;

        const makeSocket = (id: string, suspendSecondJoin = false) => {
          const sock: any = {
            id,
            disconnected: false,
            emit: vi.fn(),
            disconnect: vi.fn(() => {
              sock.disconnected = true;
            }),
            join: vi.fn().mockImplementation(async () => {
              if (suspendSecondJoin) {
                s0JoinCount += 1;
                if (s0JoinCount === 2) {
                  await s0ReauthJoinGate;
                }
              }
            }),
            leave: vi.fn(),
            rooms: new Set<string>([id]),
            data: {},
            nsp: { sockets: mockSockets, server: { to: vi.fn() } },
          };
          mockSockets.set(id, sock);
          return sock as Socket;
        };

        const s0 = makeSocket("socket-b-committed", true);
        const s1 = makeSocket("socket-a-takeover");

        await handler.handleAuthenticate(s0, { token: "token-b" });
        await handler.handleAuthenticate(s1, { token: "token-a" });
        vi.mocked(s0.emit).mockClear();

        let resolveAliceLookup!: (rooms: any[]) => void;
        const aliceLookupGate = new Promise<any[]>((resolve) => {
          resolveAliceLookup = resolve;
        });
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") return aliceLookupGate;
            return [];
          },
        );

        // S0 (already committed for Bob) starts re-auth and suspends on join.
        const s0Reauth = handler.handleAuthenticate(s0, { token: "token-b" });
        // S1 starts takeover for Bob and suspends on Alice's cleanup.
        const s1Takeover = handler.handleAuthenticate(s1, { token: "token-b" });

        // S0's join completes while S1 is still awaiting Alice's cleanup.
        resolveS0ReauthJoin();
        await s0Reauth;

        // S0 MUST resolve its client auth waiter with AUTHENTICATED (no timeout),
        // stay connected, and NOT prematurely evict the newer pending S1.
        expect(s0.emit).toHaveBeenCalledWith(ServerEvent.AUTHENTICATED, {
          userId: "u-b",
          username: "Bob",
        });
        expect(s0.disconnect).not.toHaveBeenCalled();
        expect(s1.disconnect).not.toHaveBeenCalled();
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s0.id);

        // S1 disconnects before committing takeover.
        (s1 as any).disconnected = true;
        resolveAliceLookup([]);
        await s1Takeover;

        expect(s0.disconnect).not.toHaveBeenCalled();
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s0.id);
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });

      it("still lets newer S1 take over and evict S0 after S0 completed its own re-auth during S1's cleanup wait", async () => {
        vi.mocked(authService.verifyToken).mockImplementation((token) => {
          if (token === "token-a") {
            return { userId: "u-a", username: "Alice", role: "GUEST" as any };
          }
          return { userId: "u-b", username: "Bob", role: "GUEST" as any };
        });

        let resolveS0ReauthJoin!: () => void;
        const s0ReauthJoinGate = new Promise<void>((resolve) => {
          resolveS0ReauthJoin = resolve;
        });
        let s0JoinCount = 0;

        const makeSocket = (id: string, suspendSecondJoin = false) => {
          const sock: any = {
            id,
            disconnected: false,
            emit: vi.fn(),
            disconnect: vi.fn(() => {
              sock.disconnected = true;
            }),
            join: vi.fn().mockImplementation(async () => {
              if (suspendSecondJoin) {
                s0JoinCount += 1;
                if (s0JoinCount === 2) {
                  await s0ReauthJoinGate;
                }
              }
            }),
            leave: vi.fn(),
            rooms: new Set<string>([id]),
            data: {},
            nsp: { sockets: mockSockets, server: { to: vi.fn() } },
          };
          mockSockets.set(id, sock);
          return sock as Socket;
        };

        const s0 = makeSocket("socket-b-committed", true);
        const s1 = makeSocket("socket-a-takeover");

        await handler.handleAuthenticate(s0, { token: "token-b" });
        await handler.handleAuthenticate(s1, { token: "token-a" });
        vi.mocked(s0.emit).mockClear();
        vi.mocked(s1.emit).mockClear();

        let resolveAliceLookup!: (rooms: any[]) => void;
        const aliceLookupGate = new Promise<any[]>((resolve) => {
          resolveAliceLookup = resolve;
        });
        vi.mocked(roomService.getUserActiveRooms).mockImplementation(
          async (userId) => {
            if (userId === "u-a") return aliceLookupGate;
            return [];
          },
        );

        const s0Reauth = handler.handleAuthenticate(s0, { token: "token-b" });
        const s1Takeover = handler.handleAuthenticate(s1, { token: "token-b" });

        // S0 completes re-auth first while S1 is awaiting Alice's cleanup.
        resolveS0ReauthJoin();
        await s0Reauth;
        expect(s0.emit).toHaveBeenCalledWith(ServerEvent.AUTHENTICATED, {
          userId: "u-b",
          username: "Bob",
        });

        // Now S1 completes Alice's cleanup and commits takeover.
        resolveAliceLookup([]);
        await s1Takeover;

        expect(s0.disconnect).toHaveBeenCalledTimes(1);
        expect(s0.disconnect).toHaveBeenCalledWith(true);
        expect(s1.emit).toHaveBeenCalledWith(ServerEvent.AUTHENTICATED, {
          userId: "u-b",
          username: "Bob",
        });
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s1.id);
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });

      it("does not double-evict S0 or emit AUTHENTICATED if S1 commits before S0's re-auth join resolves", async () => {
        vi.mocked(authService.verifyToken).mockReturnValue({
          userId: "u-b",
          username: "Bob",
          role: "GUEST" as any,
        });

        let resolveS0ReauthJoin!: () => void;
        const s0ReauthJoinGate = new Promise<void>((resolve) => {
          resolveS0ReauthJoin = resolve;
        });
        let s0JoinCount = 0;

        // Deliberately leave `disconnected: false` in s0.disconnect mock to verify
        // the `entry.evicted` guard prevents double eviction even without mutation.
        const s0: any = {
          id: "socket-b-old",
          disconnected: false,
          emit: vi.fn(),
          disconnect: vi.fn(),
          join: vi.fn().mockImplementation(async () => {
            s0JoinCount += 1;
            if (s0JoinCount === 2) {
              await s0ReauthJoinGate;
            }
          }),
          leave: vi.fn(),
          rooms: new Set<string>(["socket-b-old"]),
          data: {},
          nsp: { sockets: mockSockets, server: { to: vi.fn() } },
        };
        const s1: any = {
          id: "socket-b-new",
          disconnected: false,
          emit: vi.fn(),
          disconnect: vi.fn(),
          join: vi.fn(),
          leave: vi.fn(),
          rooms: new Set<string>(["socket-b-new"]),
          data: {},
          nsp: { sockets: mockSockets, server: { to: vi.fn() } },
        };
        mockSockets.set(s0.id, s0);
        mockSockets.set(s1.id, s1);

        await handler.handleAuthenticate(s0, { token: "token-b" });
        vi.mocked(s0.emit).mockClear();

        const s0Reauth = handler.handleAuthenticate(s0, { token: "token-b" });
        await handler.handleAuthenticate(s1, { token: "token-b" });

        expect(s0.disconnect).toHaveBeenCalledTimes(1);

        resolveS0ReauthJoin();
        await s0Reauth;

        expect(s0.disconnect).toHaveBeenCalledTimes(1);
        expect(s0.emit).not.toHaveBeenCalledWith(
          ServerEvent.AUTHENTICATED,
          expect.anything(),
        );
        expect((handler as any).connectedPlayers.get("u-b")).toBe(s1.id);
        expect((handler as any).pendingAuthAttempts.size).toBe(0);
        expect((handler as any).latestAuthAttempt.size).toBe(0);
      });
    });
  });
});
