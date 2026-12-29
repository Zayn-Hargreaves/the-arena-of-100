import { Injectable, Logger } from "@nestjs/common";
import { Socket, Server } from "socket.io";
import {
  ClientEvent,
  ServerEvent,
  ErrorCode,
  RoomStatus,
  getRoomChannel,
  type CreateRoomPayload,
  type ErrorPayload,
  type JoinRoomPayload,
  type LeaveRoomPayload,
  type RoomCreatedPayload,
  type RoomJoinedPayload,
  type RoomPlayerJoinedPayload,
  type RoomPlayerLeftPayload,
  RoomError,
  ERROR_MESSAGE_KEYS,
} from "@arena/shared";
import {
  type AutoLeftRoomRecord,
  RoomService,
} from "../../modules/room/room.service";
import {
  ROOM_MEMBERSHIP_CHANNEL_PREFIX,
  getRoomMembershipChannel,
  getUserRoomMembershipChannelPrefix,
} from "../../modules/room/room-channel";
import { PresenceService } from "../../modules/match/presence.service";
import { GameLoopService } from "../../modules/match/game-loop.service";
import { LobbyCountdownService } from "../../modules/match/lobby-countdown.service";
import { BaseHandler } from "./base.handler";

@Injectable()
export class RoomHandler extends BaseHandler {
  private readonly logger = new Logger(RoomHandler.name);

  constructor(
    private readonly roomService: RoomService,
    private readonly gameLoopService: GameLoopService,
    private readonly lobbyCountdownService: LobbyCountdownService,
    private readonly presenceService: PresenceService,
  ) {
    super();
  }

  bindAutoLeftRoomsHook(server: Server): void {
    this.roomService.setOnAutoLeftRooms((removedRooms, userId) =>
      this.notifyPriorRoomsLeft(server, userId, removedRooms),
    );
  }

  async handleCreateRoom(client: Socket, payload: CreateRoomPayload) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);
        const useSharedAutoLeaveHook =
          this.roomService.hasOnAutoLeftRooms?.() ?? false;
        const priorRoomIds = useSharedAutoLeaveHook
          ? []
          : await this.getPriorActiveRoomIds(userId);
        const { room, hostMembershipId } =
          await this.roomService.createRoomWithMembership(
            userId,
            payload.roomType,
            payload.maxPlayers,
            payload.timeLimit,
            payload.category,
          );

        const membershipChannel = hostMembershipId
          ? getRoomMembershipChannel(room.id, userId, hostMembershipId)
          : undefined;

        // Leave any previous room socket channels to maintain 1 active room subscription
        await this.leaveOtherSocketRooms(client, room.id, membershipChannel);

        if (!useSharedAutoLeaveHook) {
          await this.notifyPriorRoomsLeft(
            client.nsp.server,
            userId,
            priorRoomIds
              .filter((id) => id !== room.id)
              .map((roomId) => ({ roomId })),
          );
        }

        if (membershipChannel) {
          await client.join(membershipChannel);
        }
        await client.join(getRoomChannel(room.id));

        // Same as handleJoinRoom: the presence sweep only sees the host
        // as online once this key exists. Without it, a host who creates
        // a room and is still waiting for their first heartbeat can be
        // swept as "stale" and the room disbanded under them.
        // Best-effort: room + socket channel already exist; a Redis blip
        // must not turn a successful create into ERROR after the fact.
        // Heartbeat + ROOM_SWEEP_GRACE_PERIOD cover a missing key.
        await this.updatePresenceBestEffort(room.id, userId);

        client.emit(ServerEvent.ROOM_CREATED, {
          roomId: room.id,
          code: room.code,
          hostId: room.hostId,
          ...(typeof room.hostVersion === "number"
            ? { hostVersion: room.hostVersion }
            : {}),
          roomType: room.type,
          roomStatus: RoomStatus.WAITING,
          maxPlayers: room.maxPlayers,
          currentMatchId: null,
          players: [
            {
              playerId: userId,
              playerName: client.data.username,
              isOnline: true,
            },
          ],
          // The host is always a player; mirrors RoomJoinedPayload
          // shape so the frontend can rely on a single `joinMode` field.
          joinedAs: "PLAYER",
        } satisfies RoomCreatedPayload);

        this.logger.log(`Room created via socket: ${room.code}`);
      },
      (error) => {
        const code = this.getErrorCode(error);
        let msg =
          error instanceof RoomError
            ? /* c8 ignore next */
              (ERROR_MESSAGE_KEYS[error.code] ?? this.getErrorMessage(error))
            : this.getErrorMessage(error);
        if (code === ErrorCode.INTERNAL_ERROR) {
          this.logger.error("Error creating room:", error);
          msg = ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR];
        }
        this.emitError(client, code, msg, ClientEvent.CREATE_ROOM);
      },
    );
  }

  async handleJoinRoom(client: Socket, payload: JoinRoomPayload) {
    return this.runSafely(
      client,
      () => this.joinRoomInternal(client, payload),
      (error) =>
        this.handleRoomError(client, error, "Error joining room:", {
          failedEvent: ClientEvent.JOIN_ROOM,
          requestId: payload.requestId,
          roomCode: payload.roomCode,
        }),
    );
  }

  private async joinRoomInternal(
    client: Socket,
    payload: JoinRoomPayload,
  ): Promise<void> {
    const userId = this.requireAuth(client);
    const socketAuthEpoch =
      typeof client.data?.socketAuthEpoch === "number"
        ? client.data.socketAuthEpoch
        : undefined;

    if (!payload.roomCode) throw new RoomError(ErrorCode.ROOM_NOT_FOUND);

    const useSharedAutoLeaveHook =
      this.roomService.hasOnAutoLeftRooms?.() ?? false;
    const priorRoomIds = useSharedAutoLeaveHook
      ? []
      : await this.getPriorActiveRoomIds(userId);
    const room = await this.roomService.joinRoom(payload.roomCode, userId);

    // Spectators still join the Socket.io room channel so they receive
    // the same ROUND_STARTED / ROUND_ENDED / MATCH_FINISHED events as
    // players. We do NOT broadcast a PLAYER_JOINED to other players for
    // a spectator (it would look like a new participant) and we do NOT
    // call maybeStartPublicCountdown (spectators never start a match).
    const isSpectator = room.joinedAs === "SPECTATOR";
    const isActiveJoin = room.joined && !isSpectator;

    const membershipId = !isSpectator
      ? room.players.find((p) => p.userId === userId)?.id
      : undefined;
    const membershipChannel = membershipId
      ? getRoomMembershipChannel(room.id, userId, membershipId)
      : undefined;

    // Spectators do not transfer active room membership, so keep their
    // existing socket room subscriptions intact when spectating another room,
    // while dropping any stale player membership tag for this room.
    if (!this.isCurrentSocketIdentity(client, userId, socketAuthEpoch)) {
      return;
    }
    if (!isSpectator) {
      await this.leaveOtherSocketRooms(client, room.id, membershipChannel);
    } else {
      await this.leaveStaleRoomMembershipChannels(client, room.id, userId);
    }

    if (!this.isCurrentSocketIdentity(client, userId, socketAuthEpoch)) {
      return;
    }
    if (!useSharedAutoLeaveHook && isActiveJoin) {
      await this.notifyPriorRoomsLeft(
        client.nsp.server,
        userId,
        priorRoomIds
          .filter((id) => id !== room.id)
          .map((roomId) => ({ roomId })),
      );
    }

    if (!this.isCurrentSocketIdentity(client, userId, socketAuthEpoch)) {
      return;
    }
    if (membershipChannel) {
      this.markRoomChannelOwned(
        client,
        membershipChannel,
        userId,
        socketAuthEpoch,
      );
      await client.join(membershipChannel);
      if (!this.isCurrentSocketIdentity(client, userId, socketAuthEpoch)) {
        this.leaveChannelIfNotReowned(
          client,
          membershipChannel,
          socketAuthEpoch,
        );
        return;
      }
    }
    const roomChannel = getRoomChannel(room.id);
    this.markRoomChannelOwned(client, roomChannel, userId, socketAuthEpoch);
    await client.join(roomChannel);
    if (!this.isCurrentSocketIdentity(client, userId, socketAuthEpoch)) {
      this.leaveChannelIfNotReowned(client, roomChannel, socketAuthEpoch);
      return;
    }

    // The presence sweep (every 5s) only sees a player as online once
    // this key exists — otherwise a player who joins and is still
    // waiting for their first heartbeat can be swept as "stale"
    // seconds after joining. We already accept their socket as online
    // below (isOnline: true for the joiner), so make that true in
    // Redis too instead of leaving it to the first heartbeat.
    await this.updatePresenceBestEffort(room.id, userId);

    if (isActiveJoin) {
      client.to(`room:${room.id}`).emit(ServerEvent.PLAYER_JOINED, {
        roomId: room.id,
        playerId: userId,
        playerName: client.data.username,
        isOnline: true,
      } satisfies RoomPlayerJoinedPayload);
    }
    client.emit(ServerEvent.ROOM_JOINED, {
      roomId: room.id,
      code: room.code,
      ...(payload.requestId !== undefined
        ? { requestId: payload.requestId }
        : {}),
      hostId: room.hostId,
      ...(typeof room.hostVersion === "number"
        ? { hostVersion: room.hostVersion }
        : {}),
      roomType: room.type,
      roomStatus: room.status,
      maxPlayers: room.maxPlayers,
      currentMatchId: room.currentMatchId,
      countdownEndsAt: await this.lobbyCountdownService.getCountdownEnd(
        room.id,
      ),
      joinedAs: room.joinedAs,
      players: await this.buildRoomJoinedPlayers(room, userId),
    } satisfies RoomJoinedPayload);

    if (isActiveJoin) {
      await this.lobbyCountdownService.maybeStartPublicCountdown(
        room.id,
        client.nsp.server,
      );
    }

    this.logger.log(
      `${isSpectator ? "Spectator" : "Player"} ${userId} joined room ${room.code} via socket (mode=${room.joinedAs})`,
    );
  }

  private isCurrentSocketIdentity(
    client: Socket,
    userId: string,
    socketAuthEpoch?: number,
  ): boolean {
    if (client.data?.userId !== userId) return false;
    if (
      socketAuthEpoch !== undefined &&
      client.data?.socketAuthEpoch !== socketAuthEpoch
    ) {
      return false;
    }
    return true;
  }

  private markRoomChannelOwned(
    client: Socket,
    channel: string,
    userId: string,
    socketAuthEpoch?: number,
  ): void {
    if (typeof socketAuthEpoch !== "number") return;
    let owned = client.data.ownedRoomChannels as
      | Map<string, { epoch: number; userId: string }>
      | undefined;
    if (!owned) {
      owned = new Map<string, { epoch: number; userId: string }>();
      client.data.ownedRoomChannels = owned;
    }
    const currentOwner = owned.get(channel);
    if (!currentOwner || socketAuthEpoch >= currentOwner.epoch) {
      owned.set(channel, { epoch: socketAuthEpoch, userId });
    }
  }

  private leaveChannelIfNotReowned(
    client: Socket,
    channel: string,
    socketAuthEpoch?: number,
  ): void {
    if (typeof socketAuthEpoch === "number") {
      const owned = client.data?.ownedRoomChannels as
        | Map<string, { epoch: number; userId: string }>
        | undefined;
      const currentOwner = owned?.get(channel);
      const activeUserId = (client.data?.pendingAuthUserId ??
        client.data?.userId) as string | undefined;
      if (
        currentOwner !== undefined &&
        currentOwner.epoch > socketAuthEpoch &&
        currentOwner.userId === activeUserId
      ) {
        return;
      }
      if (currentOwner?.epoch === socketAuthEpoch) {
        owned?.delete(channel);
      }
    }
    void client.leave(channel);
  }

  private deleteOwnedRoomChannel(client: Socket, channel: string): void {
    (
      client.data?.ownedRoomChannels as Map<string, unknown> | undefined
    )?.delete(channel);
  }

  private async leaveOtherSocketRooms(
    client: Socket,
    activeRoomId: string,
    activeMembershipChannel?: string,
  ): Promise<void> {
    const activeRoomChannel = getRoomChannel(activeRoomId);
    const leaves: Promise<unknown>[] = [];
    for (const roomName of Array.from(client.rooms ?? [])) {
      if (roomName === client.id) continue;
      if (
        (roomName.startsWith("room:") && roomName !== activeRoomChannel) ||
        (roomName.startsWith(ROOM_MEMBERSHIP_CHANNEL_PREFIX) &&
          roomName !== activeMembershipChannel)
      ) {
        this.deleteOwnedRoomChannel(client, roomName);
        leaves.push(Promise.resolve(client.leave(roomName)));
      }
    }
    if (leaves.length > 0) {
      await Promise.all(leaves);
    }
  }

  private async leaveStaleRoomMembershipChannels(
    client: Socket,
    roomId: string,
    userId: string,
    keepChannel?: string,
  ): Promise<void> {
    const prefix = getUserRoomMembershipChannelPrefix(roomId, userId);
    const leaves: Promise<unknown>[] = [];
    for (const roomName of Array.from(client.rooms ?? [])) {
      if (roomName.startsWith(prefix) && roomName !== keepChannel) {
        this.deleteOwnedRoomChannel(client, roomName);
        leaves.push(Promise.resolve(client.leave(roomName)));
      }
    }
    if (leaves.length > 0) {
      await Promise.all(leaves);
    }
  }

  private async updatePresenceBestEffort(
    roomId: string,
    userId: string,
  ): Promise<void> {
    await this.presenceService.updatePresence(roomId, userId).catch((error) => {
      this.logger.warn(
        `Presence update failed for user ${userId} in room ${roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private async buildRoomJoinedPlayers(
    room: Awaited<ReturnType<RoomService["joinRoom"]>>,
    joiningUserId: string,
  ): Promise<RoomJoinedPayload["players"]> {
    return Promise.all(
      room.players.map(async (player) => {
        // RoomService.getRoom() always joins the user relation, so
        // `player.user` is guaranteed to be present. If it ever isn't, that
        // is a state-corruption bug — fail fast so the caller gets a
        // descriptive error and tests surface the regression immediately,
        // rather than silently emitting an empty playerName that clients
        // would render as a blank tile in the lobby.
        if (!player.user) {
          const message = `RoomPlayer ${player.userId} in room ${room.id} is missing its user relation; cannot resolve username`;
          this.logger.error(message);
          throw new Error(message);
        }
        const isJoiningUser = player.userId === joiningUserId;
        return {
          playerId: player.userId,
          playerName: player.user.username,
          // Resolve the authoritative online status from the presence
          // service. The joining user is online by definition (we just
          // accepted their socket) so we short-circuit that case. For
          // other players, a presence lookup failure (e.g. Redis
          // timeout) must not reject the whole ROOM_JOINED payload —
          // we degrade to isOnline=false for that one player and log a
          // warning so the operator can investigate.
          isOnline: isJoiningUser
            ? true
            : await this.lookupPlayerOnline(room.id, player.userId),
        };
      }),
    );
  }

  private async lookupPlayerOnline(
    roomId: string,
    userId: string,
  ): Promise<boolean> {
    return this.presenceService.isPresent(roomId, userId).catch((error) => {
      this.logger.warn(
        `Presence lookup failed for player ${userId} in room ${roomId}; defaulting isOnline=false: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    });
  }

  private handleRoomError(
    client: Socket,
    error: unknown,
    logMessage: string,
    context?: Pick<ErrorPayload, "failedEvent" | "requestId" | "roomCode">,
  ): void {
    const code = this.getErrorCode(error);
    let msg =
      error instanceof RoomError
        ? /* c8 ignore next */
          (ERROR_MESSAGE_KEYS[error.code] ?? this.getErrorMessage(error))
        : this.getErrorMessage(error);
    if (code === ErrorCode.INTERNAL_ERROR) {
      this.logger.error(logMessage, error);
      msg = ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR];
    }
    this.emitError(client, code, msg, context?.failedEvent, {
      requestId: context?.requestId,
      roomCode: context?.roomCode,
    });
  }

  async handleLeaveRoom(
    client: Socket,
    server: Server,
    payload: LeaveRoomPayload,
  ) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);

        // C1 fix: capture the post-leave room snapshot so we can detect
        // IN_GAME and notify the game loop. RoomService.leaveRoom returns
        // the up-to-date room (it always re-fetches via getRoom at the
        // end), so this is a single round-trip, no extra DB hit.
        const { room: updatedRoom, newHostId } =
          await this.roomService.leaveRoomWithResult(payload.roomId, userId);
        await this.leaveStaleRoomMembershipChannels(
          client,
          payload.roomId,
          userId,
        );
        const roomChannel = getRoomChannel(payload.roomId);
        this.deleteOwnedRoomChannel(client, roomChannel);
        void client.leave(roomChannel);

        // Two diverging paths:
        //
        // 1. IN_GAME / FINISHED rooms have a live match. A voluntary leave
        //    must mark the player as DISCONNECTED in the match state
        //    machine, otherwise the SUBMIT_ANSWER gate (which checks
        //    `status === ACTIVE`) keeps accepting answers from a player
        //    that has no RoomPlayer row and is no longer subscribed to the
        //    ROOM channel. This is a cheating vector — see C1 in the bug
        //    investigation.
        //
        // 2. WAITING / COUNTDOWN rooms have no match. We just broadcast
        //    PLAYER_LEFT so the other players' lobbies update, and call
        //    handleRoomPlayerLeft which cancels the countdown if the
        //    player drop brought the room under MIN_PLAYERS_TO_START.
        await this.dispatchPlayerLeft(
          server,
          payload.roomId,
          userId,
          updatedRoom,
          newHostId,
        );
      },
      (error) => {
        const code = this.getErrorCode(error);
        let msg =
          error instanceof RoomError
            ? /* c8 ignore next */
              (ERROR_MESSAGE_KEYS[error.code] ?? this.getErrorMessage(error))
            : this.getErrorMessage(error);
        if (code === ErrorCode.INTERNAL_ERROR) {
          this.logger.error("Error leaving room:", error);
          msg = ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR];
        }
        this.emitError(client, code, msg, ClientEvent.LEAVE_ROOM);
      },
    );
  }

  private async getPriorActiveRoomIds(userId: string): Promise<string[]> {
    try {
      const activeRooms =
        (await this.roomService.getUserActiveRoomIds(userId)) ?? [];
      return activeRooms.map((ar) => ar.roomId);
    } catch (error) {
      this.logger.warn(
        `Failed to fetch prior active rooms for user ${userId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  private async notifyPriorRoomsLeft(
    server: Server,
    userId: string,
    removedRooms: ReadonlyArray<
      Pick<AutoLeftRoomRecord, "roomId" | "newHostId" | "membershipId">
    >,
  ): Promise<void> {
    if (removedRooms.length === 0) return;

    await Promise.all(
      removedRooms.map(
        async ({ roomId: prevRoomId, newHostId, membershipId }) => {
          try {
            const prevRoom = await this.roomService.getRoom(prevRoomId);
            // Skip if auto-leave in RoomService failed and the user is still a member.
            if (prevRoom.players.some((p) => p.userId === userId)) {
              return;
            }
            // Revoke only the exact membership subscription removed by auto-leave
            // so a concurrent rejoin (new RoomPlayer.id) on any node is untouched.
            this.revokeUserRoomChannel(
              server,
              userId,
              prevRoomId,
              membershipId,
            );
            const nextHostId = newHostId ? prevRoom.hostId : undefined;
            await this.dispatchPlayerLeft(
              server,
              prevRoomId,
              userId,
              prevRoom,
              nextHostId,
            );
          } catch (error) {
            this.logger.warn(
              `Failed to dispatch PLAYER_LEFT for auto-left room ${prevRoomId} (user ${userId}): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        },
      ),
    );
  }

  private revokeUserRoomChannel(
    server: Server,
    userId: string,
    roomId: string,
    membershipId?: string,
  ): void {
    if (!membershipId) {
      this.logger.warn(
        `Skipping room channel revocation for user ${userId} in room ${roomId}: missing membershipId`,
      );
      return;
    }
    if (typeof server?.in !== "function") {
      return;
    }
    const membershipChannel = getRoomMembershipChannel(
      roomId,
      userId,
      membershipId,
    );
    const target = server.in(membershipChannel);
    if (typeof target?.socketsLeave === "function") {
      target.socketsLeave(getRoomChannel(roomId));
      target.socketsLeave(membershipChannel);
    }
  }

  private async dispatchPlayerLeft(
    server: Server,
    roomId: string,
    userId: string,
    updatedRoom: Awaited<ReturnType<RoomService["leaveRoom"]>> | null,
    newHostId?: string,
  ): Promise<void> {
    if (
      updatedRoom?.currentMatchId &&
      (updatedRoom.status === RoomStatus.IN_GAME ||
        updatedRoom.status === RoomStatus.FINISHED)
    ) {
      await this.gameLoopService.handleMatchPlayerLeft(
        updatedRoom.currentMatchId,
        roomId,
        userId,
        server,
      );
    } else {
      server.to(`room:${roomId}`).emit(ServerEvent.PLAYER_LEFT, {
        roomId,
        playerId: userId,
        reason: "LEFT",
        ...(newHostId
          ? {
              hostId: newHostId,
              ...(typeof updatedRoom?.hostVersion === "number"
                ? { hostVersion: updatedRoom.hostVersion }
                : {}),
            }
          : {}),
      } satisfies RoomPlayerLeftPayload);

      await this.lobbyCountdownService.handleRoomPlayerLeft(roomId, server);
    }
  }
}
