import { Injectable, Logger } from "@nestjs/common";
import { Socket, Server } from "socket.io";
import {
  ClientEvent,
  ServerEvent,
  ErrorCode,
  PlayerStatus,
  RoomStatus,
  type CardEffect,
  type MatchState,
  type SubmitAnswerPayload,
  type RequestSnapshotPayload,
  type CardPickPayload,
  type CardPlayPayload,
  type VoteBanTopicPayload,
  RoomError,
  ERROR_MESSAGE_KEYS,
} from "@arena/shared";
import { RoomService } from "../../modules/room/room.service";

import { MatchService } from "../../modules/match/match.service";
import { GameLoopService } from "../../modules/match/game-loop.service";
import {
  MatchCommandService,
  makeCommandEnvelope,
} from "../../modules/match/match-command.service";
import { ClusterService } from "../../modules/cluster/cluster.service";
import { BaseHandler } from "./base.handler";
import {
  assertValidCommandId,
  assertCardId,
} from "../../modules/match/card-validator";
import { sanitizeCardEffect } from "../../modules/match/match-card-command.helpers";

type DeltaEvent = {
  id: string;
  type: string;
  timestamp: number;
  payload: unknown;
  seqNo: number;
};

function sanitizeDeltaEvents(
  events: DeltaEvent[],
  userId: string,
): DeltaEvent[] {
  const result: DeltaEvent[] = [];
  for (const event of events) {
    if (!event.payload || typeof event.payload !== "object") {
      result.push(event);
      continue;
    }
    const payload = event.payload as Record<string, unknown>;
    if (event.type === "CARD_RESOLVED") {
      const targetPlayerIds = Array.isArray(payload.targetPlayerIds)
        ? payload.targetPlayerIds
        : [];
      if (
        payload.effect &&
        typeof payload.effect === "object" &&
        !targetPlayerIds.includes(userId)
      ) {
        result.push({
          ...event,
          payload: {
            ...payload,
            effect: sanitizeCardEffect(payload.effect as CardEffect),
          },
        });
        continue;
      }
    } else if (event.type === "CARD_OFFER" || event.type === "CARD_PICKED") {
      if (payload.playerId !== userId) {
        continue;
      }
    } else if (event.type === "CLASS_ASSIGNED") {
      const assignments = Array.isArray(payload.assignments)
        ? payload.assignments.filter(
            (a) =>
              a &&
              typeof a === "object" &&
              (a as Record<string, unknown>).playerId === userId,
          )
        : [];
      const sanitizedPayload: Record<string, unknown> = {
        ...payload,
        assignments,
      };
      delete sanitizedPayload.seedUsed;
      result.push({
        ...event,
        payload: sanitizedPayload,
      });
      continue;
    } else if (event.type === "ANSWER_SUBMITTED" && "isCorrect" in payload) {
      const sanitizedPayload = { ...payload };
      delete sanitizedPayload.isCorrect;
      result.push({
        ...event,
        payload: sanitizedPayload,
      });
      continue;
    }
    result.push(event);
  }
  return result;
}

@Injectable()
export class MatchHandler extends BaseHandler {
  private readonly logger = new Logger(MatchHandler.name);

  constructor(
    private readonly roomService: RoomService,
    private readonly matchService: MatchService,
    private readonly gameLoopService: GameLoopService,
    // B4b: route SUBMIT_ANSWER to the owner via the durable command channel.
    private readonly matchCommand: MatchCommandService,
    private readonly cluster: ClusterService,
  ) {
    super();
  }

  async handleStartMatch(
    client: Socket,
    server: Server,
    payload: { roomId: string },
  ) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);

        const room = await this.roomService.getRoom(payload.roomId);
        if (room.hostId !== userId) {
          throw new RoomError(ErrorCode.NOT_ROOM_HOST);
        }

        if (room.type !== "PRIVATE") {
          throw new RoomError(ErrorCode.INVALID_ROOM_TYPE);
        }

        if (room.status !== RoomStatus.WAITING) {
          throw new RoomError(ErrorCode.ROOM_ALREADY_STARTED);
        }

        const match = await this.gameLoopService.forceStartRoomMatch(
          payload.roomId,
          server,
          { expectedHostId: userId },
        );

        this.logger.log(`Match starting: ${match.id}`);
      },
      (error) => {
        const code = this.getErrorCode(error);
        let msg =
          error instanceof RoomError
            ? ERROR_MESSAGE_KEYS[error.code]
            : this.getErrorMessage(error);
        if (code === ErrorCode.INTERNAL_ERROR) {
          this.logger.error("Error starting match:", error);
          msg = ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR];
        }
        this.emitError(client, code, msg, ClientEvent.START_MATCH);
      },
    );
  }

  async handleSubmitAnswer(client: Socket, payload: SubmitAnswerPayload) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);

        // Batch 4: avoid calling getStateMachine() on non-owner nodes so they
        // do not hydrate and retain state machines they do not own. Only run
        // the fast immutable-roster pre-check from local cache when this node
        // owns the match. Do NOT reject DISCONNECTED here — a player_reconnect
        // command may already be ahead of SUBMIT_ANSWER in the stream; the
        // owner's consumer checks DISCONNECTED authoritatively in order.
        const stateMachine = this.matchService.isOwnedMatch(payload.matchId)
          ? this.matchService.getCachedStateMachine(payload.matchId)
          : undefined;
        if (stateMachine) {
          // Drop-in spectating baseline: gate answer submission on the
          // server so a late-joiner who is not a registered player in the
          // match cannot submit answers even if they emit SUBMIT_ANSWER.
          // The state machine is the source of truth for the player roster.
          const isPlayerInMatch = stateMachine.getState().players.has(userId);
          if (!isPlayerInMatch) {
            throw new RoomError(ErrorCode.SPECTATOR_CANNOT_ANSWER);
          }
        } else {
          const roomId = await this.matchService.getActiveRoomIdByMatchId(
            payload.matchId,
          );
          if (!roomId) throw new RoomError(ErrorCode.MATCH_NOT_FOUND);
        }

        // B4b single-writer: the SUBMIT_ANSWER can arrive on ANY node, but the
        // authoritative mutation of match:state must happen on the OWNER only
        // (two blind writes on two nodes lose an update). So this handler does
        // NOT apply/persist/emit locally — it durably forwards the command to
        // the per-match stream. The owner's consumer runs the fenced
        // authoritative apply and emits the canonical ANSWER_RESULT (delivered
        // cross-node via the Redis adapter). A non-owner never emits an
        // optimistic result the owner could later contradict.
        await this.matchCommand.forward(
          makeCommandEnvelope({
            matchId: payload.matchId,
            emittedByNodeId: this.cluster.nodeId,
            body: {
              type: "submit_answer",
              userId,
              answer: payload.answer,
              submissionId: payload.submissionId,
              clientTs: Date.now(),
              commandId: payload.submissionId,
            },
          }),
        );

        this.logger.debug(
          `Answer forwarded to owner channel: ${userId} (match ${payload.matchId})`,
        );
      },
      (error) => {
        this.emitCommandError(
          client,
          error,
          "Error submitting answer:",
          ClientEvent.SUBMIT_ANSWER,
          { matchId: payload.matchId, submissionId: payload.submissionId },
        );
      },
    );
  }

  async handleRequestSnapshot(client: Socket, payload: RequestSnapshotPayload) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);

        // Plan D: room authorization BEFORE any state-machine work.
        // Resolve roomId via a cache-first lookup on the in-memory
        // stateMachines map; on cache miss MatchService falls back to a
        // minimal `select: { roomId }` Prisma read. Either way, no
        // Redis deserialize / answer rehydrate runs for an unauthorized
        // client.
        // H6: socket channel membership. Players and drop-in spectators
        // both join `room:${roomId}` via JOIN_ROOM; outsiders are rejected.
        const stateMachine = await this.getAuthorizedStateMachine(
          client,
          payload.matchId,
        );

        // The snapshot is already client-safe: MatchStateMachine.getSnapshot
        // returns only the question (no correctAnswer), so no answer leak
        // is possible through this endpoint. We intentionally do NOT check
        // whether the requester is in the player roster here, because
        // spectators are exactly the new caller profile that the baseline
        // unlocks.
        // Delta replay contract (Plan D): decide delta vs full from the
        // client's `lastSeenSeqNo` cursor and the current event-log
        // window. Emit a delta EVENT_BATCH only when the cursor is
        // in-range — the client has applied events up to `cursor` and
        // the log still retains everything after it. Otherwise fall
        // back to a full SNAPSHOT: fresh hydrate (cursor 0), a cursor
        // older than the retained log (missed events are gone), a
        // cursor ahead of head (corrupt client state), or an empty log.
        const head = stateMachine.getHeadSeqNo();
        const floor = stateMachine.getFloorSeqNo();
        const cursor = payload.lastSeenSeqNo;
        const canDelta =
          cursor > 0 && head > 0 && cursor >= floor && cursor <= head;

        if (canDelta) {
          const events = sanitizeDeltaEvents(
            stateMachine.getDelta(cursor),
            userId,
          );
          client.emit(ServerEvent.EVENT_BATCH, {
            matchId: payload.matchId,
            events,
          });
          this.logger.debug(
            `Delta sent to ${userId} for match ${payload.matchId} ` +
              `(${events.length} events, cursor ${cursor}→${head})`,
          );
        } else {
          // Pass `head` (not the client's cursor) so the snapshot's
          // lastEventSeqNo reflects the real log head — that is how the
          // client learns which cursor to send on its next reconnect.
          const snapshot = stateMachine.getSnapshot(head, userId);
          client.emit(ServerEvent.SNAPSHOT, snapshot);
          this.logger.debug(
            `Snapshot sent to ${userId} for match ${payload.matchId}`,
          );
        }
      },
      (error) => {
        const code = this.getErrorCode(error);
        let msg =
          error instanceof RoomError
            ? ERROR_MESSAGE_KEYS[error.code]
            : this.getErrorMessage(error);
        if (code === ErrorCode.INTERNAL_ERROR) {
          this.logger.error("Error sending snapshot:", error);
          msg = ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR];
        }
        this.emitError(client, code, msg, ClientEvent.REQUEST_SNAPSHOT, {
          matchId: payload.matchId,
        });
      },
    );
  }

  // -------------------------------------------------------------------------
  // Phase 2 — Class + Card Hybrid handlers (sub-task D).
  // Source of truth: memory-bank/spec/class-cards-phase.md §5.2 sub-task D.
  //
  // These are ADDITIVE — they do not touch `handleStartMatch`,
  // `handleSubmitAnswer`, or `handleRequestSnapshot`. They follow the
  // same pattern as `handleSubmitAnswer` for the roomId authorization
  // gate + the durable command-forward path: the boundary only
  // validates + forwards the envelope to the owner command channel,
  // and the owner's consumer (`MatchCommandService.applyCardPick
  // Authoritative` / `applyCardPlayAuthoritative`) runs the
  // authoritative validate → resolve → expand → mutate → persist →
  // broadcast sequence in ONE serialised consumer step. The handler
  // never mutates state machine or broadcasts locally, so two blind
  // writes on two nodes cannot both commit a CARD_PICKED /
  // CARD_RESOLVED event.
  // -------------------------------------------------------------------------

  // `handleCardPick` — client picked one of the offered cards.
  // The card is removed from the player's hand on the owner side via
  // `MatchStateMachine.pickCard`; CARD_PICKED is broadcast by the
  // owner only.
  async handleCardPick(
    client: Socket,
    _server: Server,
    payload: CardPickPayload,
  ) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);
        assertValidCommandId(payload.commandId);
        assertCardId(payload.cardId);

        const stateMachine = await this.getAuthorizedStateMachine(
          client,
          payload.matchId,
        );

        const state = stateMachine.getState();
        this.assertActivePlayer(state, userId);

        // B4b-style single-writer: the boundary forwards the command
        // to the per-match stream; the owner applies + persists +
        // broadcasts CARD_PICKED exactly once. The handler MUST NOT
        // call `pickCard` or emit `CARD_PICKED` locally — the dispatch
        // path on the owner is the only authoritative apply point.
        await this.matchCommand.forward(
          makeCommandEnvelope({
            matchId: payload.matchId,
            emittedByNodeId: this.cluster.nodeId,
            body: {
              type: "card_pick",
              userId,
              commandId: payload.commandId,
              cardId: payload.cardId,
              offerSeqNo: payload.offerSeqNo,
            },
          }),
        );

        this.logger.debug(
          `Card pick forwarded to owner channel: ${userId} (match ${payload.matchId}, card ${payload.cardId})`,
        );
      },
      (error) => {
        this.emitCommandError(
          client,
          error,
          "Error handling card pick:",
          ClientEvent.CARD_PICK,
          { matchId: payload.matchId, commandId: payload.commandId },
        );
      },
    );
  }

  // `handleCardPlay` — apply the picked card. The boundary validates
  // the command and forwards it; the owner reads the current round /
  // AOE count, runs `validateCardCommand`, resolves the template,
  // expands targets, calls `MatchStateMachine.playCard`, fenced-persists,
  // and broadcasts `CARD_RESOLVED` (sanitized to room + full to each
  // target) — all in ONE serialised consumer step.
  async handleCardPlay(
    client: Socket,
    _server: Server,
    payload: CardPlayPayload,
  ) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);
        assertValidCommandId(payload.commandId);
        assertCardId(payload.cardId);

        const stateMachine = await this.getAuthorizedStateMachine(
          client,
          payload.matchId,
        );

        const state = stateMachine.getState();
        this.assertActivePlayer(state, userId);

        // Single-writer forward: the boundary does NO state-machine
        // mutation, NO persistence, and NO broadcast. The owner's
        // consumer is the sole writer, so two blind writes on two
        // nodes cannot both commit a CARD_RESOLVED event.
        await this.matchCommand.forward(
          makeCommandEnvelope({
            matchId: payload.matchId,
            emittedByNodeId: this.cluster.nodeId,
            body: {
              type: "card_play",
              userId,
              commandId: payload.commandId,
              cardId: payload.cardId,
              offerSeqNo: payload.offerSeqNo,
              targetPlayerId: payload.targetPlayerId,
            },
          }),
        );

        this.logger.debug(
          `Card play forwarded to owner channel: ${userId} (match ${payload.matchId}, card ${payload.cardId})`,
        );
      },
      (error) => {
        this.emitCommandError(
          client,
          error,
          "Error handling card play:",
          ClientEvent.CARD_PLAY,
          { matchId: payload.matchId, commandId: payload.commandId },
        );
      },
    );
  }

  // -------------------------------------------------------------------------
  // Internal helpers (sub-task D)
  // -------------------------------------------------------------------------

  private async getAuthorizedStateMachine(client: Socket, matchId: string) {
    const roomId = await this.matchService.getRoomIdByMatchId(matchId);
    if (!roomId) throw new RoomError(ErrorCode.MATCH_NOT_FOUND);
    if (!client.rooms.has(`room:${roomId}`)) {
      throw new RoomError(ErrorCode.UNAUTHORIZED);
    }
    const stateMachine = await this.matchService.getStateMachine(matchId);
    if (!stateMachine) throw new RoomError(ErrorCode.MATCH_NOT_FOUND);
    return stateMachine;
  }

  private emitCommandError(
    client: Socket,
    error: unknown,
    logLabel: string,
    failedEvent: ClientEvent,
    extra: Record<string, unknown> = {},
  ): void {
    const code =
      error instanceof RoomError ? error.code : this.getErrorCode(error);
    let msg = ERROR_MESSAGE_KEYS[code] ?? this.getErrorMessage(error);
    if (code === ErrorCode.INTERNAL_ERROR) {
      this.logger.error(logLabel, error);
      msg = ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR];
    }
    client.emit(ServerEvent.ERROR, {
      code,
      message: msg,
      failedEvent,
      ...extra,
    });
  }

  private assertActivePlayer(
    state: MatchState | null | undefined,
    userId: string,
  ): void {
    if (!state?.players) {
      throw new RoomError(ErrorCode.SPECTATOR_CANNOT_ANSWER);
    }
    const player = state.players.get(userId);
    if (!player) {
      throw new RoomError(ErrorCode.SPECTATOR_CANNOT_ANSWER);
    }
    if (
      player.status === PlayerStatus.ELIMINATED ||
      player.status === PlayerStatus.WINNER
    ) {
      throw new RoomError(ErrorCode.SPECTATOR_CANNOT_ANSWER);
    }
    // Do NOT reject DISCONNECTED here — a non-owner node may hold a stale
    // cached state machine (30m TTL) or a player_reconnect command may already
    // be ahead in the stream. The owner's consumer checks DISCONNECTED
    // authoritatively in stream order.
  }

  async handleVoteBanTopic(
    client: Socket,
    _server: Server,
    payload: VoteBanTopicPayload,
  ) {
    return this.runSafely(
      client,
      async () => {
        const userId = this.requireAuth(client);

        const stateMachine = await this.getAuthorizedStateMachine(
          client,
          payload.matchId,
        );

        const state = stateMachine.getState();
        this.assertActivePlayer(state, userId);

        await this.matchCommand.forward(
          makeCommandEnvelope({
            matchId: payload.matchId,
            emittedByNodeId: this.cluster.nodeId,
            body: {
              type: "vote_ban_topic",
              userId,
              topic: payload.topic,
              ...(payload.commandId ? { commandId: payload.commandId } : {}),
            },
          }),
        );

        this.logger.debug(
          `Vote ban topic forwarded to owner channel: ${userId} (match ${payload.matchId}, topic ${payload.topic})`,
        );
      },
      (error) => {
        this.emitCommandError(
          client,
          error,
          "Error voting ban topic:",
          ClientEvent.VOTE_BAN_TOPIC,
          {
            matchId: payload.matchId,
            ...(payload.commandId ? { commandId: payload.commandId } : {}),
          },
        );
      },
    );
  }
}
