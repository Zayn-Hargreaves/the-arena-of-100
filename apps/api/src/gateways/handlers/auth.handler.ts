import { Injectable, Logger } from "@nestjs/common";
import { Socket, Server } from "socket.io";
import {
  ServerEvent,
  ErrorCode,
  ERROR_MESSAGE_KEYS,
  RoomJoinedPayload,
  RoomError,
  getPlayerChannel,
  getRoomChannel,
  type AuthenticatedPayload,
} from "@arena/shared";
import { AuthService } from "../../modules/auth/auth.service";
import { RoomService } from "../../modules/room/room.service";
import {
  getRoomMembershipChannel,
  getUserRoomMembershipChannelPrefix,
} from "../../modules/room/room-channel";
import { MatchService } from "../../modules/match/match.service";
import { GameLoopService } from "../../modules/match/game-loop.service";
import { LobbyCountdownService } from "../../modules/match/lobby-countdown.service";
import { PresenceService } from "../../modules/match/presence.service";
import { BaseHandler } from "./base.handler";

@Injectable()
export class AuthHandler extends BaseHandler {
  private readonly logger = new Logger(AuthHandler.name);
  private readonly connectedPlayers = new Map<string, string>();
  // L2 fix: per-user generation counter. Every time we overwrite
  // the connectedPlayers entry for a user (during AUTHENTICATE), we
  // bump the generation. handleDisconnect compares the captured
  // generation against the live one to decide whether to process
  // the disconnect. This makes the kick-old-socket race explicit:
  //   1. User U has socket S1 in connectedPlayers[U] (gen=1)
  //   2. U opens tab 2 → AUTHENTICATE on S2
  //   3. We kick S1 (disconnect(true)) and overwrite the map to
  //      connectedPlayers[U] = S2 (gen=2)
  //   4. S1's `disconnect` event fires (async) → handleDisconnect(S1)
  // Without the generation check, handleDisconnect would compare
  // connectedPlayers[U] (now S2) with client.id (S1) and find they
  // differ, treating S1 as a stale disconnect. That happens to
  // work, but the implicit ordering between (3) and (4) is
  // Socket.io's internal guarantee. The generation check makes
  // the invariant explicit and survives any future change in
  // Socket.io's connect/disconnect timing.
  private readonly connectionGeneration = new Map<string, number>();

  constructor(
    private readonly authService: AuthService,
    private readonly roomService: RoomService,
    private readonly matchService: MatchService,
    private readonly gameLoopService: GameLoopService,
    private readonly lobbyCountdownService: LobbyCountdownService,
    private readonly presenceService: PresenceService,
  ) {
    super();
  }

  async handleAuthenticate(client: Socket, payload: { token: string }) {
    return this.runSafely(
      client,
      async () => {
        const decoded = this.authService.verifyToken(payload.token);
        if (client.disconnected === true) {
          return;
        }

        // Capture the old socket ID BEFORE recording the new connection so
        // the kick logic can still find and evict the stale session.
        const oldSocketId = this.connectedPlayers.get(decoded.userId);

        // If this same socket was previously authenticated as a DIFFERENT
        // user, clean up that user's mapping and room channels synchronously
        // BEFORE any `await`. Otherwise an interleaved AUTHENTICATE on the
        // same socket or a cross-socket takeover could skip the cleanup or
        // old-socket eviction when this coroutine exits on epoch mismatch.
        const previousUserId = client.data.userId as string | undefined;

        // Record the new connection BEFORE kicking the old one so that
        // oldSocket.disconnect(true) and its async handleDisconnect path
        // see the new socket as the active session (generation mismatch)
        // and treat the stale socket as non-active.
        this.connectedPlayers.set(decoded.userId, client.id);
        const newGen = (this.connectionGeneration.get(decoded.userId) ?? 0) + 1;
        this.connectionGeneration.set(decoded.userId, newGen);
        const socketAuthEpoch =
          ((client.data.socketAuthEpoch as number | undefined) ?? 0) + 1;
        client.data.socketAuthEpoch = socketAuthEpoch;
        client.data.connectionGen = newGen;
        client.data.userId = decoded.userId;
        client.data.username = decoded.username;

        // Kick existing connection of this user synchronously BEFORE any
        // `await` so a concurrent re-auth on this socket or takeover by a
        // third socket cannot drop the eviction of `oldSocketId`.
        if (oldSocketId && oldSocketId !== client.id) {
          this.kickSupersededSocket(client, decoded.userId, oldSocketId);
        }

        // Synchronous user-switch cleanup BEFORE any `await`:
        // 1. Always leave stale `room:*` / `room-sub:*` channels on the
        //    reused socket and track their leave promises on `client.data`
        //    so any superseding AUTHENTICATE on this socket also awaits them.
        // 2. If this socket was still the tracked active session for
        //    `previousUserId`, clear its tracking entry synchronously and
        //    start the async match-disconnect notification (which runs to
        //    completion even if a newer auth epoch supersedes this call).
        let previousUserDisconnectPromise: Promise<void> | null = null;
        if (previousUserId && previousUserId !== decoded.userId) {
          this.enqueuePendingRoomLeaves(
            client,
            this.leaveUserRoomChannels(client),
          );
          if (this.connectedPlayers.get(previousUserId) === client.id) {
            this.clearTrackedConnection(previousUserId);
            previousUserDisconnectPromise = this.notifyTrackedUserDisconnect(
              previousUserId,
              client.nsp?.server,
            );
          }
        }

        // B4b (revert): the per-player `player:${userId}` channel is the
        // submitter-private destination for the owner's canonical
        // ANSWER_RESULT. Cross-node delivery is handled by the Socket.io
        // Redis adapter. Leave any other `player:*` channel first
        // (user-switch on a reused socket), then join the new one.
        const playerChannel = getPlayerChannel(decoded.userId);
        for (const roomName of Array.from(client.rooms ?? [])) {
          if (roomName === client.id || roomName === playerChannel) continue;
          if (roomName.startsWith("player:")) {
            void client.leave(roomName);
          }
        }
        await client.join(playerChannel);
        if (
          !this.isCurrentSocketAuth(client, decoded.userId, socketAuthEpoch)
        ) {
          if (client.data?.userId !== decoded.userId) {
            void client.leave(playerChannel);
          }
          return;
        }

        const pendingRoomLeaves = client.data.pendingRoomLeaves as
          | Promise<void>
          | undefined;
        if (pendingRoomLeaves) {
          await pendingRoomLeaves;
          if (client.data.pendingRoomLeaves === pendingRoomLeaves) {
            delete client.data.pendingRoomLeaves;
          }
          if (
            !this.isCurrentSocketAuth(client, decoded.userId, socketAuthEpoch)
          ) {
            return;
          }
        }

        if (previousUserDisconnectPromise) {
          await previousUserDisconnectPromise;
          if (
            !this.isCurrentSocketAuth(client, decoded.userId, socketAuthEpoch)
          ) {
            return;
          }
        }

        client.emit(ServerEvent.AUTHENTICATED, {
          userId: decoded.userId,
          username: decoded.username,
        } satisfies AuthenticatedPayload);

        this.logger.log(`Player authenticated: ${decoded.username}`);

        // Reconnection sync: restore room/match state bound to this auth epoch
        await this.syncReconnection(client, decoded.userId, socketAuthEpoch);
      },
      (error) => {
        // A WsValidationError means the AUTHENTICATE payload itself was
        // malformed (e.g. { token: 123 } or missing token). Surface that
        // distinctly so the client knows to fix the request shape, not
        // the credentials.
        if (
          error instanceof RoomError &&
          error.code === ErrorCode.INVALID_PAYLOAD
        ) {
          this.emitError(client, error.code, error.message);
          return;
        }

        this.logTokenVerificationFailure(error);
        this.emitError(
          client,
          ErrorCode.INVALID_TOKEN,
          ERROR_MESSAGE_KEYS[ErrorCode.INVALID_TOKEN],
        );
      },
    );
  }

  async handleDisconnect(client: Socket) {
    const userId = client.data?.userId;
    if (userId) {
      const currentSocketId = this.connectedPlayers.get(userId);
      // L2 fix: also compare the captured generation. The
      // socket-id check already does the right thing in practice,
      // but the generation check makes the kick-old-socket race
      // explicit and resilient to Socket.io internal changes.
      const capturedGen = client.data?.connectionGen as number | undefined;
      const liveGen = this.connectionGeneration.get(userId);
      if (
        capturedGen !== undefined &&
        liveGen !== undefined &&
        capturedGen !== liveGen
      ) {
        // The connection was superseded by a newer authenticate.
        // The old socket's disconnect is a no-op.
        this.logger.debug(
          `Stale disconnect for user ${userId} on socket ${client.id} (gen ${capturedGen} < ${liveGen}); ignoring`,
        );
        return;
      }
      // Only delete from map if the disconnected socket is the active session
      if (currentSocketId === client.id) {
        await this.handleTrackedUserSwitchDisconnect(
          userId,
          client.nsp.server,
          client,
        );

        this.logger.log(`Player disconnected: ${userId}`);
      }
    }
  }

  private clearTrackedConnection(userId: string) {
    this.connectedPlayers.delete(userId);
    this.connectionGeneration.delete(userId);
  }

  private kickSupersededSocket(
    client: Socket,
    userId: string,
    oldSocketId: string,
  ) {
    const oldSocket = client.nsp?.sockets.get(oldSocketId);
    if (oldSocket) {
      this.logger.log(`Kicking old socket: ${oldSocketId} for user: ${userId}`);
      oldSocket.emit(ServerEvent.ERROR, {
        code: ErrorCode.UNAUTHORIZED,
        message: ERROR_MESSAGE_KEYS[ErrorCode.UNAUTHORIZED],
      });
      oldSocket.disconnect(true);
    } else {
      // L1 fix: the old socket ID is in our map but Socket.IO has already
      // cleaned it up (e.g. process was OOM-killed and the `disconnect`
      // event was never delivered to us, or the socket was force-closed
      // for an unrelated reason). The stale entry was already overwritten
      // by the set above, so no further cleanup is needed here.
      this.logger.log(
        `Connected-players map had stale entry for user ${userId} (socket ${oldSocketId} no longer in namespace); cleaned up by overwrite`,
      );
    }
  }

  private leaveUserRoomChannels(client: Socket): Promise<unknown>[] {
    // SYNC: initiate leave for every `room:*` / `room-sub:*` channel the
    // socket is currently joined to. Iterating `client.rooms` (no DB) means
    // a `getUserActiveRooms` failure cannot leave stale room memberships on
    // a reused socket — a user-switch re-auth must not receive broadcasts
    // for the previous user. The socket's own room (`client.id`) is skipped
    // because leaving it would force-disconnect the socket itself.
    const leaves: Promise<unknown>[] = [];
    for (const roomName of Array.from(client.rooms ?? [])) {
      if (roomName === client.id) continue;
      if (roomName.startsWith("room:") || roomName.startsWith("room-sub:")) {
        leaves.push(Promise.resolve(client.leave(roomName)));
      }
    }
    return leaves;
  }

  private enqueuePendingRoomLeaves(client: Socket, leaves: Promise<unknown>[]) {
    if (leaves.length === 0) return;
    const existing = client.data.pendingRoomLeaves as Promise<void> | undefined;
    const batch = Promise.allSettled(leaves).then(() => undefined);
    client.data.pendingRoomLeaves = existing
      ? Promise.allSettled([existing, batch]).then(() => undefined)
      : batch;
  }

  private async handleTrackedUserSwitchDisconnect(
    userId: string,
    server: Server | undefined,
    client: Socket,
  ): Promise<void> {
    this.clearTrackedConnection(userId);
    this.leaveUserRoomChannels(client);
    await this.notifyTrackedUserDisconnect(userId, server);
  }

  private async notifyTrackedUserDisconnect(
    userId: string,
    server: Server | undefined,
  ): Promise<void> {
    // DB-touching notification is in its own try/catch so a failure
    // here cannot undo the synchronous socket cleanup above.
    try {
      const userActiveRooms = await this.roomService.getUserActiveRooms(userId);
      await Promise.all(
        userActiveRooms.map(async (rp) => {
          // Re-check tracking: a newer socket may have authenticated as
          // this user during the await. If connectedPlayers[userId] now
          // holds any entry (the one we just deleted), a new session is
          // canonical — skip the state-mutating handlePlayerDisconnect so
          // the live player's state machine is NOT marked DISCONNECTED.
          if (this.connectedPlayers.has(userId)) {
            this.logger.debug(
              `Skipping handlePlayerDisconnect for ${userId} in room ${rp.room.id}: a newer socket has authenticated`,
            );
            return;
          }
          if (rp.room.currentMatchId) {
            await this.gameLoopService.handlePlayerDisconnect(
              rp.room.currentMatchId,
              userId,
              server as Server,
            );
          }
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Failed to notify match of disconnect for ${userId}`,
        error,
      );
    }
  }

  private logTokenVerificationFailure(error: unknown) {
    if (error instanceof Error) {
      this.logger.error(
        `Token verification failed: ${error.message}`,
        error.stack,
      );
      return;
    }

    this.logger.error(`Token verification failed: ${String(error)}`);
  }

  private isCurrentSocketAuth(
    client: Socket,
    userId: string,
    socketAuthEpoch: number,
  ): boolean {
    return (
      client.disconnected !== true &&
      client.data?.userId === userId &&
      client.data?.socketAuthEpoch === socketAuthEpoch
    );
  }

  private async syncReconnection(
    client: Socket,
    userId: string,
    socketAuthEpoch: number,
  ) {
    try {
      const userActiveRooms = await this.roomService.getUserActiveRooms(userId);
      if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) return;
      if (userActiveRooms.length === 0) return;

      // C3 fix: a user can have RoomPlayer rows in more than one active
      // room (e.g. an IN_GAME match and a public lobby they joined from
      // a second tab). Previously this method sorted by joinedAt and
      // re-joined only the most recent room's channel, which meant the
      // other rooms silently stopped receiving broadcasts on this
      // socket. The state machine for the dropped match still had the
      // user as ACTIVE, so the user could keep submitting answers (or
      // just sit in a "ghost" state where they see nothing).
      //
      // The fix is to join ALL active rooms' channels, and for each one
      // with a live matchId, call reconnectPlayer + persist + emit a
      // SNAPSHOT. The user-facing ROOM_JOINED payload is still emitted
      // once for the most recent room only — the web store maintains a
      // single "active room" in its UI, and emitting one per room would
      // clobber it. Other rooms remain reachable: the user can navigate
      // to them and call REQUEST_SNAPSHOT to rehydrate.
      const sortedByJoinedAt = [...userActiveRooms].sort(
        (a, b) => b.joinedAt.getTime() - a.joinedAt.getTime(),
      );
      const mostRecent = sortedByJoinedAt[0];

      // Pass 1: join every channel, re-attach the player to every
      // live match's state machine, AND update the presence
      // record for every room. The ROUND_STARTED / ROUND_ENDED
      // broadcasts for a match A will then be delivered to this
      // socket even if the user is currently looking at room B
      // in the UI. Presence must be touched for ALL rooms —
      // not just the most recent — because the sweeper uses it to
      // mark non-reconnected players stale. The previous
      // implementation only updated presence for the most recent
      // room, leaving the other rooms' presence records pointing
      // at the pre-disconnect state.
      await Promise.all(
        sortedByJoinedAt.map(async (roomPlayer) => {
          if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) {
            return;
          }
          const room = roomPlayer.room;
          if (roomPlayer.id) {
            const membershipChannel = getRoomMembershipChannel(
              room.id,
              userId,
              roomPlayer.id,
            );
            const prefix = getUserRoomMembershipChannelPrefix(room.id, userId);
            const leaves: Promise<unknown>[] = [];
            for (const roomName of Array.from(client.rooms ?? [])) {
              if (
                roomName.startsWith(prefix) &&
                roomName !== membershipChannel
              ) {
                leaves.push(Promise.resolve(client.leave(roomName)));
              }
            }
            if (leaves.length > 0) {
              await Promise.all(leaves);
            }
            if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) {
              return;
            }
            await client.join(membershipChannel);
            if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) {
              void client.leave(membershipChannel);
              return;
            }
          }
          const roomChannel = getRoomChannel(room.id);
          await client.join(roomChannel);
          if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) {
            void client.leave(roomChannel);
            return;
          }
          await this.presenceService.updatePresence(room.id, userId);
          if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) {
            return;
          }

          if (room.currentMatchId) {
            const stateMachine = await this.matchService.getStateMachine(
              room.currentMatchId,
            );
            if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) {
              return;
            }
            if (stateMachine) {
              stateMachine.reconnectPlayer(userId);
              await this.matchService.persistStateMachine(room.currentMatchId);
            }
          }
        }),
      );
      if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) return;

      // Pass 2: emit the user-facing ROOM_JOINED + SNAPSHOT for the
      // most recent room only. The web store has a single `room`
      // slot; emitting more than one would race and clobber.
      // Presence is already updated for every room in Pass 1.
      const mostRecentRoom = mostRecent.room;
      const countdownEndsAt = await this.lobbyCountdownService.getCountdownEnd(
        mostRecentRoom.id,
      );

      const mostRecentRoomPlayers = await Promise.all(
        mostRecentRoom.players.map(async (p) => {
          const isOnline = await this.presenceService.isPresent(
            mostRecentRoom.id,
            p.userId,
          );
          return {
            playerId: p.userId,
            playerName: p.user.username,
            isOnline,
          };
        }),
      );
      if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) return;

      client.emit(ServerEvent.ROOM_JOINED, {
        roomId: mostRecentRoom.id,
        code: mostRecentRoom.code,
        hostId: mostRecentRoom.hostId,
        ...(typeof mostRecentRoom.hostVersion === "number"
          ? { hostVersion: mostRecentRoom.hostVersion }
          : {}),
        roomType: mostRecentRoom.type,
        roomStatus: mostRecentRoom.status,
        maxPlayers: mostRecentRoom.maxPlayers,
        currentMatchId: mostRecentRoom.currentMatchId,
        countdownEndsAt,
        joinedAs: "PLAYER",
        players: mostRecentRoomPlayers,
      } satisfies RoomJoinedPayload);

      // Emit a SNAPSHOT for the most recent room's match so the UI
      // rehydrates question/player state. Other matches will be
      // snapshotable on demand via REQUEST_SNAPSHOT.
      if (mostRecentRoom.currentMatchId) {
        const stateMachine = await this.matchService.getStateMachine(
          mostRecentRoom.currentMatchId,
        );
        if (!this.isCurrentSocketAuth(client, userId, socketAuthEpoch)) return;
        if (stateMachine) {
          // Use log head (same as REQUEST_SNAPSHOT full-snapshot path)
          // so reconnect clients learn a real cursor, not 0.
          client.emit(
            ServerEvent.SNAPSHOT,
            stateMachine.getSnapshot(stateMachine.getHeadSeqNo(), userId),
          );
        }
      }

      if (userActiveRooms.length > 1) {
        this.logger.log(
          `Reconnected user ${userId} to ${userActiveRooms.length} active rooms; ` +
            `primary channel=${mostRecentRoom.id}, also joined: ${sortedByJoinedAt
              .slice(1)
              .map((rp) => rp.room.id)
              .join(", ")}`,
        );
      } else {
        this.logger.log(
          `Reconnected user ${userId} to room ${mostRecentRoom.id}`,
        );
      }
    } catch (error) {
      this.logger.error("Error during reconnection sync:", error);
    }
  }
}
