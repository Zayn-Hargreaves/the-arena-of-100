import { Socket, Server } from "socket.io";
import {
  ClientEvent,
  ServerEvent,
  ErrorCode,
  ERROR_MESSAGE_KEYS,
  RoomError,
  RoomStatus,
} from "@arena/shared";
import { RoomHandler } from "./room.handler";
import { RoomService } from "../../modules/room/room.service";
import { PresenceService } from "../../modules/match/presence.service";
import { GameLoopService } from "../../modules/match/game-loop.service";
import { LobbyCountdownService } from "../../modules/match/lobby-countdown.service";

describe("RoomHandler", () => {
  let handler: RoomHandler;
  let roomService: RoomService;
  let presenceService: PresenceService;
  let gameLoopService: {
    handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
  };
  let lobbyCountdownService: {
    maybeStartPublicCountdown: ReturnType<typeof vi.fn>;
    handleRoomPlayerLeft: ReturnType<typeof vi.fn>;
    getCountdownEnd: ReturnType<typeof vi.fn>;
  };
  let client: Socket;
  let server: Server;

  beforeEach(() => {
    roomService = {
      createRoom: vi.fn(),
      createRoomWithMembership: vi.fn(),
      joinRoom: vi.fn(),
      leaveRoom: vi.fn(),
      leaveRoomWithResult: vi.fn(),
    } as unknown as RoomService;
    presenceService = {
      isPresent: vi.fn().mockResolvedValue(false),
      arePresent: vi.fn().mockResolvedValue(new Map()),
      updatePresence: vi.fn().mockResolvedValue(undefined),
    } as unknown as PresenceService;
    gameLoopService = {
      handleMatchPlayerLeft: vi.fn().mockResolvedValue(undefined),
    };
    lobbyCountdownService = {
      maybeStartPublicCountdown: vi.fn().mockResolvedValue(null),
      handleRoomPlayerLeft: vi.fn().mockResolvedValue(undefined),
      getCountdownEnd: vi.fn().mockResolvedValue(null),
    };
    handler = new RoomHandler(
      roomService,
      gameLoopService as unknown as GameLoopService,
      lobbyCountdownService as unknown as LobbyCountdownService,
      presenceService,
    );
    client = {
      emit: vi.fn(),
      join: vi.fn(),
      leave: vi.fn(),
      to: vi.fn().mockImplementation(() => ({ emit: vi.fn() })),
      data: { userId: "u1", username: "Alice" },
      nsp: { server: { to: vi.fn().mockReturnValue({ emit: vi.fn() }) } },
    } as unknown as Socket;
    server = {
      to: vi.fn().mockReturnValue({ emit: vi.fn() }),
    } as unknown as Server;
  });

  describe("handleCreateRoom", () => {
    it("creates room and emits ROOM_CREATED", async () => {
      vi.mocked(roomService.createRoomWithMembership).mockResolvedValue({
        room: {
          id: "r1",
          code: "ABC123",
          type: "PUBLIC",
          hostId: "u1",
          maxPlayers: 100,
        },
        hostMembershipId: "rp-host",
      } as any);

      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 100,
      });

      expect(roomService.createRoomWithMembership).toHaveBeenCalledWith(
        "u1",
        "PUBLIC",
        100,
        undefined,
        undefined,
      );
      expect(client.join).toHaveBeenCalledWith("room:r1");
      expect(presenceService.updatePresence).toHaveBeenCalledWith("r1", "u1");
      expect(client.emit).toHaveBeenCalledWith(ServerEvent.ROOM_CREATED, {
        roomId: "r1",
        code: "ABC123",
        hostId: "u1",
        roomType: "PUBLIC",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        players: [
          {
            playerId: "u1",
            playerName: "Alice",
            isOnline: true,
          },
        ],
        joinedAs: "PLAYER",
      });
    });

    it("still emits ROOM_CREATED when post-create presence update fails (Redis blip)", async () => {
      vi.mocked(roomService.createRoomWithMembership).mockResolvedValue({
        room: {
          id: "r1",
          code: "ABC123",
          type: "PUBLIC",
          hostId: "u1",
          maxPlayers: 100,
        },
        hostMembershipId: "rp-host",
      } as any);
      vi.mocked(presenceService.updatePresence).mockRejectedValueOnce(
        new Error("Redis connection lost"),
      );

      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 100,
      });

      expect(client.join).toHaveBeenCalledWith("room:r1");
      expect(presenceService.updatePresence).toHaveBeenCalledWith("r1", "u1");
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_CREATED,
        expect.objectContaining({
          roomId: "r1",
          code: "ABC123",
          joinedAs: "PLAYER",
        }),
      );
      expect(client.emit).not.toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.anything(),
      );
    });

    it("warns with String(error) when post-create presence update rejects with a non-Error value", async () => {
      vi.mocked(roomService.createRoomWithMembership).mockResolvedValue({
        room: {
          id: "r1",
          code: "ABC123",
          type: "PUBLIC",
          hostId: "u1",
          maxPlayers: 100,
        },
        hostMembershipId: "rp-host",
      } as any);
      vi.mocked(presenceService.updatePresence).mockRejectedValueOnce(
        "non-error-redis-failure" as unknown as Error,
      );
      const logger = (
        handler as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }
      ).logger;
      const warnSpy = vi.spyOn(logger, "warn");

      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 100,
      });

      // Room is still created successfully despite the Redis blip.
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_CREATED,
        expect.objectContaining({ roomId: "r1" }),
      );
      // The warn must contain the stringified non-Error value.
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("non-error-redis-failure"),
      );
    });

    it("emits error when not authenticated", async () => {
      client.data = {};
      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 10,
      });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({ code: ErrorCode.UNAUTHORIZED }),
      );
    });

    it("emits error with RoomError code on service failure", async () => {
      vi.mocked(roomService.createRoomWithMembership).mockRejectedValue(
        new RoomError(ErrorCode.ROOM_FULL),
      );
      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 10,
      });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({ code: ErrorCode.ROOM_FULL }),
      );
    });

    it("emits INTERNAL_ERROR for generic errors", async () => {
      vi.mocked(roomService.createRoomWithMembership).mockRejectedValue(
        new Error("db down"),
      );
      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 10,
      });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({
          code: ErrorCode.INTERNAL_ERROR,
          message: ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR],
        }),
      );
    });

    it("creates room with timeLimit and category", async () => {
      vi.mocked(roomService.createRoomWithMembership).mockResolvedValue({
        room: {
          id: "r1",
          code: "ABC123",
          type: "PUBLIC",
          hostId: "u1",
          maxPlayers: 100,
        },
        hostMembershipId: "rp-host",
      } as any);

      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 100,
        timeLimit: 15,
        category: "SCIENCE",
      });

      expect(roomService.createRoomWithMembership).toHaveBeenCalledWith(
        "u1",
        "PUBLIC",
        100,
        15,
        "SCIENCE",
      );
      expect(client.join).toHaveBeenCalledWith("room:r1");
      expect(client.emit).toHaveBeenCalledWith(ServerEvent.ROOM_CREATED, {
        roomId: "r1",
        code: "ABC123",
        hostId: "u1",
        roomType: "PUBLIC",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        players: [
          {
            playerId: "u1",
            playerName: "Alice",
            isOnline: true,
          },
        ],
        joinedAs: "PLAYER",
      });
    });
  });

  describe("handleJoinRoom", () => {
    it("joins room and emits PLAYER_JOINED to room and client", async () => {
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [
          {
            userId: "u1",
            user: { username: "Alice" },
          },
        ],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      expect(roomService.joinRoom).toHaveBeenCalledWith("ABC123", "u1");
      expect(client.join).toHaveBeenCalledWith("room:r1");
      expect(client.to).toHaveBeenCalledWith("room:r1");
      const roomEmit = (client.to as any).mock.results[0].value.emit;
      expect(roomEmit).toHaveBeenCalledWith(ServerEvent.PLAYER_JOINED, {
        roomId: "r1",
        playerId: "u1",
        playerName: "Alice",
        isOnline: true,
      });
      expect(client.emit).toHaveBeenCalledWith(ServerEvent.ROOM_JOINED, {
        roomId: "r1",
        code: "ABC123",
        hostId: "u9",
        roomType: "PUBLIC",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [
          {
            playerId: "u1",
            playerName: "Alice",
            // The joining user is online by definition — they just
            // connected via this socket.
            isOnline: true,
          },
        ],
      });
      expect(
        lobbyCountdownService.maybeStartPublicCountdown,
      ).toHaveBeenCalledWith("r1", client.nsp.server);
    });

    it("still emits ROOM_JOINED when post-join presence update fails (Redis blip) with Error", async () => {
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [
          {
            userId: "u1",
            user: { username: "Alice" },
          },
        ],
      } as any);
      vi.mocked(presenceService.updatePresence).mockRejectedValueOnce(
        new Error("Redis connection lost"),
      );

      const logger = (
        handler as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }
      ).logger;
      const warnSpy = vi.spyOn(logger, "warn");

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      expect(client.join).toHaveBeenCalledWith("room:r1");
      expect(presenceService.updatePresence).toHaveBeenCalledWith("r1", "u1");
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({ roomId: "r1" }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Presence update failed for user u1 in room r1: Redis connection lost",
        ),
      );
    });

    it("warns with String(error) when post-join presence update rejects with a non-Error value", async () => {
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [
          {
            userId: "u1",
            user: { username: "Alice" },
          },
        ],
      } as any);
      vi.mocked(presenceService.updatePresence).mockRejectedValueOnce(
        "non-error-redis-failure" as unknown as Error,
      );

      const logger = (
        handler as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }
      ).logger;
      const warnSpy = vi.spyOn(logger, "warn");

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      expect(client.join).toHaveBeenCalledWith("room:r1");
      expect(presenceService.updatePresence).toHaveBeenCalledWith("r1", "u1");
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({ roomId: "r1" }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Presence update failed for user u1 in room r1: non-error-redis-failure",
        ),
      );
    });

    it("joins IN_GAME room as SPECTATOR without broadcasting PLAYER_JOINED or triggering countdown", async () => {
      // Drop-in spectating baseline: a late-joiner must not look like a
      // new participant to the existing players, and must not start the
      // public-room auto-start countdown.
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.IN_GAME,
        maxPlayers: 100,
        currentMatchId: "m1",
        joined: false,
        joinedAs: "SPECTATOR",
        players: [
          {
            userId: "u2",
            user: { username: "Bob" },
          },
        ],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      // Spectator still joins the Socket.io room channel so they can
      // receive ROUND_STARTED / ROUND_ENDED broadcasts.
      expect(client.join).toHaveBeenCalledWith("room:r1");
      // But no PLAYER_JOINED broadcast to the rest of the room.
      expect(client.to).not.toHaveBeenCalled();
      // And no public-room countdown kick-off.
      expect(
        lobbyCountdownService.maybeStartPublicCountdown,
      ).not.toHaveBeenCalled();
      // The ROOM_JOINED payload must tell the client they are a
      // spectator so the UI can render the read-only banner.
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          roomId: "r1",
          code: "ABC123",
          roomStatus: RoomStatus.IN_GAME,
          currentMatchId: "m1",
          joinedAs: "SPECTATOR",
        }),
      );
    });

    it("does not emit PLAYER_JOINED when user is already in room", async () => {
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PRIVATE",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: false,
        joinedAs: "PLAYER",
        players: [
          {
            userId: "u1",
            user: { username: "Alice" },
          },
        ],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      expect(client.to).not.toHaveBeenCalled();
      expect(
        lobbyCountdownService.maybeStartPublicCountdown,
      ).not.toHaveBeenCalled();
    });

    it("emits error when roomCode is missing", async () => {
      await handler.handleJoinRoom(client, { roomCode: "" });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({ code: ErrorCode.ROOM_NOT_FOUND }),
      );
    });

    it("emits error on service failure", async () => {
      vi.mocked(roomService.joinRoom).mockRejectedValue(
        new RoomError(ErrorCode.ROOM_NOT_FOUND),
      );
      await handler.handleJoinRoom(client, {
        roomCode: "INVALID",
        requestId: "join-req-1",
      });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({
          code: ErrorCode.ROOM_NOT_FOUND,
          failedEvent: ClientEvent.JOIN_ROOM,
          requestId: "join-req-1",
          roomCode: "INVALID",
        }),
      );
    });

    it("emits INTERNAL_ERROR for generic errors", async () => {
      vi.mocked(roomService.joinRoom).mockRejectedValue(new Error("db down"));
      await handler.handleJoinRoom(client, { roomCode: "ABC" });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({
          code: ErrorCode.INTERNAL_ERROR,
          message: ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR],
          failedEvent: ClientEvent.JOIN_ROOM,
          roomCode: "ABC",
        }),
      );
      const emittedPayload = vi
        .mocked(client.emit)
        .mock.calls.find(([event]) => event === ServerEvent.ERROR)?.[1] as
        | Record<string, unknown>
        | undefined;
      expect(emittedPayload).not.toHaveProperty("requestId");
    });

    it("echoes requestId on ROOM_JOINED when provided", async () => {
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "REQ123",
        hostId: "u1",
        type: "PRIVATE",
        status: "WAITING",
        maxPlayers: 10,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [{ id: "m1", userId: "u1", user: { username: "Alice" } }],
      } as never);
      await handler.handleJoinRoom(client, {
        roomCode: "REQ123",
        requestId: "join-req-echo",
      });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          roomId: "r1",
          code: "REQ123",
          requestId: "join-req-echo",
        }),
      );
    });

    it("uses the persisted user.username (not client.data.username) when rendering another player's tile", async () => {
      // u1 joins a room that already contains u2. The handler must look up
      // u2's username from the persisted user relation (the source of truth
      // for the lobby roster) rather than reusing client.data.username from
      // the joining socket — that would silently rename every existing
      // player to "Alice" and corrupt the lobby display.
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        players: [
          // u2 is the pre-existing player — the joining user is u1, so the
          // handler must use player.user.username for this row.
          {
            userId: "u2",
            user: { username: "Bob" },
          },
        ],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          players: [
            {
              playerId: "u2",
              playerName: "Bob",
              isOnline: false,
            },
          ],
        }),
      );
    });

    it("defaults isOnline to false and warns when presence lookup throws (e.g. Redis timeout) instead of failing the whole ROOM_JOINED", async () => {
      // Regression test: a single failed presence check must not poison the
      // whole lobby payload. The handler must degrade gracefully so the
      // joining user can still see the room.
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [
          {
            userId: "u2",
            user: { username: "Bob" },
          },
        ],
      } as any);
      vi.mocked(presenceService.arePresent).mockRejectedValueOnce(
        new Error("Redis connection timeout"),
      );
      const logger = (
        handler as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }
      ).logger;
      const warnSpy = vi.spyOn(logger, "warn");

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      // Lobby payload still emitted with the affected player marked offline
      // (conservative default — better to show "offline" than to drop the
      // whole roster over a transient Redis blip).
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          players: [
            {
              playerId: "u2",
              playerName: "Bob",
              isOnline: false,
            },
          ],
        }),
      );
      // Operator-facing warning must include the room id so the
      // failure is diagnosable from the logs.
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /Presence batch lookup failed for room r1[\s\S]*Redis connection timeout/,
        ),
      );
    });

    it("coerces non-Error rejected presence values to a string in the warn log", async () => {
      // Branch coverage: when the rejected value is not an Error instance
      // (e.g. a primitive thrown by a misbehaving Redis client mock), the
      // handler's `String(error)` fallback must produce a useful warn
      // message instead of crashing or producing "undefined".
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [
          {
            userId: "u2",
            user: { username: "Bob" },
          },
        ],
      } as any);
      vi.mocked(presenceService.arePresent).mockRejectedValueOnce(
        "string thrown from upstream" as unknown as Error,
      );
      const logger = (
        handler as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }
      ).logger;
      const warnSpy = vi.spyOn(logger, "warn");

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("string thrown from upstream"),
      );
    });

    it("logs and emits INTERNAL_ERROR when a room player is missing its user relation (data integrity guard)", async () => {
      // Regression test: a Prisma include change must not silently produce
      // empty playerNames in the lobby. The handler must fail fast and emit
      // an INTERNAL_ERROR so the state-corruption bug is surfaced immediately
      // instead of letting the client render a blank tile.
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        players: [
          {
            userId: "u1",
            // user is undefined — state corruption
            user: undefined,
          },
        ],
      } as any);
      const logger = (
        handler as unknown as { logger: { error: ReturnType<typeof vi.fn> } }
      ).logger;
      const integritySpy = vi.spyOn(logger, "error");

      // The handler catches the throw inside the try/catch and emits
      // INTERNAL_ERROR (with the descriptive message swapped for the
      // generic "Internal server error" since this isn't a RoomError).
      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      // The data-integrity error must have been logged with the descriptive
      // message identifying the offending RoomPlayer
      expect(integritySpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "RoomPlayer u1 in room r1 is missing its user relation",
        ),
      );
      // The client must receive a generic INTERNAL_ERROR (not the raw
      // message — we never leak server details over the socket)
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({
          code: ErrorCode.INTERNAL_ERROR,
          message: ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR],
        }),
      );
    });

    it("batches online status checks for all non-joining players via presenceService.arePresent", async () => {
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r1",
        code: "ABC123",
        hostId: "u2",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [
          { userId: "u1", user: { username: "Alice" } },
          { userId: "u2", user: { username: "Bob" } },
          { userId: "u3", user: { username: "Charlie" } },
        ],
      } as any);
      vi.mocked(presenceService.arePresent).mockResolvedValueOnce(
        new Map([
          ["u2", true],
          ["u3", false],
        ]),
      );

      await handler.handleJoinRoom(client, { roomCode: "ABC123" });

      expect(presenceService.arePresent).toHaveBeenCalledTimes(1);
      expect(presenceService.arePresent).toHaveBeenCalledWith("r1", [
        "u2",
        "u3",
      ]);
      expect(presenceService.isPresent).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.objectContaining({
          players: [
            { playerId: "u1", playerName: "Alice", isOnline: true },
            { playerId: "u2", playerName: "Bob", isOnline: true },
            { playerId: "u3", playerName: "Charlie", isOnline: false },
          ],
        }),
      );
    });
  });

  describe("handleLeaveRoom", () => {
    it("leaves a non-IN_GAME room, broadcasts PLAYER_LEFT, and calls handleRoomPlayerLeft", async () => {
      // WAITING room: the player leaving never had a match, so we
      // just notify the lobby and let handleRoomPlayerLeft decide
      // whether to cancel the countdown. The new C1 path
      // (handleMatchPlayerLeft) must NOT be taken.
      vi.mocked(roomService.leaveRoomWithResult).mockResolvedValue({
        room: {
          id: "r1",
          currentMatchId: null,
          status: RoomStatus.WAITING,
        },
      } as any);

      const owned = new Map<string, { epoch: number; userId: string }>([
        ["room:r1", { epoch: 2, userId: "u1" }],
      ]);
      client.data.ownedRoomChannels = owned;

      await handler.handleLeaveRoom(client, server, { roomId: "r1" });

      expect(roomService.leaveRoomWithResult).toHaveBeenCalledWith("r1", "u1");
      expect(client.leave).toHaveBeenCalledWith("room:r1");
      expect(owned.has("room:r1")).toBe(false);
      expect(server.to).toHaveBeenCalledWith("room:r1");
      const serverEmit = (server.to as any).mock.results[0].value.emit;
      expect(serverEmit).toHaveBeenCalledWith(ServerEvent.PLAYER_LEFT, {
        roomId: "r1",
        playerId: "u1",
        reason: "LEFT",
      });
      expect(lobbyCountdownService.handleRoomPlayerLeft).toHaveBeenCalledWith(
        "r1",
        server,
      );
      // C1 fix: must NOT call handleMatchPlayerLeft for WAITING rooms.
      expect(gameLoopService.handleMatchPlayerLeft).not.toHaveBeenCalled();
    });

    it("propagates newHostId in PLAYER_LEFT when host manually leaves a PRIVATE WAITING room", async () => {
      vi.mocked(roomService.leaveRoomWithResult).mockResolvedValue({
        room: {
          id: "r1",
          currentMatchId: null,
          status: RoomStatus.WAITING,
          hostId: "u2",
        },
        newHostId: "u2",
      } as any);

      await handler.handleLeaveRoom(client, server, { roomId: "r1" });

      const serverEmit = (server.to as any).mock.results[0].value.emit;
      expect(serverEmit).toHaveBeenCalledWith(ServerEvent.PLAYER_LEFT, {
        roomId: "r1",
        playerId: "u1",
        reason: "LEFT",
        hostId: "u2",
      });
    });

    it("C1 fix: notifies the game loop when leaving an IN_GAME room", async () => {
      // C1 fix: a player leaving an IN_GAME room must have their
      // match state machine updated to DISCONNECTED, otherwise the
      // SUBMIT_ANSWER gate (which checks `status === ACTIVE`) keeps
      // accepting their answers from a socket that no longer
      // belongs to the ROOM channel. This is a cheating vector.
      vi.mocked(roomService.leaveRoomWithResult).mockResolvedValue({
        room: {
          id: "r1",
          currentMatchId: "m1",
          status: RoomStatus.IN_GAME,
        },
      } as any);
      // Add the new method to the mock so the handler can call it.
      (
        gameLoopService as unknown as {
          handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
        }
      ).handleMatchPlayerLeft = vi.fn().mockResolvedValue(undefined);

      const owned = new Map<string, { epoch: number; userId: string }>([
        ["room:r1", { epoch: 2, userId: "u1" }],
      ]);
      client.data.ownedRoomChannels = owned;

      await handler.handleLeaveRoom(client, server, { roomId: "r1" });

      expect(roomService.leaveRoomWithResult).toHaveBeenCalledWith("r1", "u1");
      expect(client.leave).toHaveBeenCalledWith("room:r1");
      expect(owned.has("room:r1")).toBe(false);
      // The new C1 path is taken: game loop is notified.
      expect(
        (
          gameLoopService as unknown as {
            handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
          }
        ).handleMatchPlayerLeft,
      ).toHaveBeenCalledWith("m1", "r1", "u1", server);
      // The lobby PLAYER_LEFT broadcast is NOT emitted (the
      // game loop's handleMatchPlayerLeft handles the broadcast for
      // IN_GAME rooms) — we should not double-emit.
      expect(server.to).not.toHaveBeenCalled();
      // The COUNTDOWN path is NOT taken.
      expect(lobbyCountdownService.handleRoomPlayerLeft).not.toHaveBeenCalled();
    });

    it("awaits client.leave before dispatching PLAYER_LEFT", async () => {
      const order: string[] = [];
      let resolveLeave!: () => void;
      vi.mocked(client.leave).mockImplementationOnce(async () => {
        order.push("leave:start");
        await new Promise<void>((res) => {
          resolveLeave = res;
        });
        order.push("leave:end");
      });
      vi.mocked(roomService.leaveRoomWithResult).mockResolvedValue({
        room: {
          id: "r1",
          currentMatchId: null,
          status: RoomStatus.WAITING,
        },
      } as any);
      vi.mocked(server.to).mockImplementation(
        () =>
          ({
            emit: vi.fn(() => {
              order.push("emit:PLAYER_LEFT");
            }),
          }) as any,
      );

      const leavePromise = handler.handleLeaveRoom(client, server, {
        roomId: "r1",
      });
      await new Promise((res) => setImmediate(res));
      expect(order).toEqual(["leave:start"]);

      resolveLeave();
      await leavePromise;

      expect(order).toEqual(["leave:start", "leave:end", "emit:PLAYER_LEFT"]);
    });

    it("C1 fix: notifies the game loop when leaving a FINISHED room", async () => {
      // FINISHED is included in the C1 fix because the room still
      // has a currentMatchId (the match ended moments ago). Marking
      // the player DISCONNECTED is harmless but consistent with the
      // IN_GAME path.
      vi.mocked(roomService.leaveRoomWithResult).mockResolvedValue({
        room: {
          id: "r1",
          currentMatchId: "m1",
          status: RoomStatus.FINISHED,
        },
      } as any);
      (
        gameLoopService as unknown as {
          handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
        }
      ).handleMatchPlayerLeft = vi.fn().mockResolvedValue(undefined);

      await handler.handleLeaveRoom(client, server, { roomId: "r1" });

      expect(
        (
          gameLoopService as unknown as {
            handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
          }
        ).handleMatchPlayerLeft,
      ).toHaveBeenCalledWith("m1", "r1", "u1", server);
    });

    it("IN_GAME room with no currentMatchId falls back to the lobby path", async () => {
      // Defensive: a room could be IN_GAME without a currentMatchId
      // (e.g. the match was rolled back). The C1 path requires
      // BOTH a currentMatchId AND an IN_GAME/FINISHED status. If
      // either is missing we fall through to the lobby path.
      vi.mocked(roomService.leaveRoomWithResult).mockResolvedValue({
        room: {
          id: "r1",
          currentMatchId: null,
          status: RoomStatus.IN_GAME,
        },
      } as any);
      (
        gameLoopService as unknown as {
          handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
        }
      ).handleMatchPlayerLeft = vi.fn().mockResolvedValue(undefined);

      await handler.handleLeaveRoom(client, server, { roomId: "r1" });

      // Lobby path: PLAYER_LEFT broadcast + handleRoomPlayerLeft.
      expect(server.to).toHaveBeenCalledWith("room:r1");
      expect(lobbyCountdownService.handleRoomPlayerLeft).toHaveBeenCalledWith(
        "r1",
        server,
      );
      // C1 path NOT taken.
      expect(
        (
          gameLoopService as unknown as {
            handleMatchPlayerLeft: ReturnType<typeof vi.fn>;
          }
        ).handleMatchPlayerLeft,
      ).not.toHaveBeenCalled();
    });

    it("emits error on failure", async () => {
      vi.mocked(roomService.leaveRoomWithResult).mockRejectedValue(
        new Error("fail"),
      );
      await handler.handleLeaveRoom(client, server, { roomId: "r1" });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({
          code: ErrorCode.INTERNAL_ERROR,
          message: ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR],
        }),
      );
    });

    it("emits specific error on RoomError during leaveRoom", async () => {
      vi.mocked(roomService.leaveRoomWithResult).mockRejectedValue(
        new RoomError(ErrorCode.ROOM_NOT_FOUND),
      );
      await handler.handleLeaveRoom(client, server, { roomId: "r1" });
      expect(client.emit).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.objectContaining({
          code: ErrorCode.ROOM_NOT_FOUND,
        }),
      );
    });
  });

  describe("single active room switching & prior room notification", () => {
    it("leaves prior socket room channels and notifies auto-left room on handleCreateRoom", async () => {
      const prevEmit = vi.fn();
      const nspServer = {
        to: vi.fn().mockReturnValue({ emit: prevEmit }),
      };
      (client as any).id = "sock-1";
      (client as any).rooms = new Set([
        "sock-1",
        "room:r-old",
        "room:r-new",
        "player:u1",
      ]);
      (client as any).nsp = { server: nspServer };

      roomService.getUserActiveRoomIds = vi
        .fn()
        .mockResolvedValue([{ roomId: "r-old" }, { roomId: "r-new" }]);
      roomService.getRoom = vi.fn().mockResolvedValue({
        id: "r-old",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "u2" }],
      });
      vi.mocked(roomService.createRoomWithMembership).mockResolvedValue({
        room: {
          id: "r-new",
          code: "NEW123",
          type: "PUBLIC",
          hostId: "u1",
          maxPlayers: 100,
        },
        hostMembershipId: "rp-host",
      } as any);

      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 100,
      });

      expect(client.leave).toHaveBeenCalledWith("room:r-old");
      expect(client.leave).not.toHaveBeenCalledWith("room:r-new");
      expect(client.leave).not.toHaveBeenCalledWith("player:u1");
      expect(roomService.getRoom).toHaveBeenCalledWith("r-old", {
        skipCache: true,
      });
      expect(roomService.getRoom).not.toHaveBeenCalledWith("r-new");
      expect(nspServer.to).toHaveBeenCalledWith("room:r-old");
      expect(prevEmit).toHaveBeenCalledWith(
        ServerEvent.PLAYER_LEFT,
        expect.objectContaining({ roomId: "r-old", playerId: "u1" }),
      );
    });

    it("leaves prior socket room channels and skips PLAYER_LEFT when user is still in prior room on handleJoinRoom", async () => {
      const prevEmit = vi.fn();
      const nspServer = {
        to: vi.fn().mockReturnValue({ emit: prevEmit }),
      };
      (client as any).id = "sock-1";
      (client as any).rooms = new Set(["sock-1", "room:r-old", "room:r-next"]);
      (client as any).nsp = { server: nspServer };

      roomService.getUserActiveRoomIds = vi
        .fn()
        .mockResolvedValue([{ roomId: "r-old" }]);
      roomService.getRoom = vi.fn().mockResolvedValue({
        id: "r-old",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "u1" }],
      });
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r-next",
        code: "NEXT12",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [{ userId: "u1", user: { username: "Alice" } }],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "NEXT12" });

      expect(client.leave).toHaveBeenCalledWith("room:r-old");
      expect(client.leave).not.toHaveBeenCalledWith("room:r-next");
      expect(nspServer.to).not.toHaveBeenCalledWith("room:r-old");
    });

    it("logs warning when notifying prior auto-left room fails with Error or non-Error", async () => {
      const logger = (
        handler as unknown as { logger: { warn: ReturnType<typeof vi.fn> } }
      ).logger;
      const warnSpy = vi.spyOn(logger, "warn");

      roomService.getUserActiveRoomIds = vi
        .fn()
        .mockResolvedValue([{ roomId: "r-err" }, { roomId: "r-str" }]);
      roomService.getRoom = vi
        .fn()
        .mockRejectedValueOnce(new Error("db read failed"))
        .mockRejectedValueOnce("string-failure");
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r-next",
        code: "NEXT12",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [{ userId: "u1", user: { username: "Alice" } }],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "NEXT12" });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to dispatch PLAYER_LEFT for auto-left room r-err (user u1): db read failed",
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to dispatch PLAYER_LEFT for auto-left room r-str (user u1): string-failure",
        ),
      );
    });

    it("propagates newHostId in PLAYER_LEFT when bindAutoLeftRoomsHook handles host transfer", async () => {
      let registeredHook:
        | ((
            removedRooms: Array<{
              roomId: string;
              count: number;
              metadataChanged?: boolean;
              newHostId?: string;
              membershipId?: string;
            }>,
            userId: string,
          ) => Promise<void>)
        | undefined;
      roomService.setOnAutoLeftRooms = vi.fn((hook) => {
        registeredHook = hook;
      });
      roomService.getRoom = vi.fn().mockResolvedValue({
        id: "r-priv",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        hostId: "u-next",
        players: [{ userId: "u-next", user: { username: "Bob" } }],
      });

      const prevEmit = vi.fn();
      const hookServer = {
        to: vi.fn().mockReturnValue({ emit: prevEmit }),
      } as unknown as Server;

      handler.bindAutoLeftRoomsHook(hookServer);
      expect(registeredHook).toBeDefined();

      await registeredHook!(
        [
          {
            roomId: "r-priv",
            count: 1,
            metadataChanged: true,
            newHostId: "u-next",
          },
        ],
        "host-1",
      );

      expect(hookServer.to).toHaveBeenCalledWith("room:r-priv");
      expect(prevEmit).toHaveBeenCalledWith(ServerEvent.PLAYER_LEFT, {
        roomId: "r-priv",
        playerId: "host-1",
        reason: "LEFT",
        hostId: "u-next",
      });
    });

    it("emits the fresh prevRoom.hostId instead of a stale newHostId on cascading host transfer", async () => {
      let registeredHook:
        | ((
            removedRooms: Array<{
              roomId: string;
              count: number;
              metadataChanged?: boolean;
              newHostId?: string;
              membershipId?: string;
            }>,
            userId: string,
          ) => Promise<void>)
        | undefined;
      roomService.setOnAutoLeftRooms = vi.fn((hook) => {
        registeredHook = hook;
      });
      // Host A transferred to B, then B already transferred to C before A's cleanup read the room.
      roomService.getRoom = vi.fn().mockResolvedValue({
        id: "r-priv",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        hostId: "host-C",
        hostVersion: 2,
        players: [{ userId: "host-C", user: { username: "Charlie" } }],
      });

      const prevEmit = vi.fn();
      const socketsLeave = vi.fn();
      const hookServer = {
        to: vi.fn().mockReturnValue({ emit: prevEmit }),
        in: vi.fn().mockReturnValue({ socketsLeave }),
      } as unknown as Server;

      handler.bindAutoLeftRoomsHook(hookServer);
      expect(registeredHook).toBeDefined();

      await registeredHook!(
        [
          {
            roomId: "r-priv",
            count: 1,
            metadataChanged: true,
            newHostId: "host-B",
            membershipId: "rp-host-A",
          },
        ],
        "host-A",
      );

      expect(hookServer.in).toHaveBeenCalledWith(
        "room-sub:r-priv:host-A:rp-host-A",
      );
      expect(socketsLeave).toHaveBeenCalledWith("room:r-priv");
      expect(socketsLeave).toHaveBeenCalledWith(
        "room-sub:r-priv:host-A:rp-host-A",
      );
      expect(hookServer.to).toHaveBeenCalledWith("room:r-priv");
      expect(prevEmit).toHaveBeenCalledWith(ServerEvent.PLAYER_LEFT, {
        roomId: "r-priv",
        playerId: "host-A",
        reason: "LEFT",
        hostId: "host-C",
        hostVersion: 2,
      });
    });

    it("does not revoke a concurrent rejoin's room subscription when a stale auto-leave fires", async () => {
      let registeredHook:
        | ((
            removedRooms: Array<{
              roomId: string;
              count: number;
              membershipId?: string;
            }>,
            userId: string,
          ) => Promise<void>)
        | undefined;
      roomService.setOnAutoLeftRooms = vi.fn((hook) => {
        registeredHook = hook;
      });
      roomService.getRoom = vi.fn().mockResolvedValue({
        id: "r-priv",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        hostId: "host-B",
        players: [{ userId: "host-B", user: { username: "Bob" } }],
      });

      // Simulated Socket.IO cluster room membership map
      const socketRooms = new Map<string, Set<string>>([
        [
          "sock-rejoined",
          new Set([
            "sock-rejoined",
            "room:r-priv",
            "room-sub:r-priv:u1:rp-new",
          ]),
        ],
        [
          "sock-stale",
          new Set(["sock-stale", "room:r-priv", "room-sub:r-priv:u1:rp-old"]),
        ],
      ]);
      const prevEmit = vi.fn();
      const hookServer = {
        to: vi.fn().mockReturnValue({ emit: prevEmit }),
        in: vi.fn((targetRoom: string) => ({
          socketsLeave: (roomToLeave: string) => {
            for (const rooms of socketRooms.values()) {
              if (rooms.has(targetRoom)) {
                rooms.delete(roomToLeave);
              }
            }
          },
        })),
      } as unknown as Server;

      handler.bindAutoLeftRoomsHook(hookServer);
      await registeredHook!(
        [{ roomId: "r-priv", count: 1, membershipId: "rp-old" }],
        "u1",
      );

      // Rejoined socket with rp-new MUST retain room:r-priv
      expect(socketRooms.get("sock-rejoined")?.has("room:r-priv")).toBe(true);
      expect(
        socketRooms.get("sock-rejoined")?.has("room-sub:r-priv:u1:rp-new"),
      ).toBe(true);
      // Stale socket with rp-old MUST be removed from both channels
      expect(socketRooms.get("sock-stale")?.has("room:r-priv")).toBe(false);
      expect(
        socketRooms.get("sock-stale")?.has("room-sub:r-priv:u1:rp-old"),
      ).toBe(false);
    });

    it("skips unversioned channel revocation when membershipId is missing", async () => {
      let registeredHook:
        | ((
            removedRooms: Array<{ roomId: string; count: number }>,
            userId: string,
          ) => Promise<void>)
        | undefined;
      roomService.setOnAutoLeftRooms = vi.fn((hook) => {
        registeredHook = hook;
      });
      roomService.getRoom = vi.fn().mockResolvedValue({
        id: "r-priv",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        hostId: "host-B",
        players: [{ userId: "host-B", user: { username: "Bob" } }],
      });
      const warnSpy = vi.spyOn(
        (handler as unknown as { logger: { warn: ReturnType<typeof vi.fn> } })
          .logger,
        "warn",
      );
      const hookServer = {
        to: vi.fn().mockReturnValue({ emit: vi.fn() }),
        in: vi.fn(),
      } as unknown as Server;

      handler.bindAutoLeftRoomsHook(hookServer);
      await registeredHook!([{ roomId: "r-priv", count: 1 }], "u1");

      expect(hookServer.in).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("missing membershipId"),
      );
    });

    it("binds versioned membership channel on handleCreateRoom and handleJoinRoom, and drops stale tag on rejoin/spectate", async () => {
      const joinOrder: string[] = [];
      (client as any).id = "sock-1";
      (client as any).rooms = new Set([
        "sock-1",
        "room:r-old",
        "room-sub:r-old:u1:rp-old",
      ]);
      client.join = vi.fn().mockImplementation(async (ch: string) => {
        joinOrder.push(ch);
      });
      vi.mocked(roomService.createRoomWithMembership).mockResolvedValueOnce({
        room: {
          id: "r-created",
          code: "CRT001",
          type: "PUBLIC",
          hostId: "u1",
          maxPlayers: 100,
        },
        hostMembershipId: "rp-created",
      } as any);

      await handler.handleCreateRoom(client, {
        roomType: "PUBLIC",
        maxPlayers: 100,
      });

      expect(client.leave).toHaveBeenCalledWith("room:r-old");
      expect(client.leave).toHaveBeenCalledWith("room-sub:r-old:u1:rp-old");
      expect(joinOrder).toEqual([
        "room-sub:r-created:u1:rp-created",
        "room:r-created",
      ]);

      // Rejoin same room with a new membershipId -> drops stale membership tag first
      joinOrder.length = 0;
      (client as any).rooms = new Set([
        "sock-1",
        "room:r-created",
        "room-sub:r-created:u1:rp-created",
      ]);
      vi.mocked(client.leave).mockClear();
      vi.mocked(roomService.joinRoom).mockResolvedValueOnce({
        id: "r-created",
        code: "CRT001",
        hostId: "u1",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        maxPlayers: 100,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [
          { id: "rp-rejoin", userId: "u1", user: { username: "Alice" } },
        ],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "CRT001" });

      expect(client.leave).toHaveBeenCalledWith(
        "room-sub:r-created:u1:rp-created",
      );
      expect(joinOrder).toEqual([
        "room-sub:r-created:u1:rp-rejoin",
        "room:r-created",
      ]);

      // Spectating a room drops stale player membership tag for that room only
      joinOrder.length = 0;
      (client as any).rooms = new Set([
        "sock-1",
        "room:r-active",
        "room-sub:r-active:u1:rp-active",
        "room-sub:r-spec:u1:rp-stale-spec",
      ]);
      vi.mocked(client.leave).mockClear();
      vi.mocked(roomService.joinRoom).mockResolvedValueOnce({
        id: "r-spec",
        code: "SPC001",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.IN_GAME,
        maxPlayers: 100,
        currentMatchId: "m-spec",
        joined: false,
        joinedAs: "SPECTATOR",
        players: [{ id: "rp-host", userId: "u9", user: { username: "Host" } }],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "SPC001" });

      expect(client.leave).toHaveBeenCalledWith(
        "room-sub:r-spec:u1:rp-stale-spec",
      );
      expect(client.leave).not.toHaveBeenCalledWith("room:r-active");
      expect(client.leave).not.toHaveBeenCalledWith(
        "room-sub:r-active:u1:rp-active",
      );
      expect(joinOrder).toEqual(["room:r-spec"]);
    });

    it("keeps existing socket room channels when joining another room as SPECTATOR", async () => {
      (client as any).id = "sock-spec";
      (client as any).rooms = new Set(["sock-spec", "room:r-active"]);
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r-spec",
        code: "SPEC01",
        hostId: "u9",
        type: "PUBLIC",
        status: RoomStatus.IN_GAME,
        maxPlayers: 100,
        currentMatchId: "m-spec",
        joined: false,
        joinedAs: "SPECTATOR",
        players: [{ userId: "u9", user: { username: "Host" } }],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "SPEC01" });

      expect(client.leave).not.toHaveBeenCalledWith("room:r-active");
      expect(client.join).toHaveBeenCalledWith("room:r-spec");
    });

    it("records ownedRoomChannels with current socketAuthEpoch before joining room and membership channels", async () => {
      client.data.socketAuthEpoch = 2;
      const recordedBeforeJoin: Record<
        string,
        { epoch: number; userId: string } | undefined
      > = {};
      vi.mocked(client.join).mockImplementation(async (channel: any) => {
        const owned = client.data.ownedRoomChannels as
          | Map<string, { epoch: number; userId: string }>
          | undefined;
        recordedBeforeJoin[String(channel)] = owned?.get(String(channel));
      });
      vi.mocked(roomService.joinRoom).mockResolvedValue({
        id: "r-rejoin",
        code: "REJ001",
        hostId: "u1",
        type: "PRIVATE",
        status: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        joined: true,
        joinedAs: "PLAYER",
        players: [{ id: "rp-new", userId: "u1", user: { username: "Alice" } }],
      } as any);

      await handler.handleJoinRoom(client, { roomCode: "REJ001" });

      expect(recordedBeforeJoin["room-sub:r-rejoin:u1:rp-new"]).toEqual({
        epoch: 2,
        userId: "u1",
      });
      expect(recordedBeforeJoin["room:r-rejoin"]).toEqual({
        epoch: 2,
        userId: "u1",
      });
    });

    it("aborts join without recording ownership or joining channels when socketAuthEpoch changes during await", async () => {
      client.data.socketAuthEpoch = 1;
      vi.mocked(roomService.joinRoom).mockImplementationOnce(async () => {
        // Re-auth bumps socketAuthEpoch while DB join is in flight.
        client.data.socketAuthEpoch = 2;
        return {
          id: "r-stale",
          code: "STL001",
          hostId: "u1",
          type: "PRIVATE",
          status: RoomStatus.WAITING,
          maxPlayers: 10,
          currentMatchId: null,
          joined: true,
          joinedAs: "PLAYER",
          players: [{ id: "rp-1", userId: "u1", user: { username: "Alice" } }],
        } as any;
      });

      await handler.handleJoinRoom(client, { roomCode: "STL001" });

      expect(client.data.ownedRoomChannels).toBeUndefined();
      expect(client.join).not.toHaveBeenCalled();
      expect(client.emit).not.toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.anything(),
      );
    });

    it("aborts join without recording ownership or joining channels when userId switches during await", async () => {
      client.data.socketAuthEpoch = 1;
      vi.mocked(roomService.joinRoom).mockImplementationOnce(async () => {
        // Socket switches identity to u2 while join is in flight.
        client.data.userId = "u2";
        client.data.socketAuthEpoch = 2;
        return {
          id: "r-u1",
          code: "SWC001",
          hostId: "u1",
          type: "PRIVATE",
          status: RoomStatus.WAITING,
          maxPlayers: 10,
          currentMatchId: null,
          joined: true,
          joinedAs: "PLAYER",
          players: [{ id: "rp-u1", userId: "u1", user: { username: "Alice" } }],
        } as any;
      });

      await handler.handleJoinRoom(client, { roomCode: "SWC001" });

      expect(client.data.ownedRoomChannels).toBeUndefined();
      expect(client.join).not.toHaveBeenCalled();
      expect(client.emit).not.toHaveBeenCalledWith(
        ServerEvent.ROOM_JOINED,
        expect.anything(),
      );
    });
  });
});
