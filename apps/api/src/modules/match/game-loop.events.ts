import {
  GAME_CONFIG,
  ServerEvent,
  getPlayerChannel,
  getRoomChannel,
  type TopicVotingStartedPayload,
  type TopicVotingSummaryPayload,
  type TopicVotingFinishedPayload,
  type CardId,
  type ClassId,
  type ClassAssignedSocketPayload,
  type EliminationReason,
  type RoundEndedPayload,
} from "@arena/shared";
import type { Server } from "socket.io";

interface MatchStateLike {
  players: Map<string, { name: string }>;
  currentRoundNo: number;
}

/**
 * B4b: the owner's canonical ANSWER_RESULT. Emitted to the SUBMITTER-ONLY
 * `player:${userId}` channel so per-answer correctness stays private to the
 * submitter — the room channel MUST NOT carry it, because every connected
 * client and spectator in the room would otherwise see every other player's
 * `isCorrect` in real time. Cross-node delivery is handled by the Socket.io
 * Redis adapter: each authenticated socket is joined to its own
 * `player:${userId}` channel by `AuthHandler.handleAuthenticate`, so the
 * owner can deliver to a submitter whose socket is on a different node.
 *
 * The payload still carries `userId` + `submissionId` so the submitter's
 * client can match it to its pending submission. Other clients never
 * receive this event at all.
 */
export function emitAnswerResult(
  server: Server,
  _roomId: string,
  matchId: string,
  userId: string,
  result: { submissionId: string; isCorrect: boolean; responseTimeMs: number },
  roundNo: number,
) {
  const channel = getPlayerChannel(userId);
  server.to(channel).emit(ServerEvent.ANSWER_RESULT, {
    matchId,
    userId,
    submissionId: result.submissionId,
    roundNo,
    isCorrect: result.isCorrect,
    responseTimeMs: result.responseTimeMs,
  });
}

export function emitRoundStarted(
  server: Server,
  roomId: string,
  matchId: string,
  state: MatchStateLike,
  question: {
    id: string;
    content: string;
    options: string[];
    difficulty: string;
  },
  endsAt: number,
) {
  // Broadcast ROUND_STARTED (STRIP correctAnswer from question!)
  const channel = getRoomChannel(roomId);
  const clientQuestion = {
    id: question.id,
    content: question.content,
    options: question.options,
    difficulty: question.difficulty,
  };
  server.to(channel).emit(ServerEvent.ROUND_STARTED, {
    matchId,
    roundNo: state.currentRoundNo,
    question: clientQuestion,
    endsAt,
    roundDurationMs: GAME_CONFIG.ROUND_DURATION_MS,
  });
}

export interface RoundEndedEmitContext {
  server: Server;
  roomId: string;
  matchId: string;
  state: MatchStateLike;
  correctAnswer: string;
  survivingCount: number;
  eliminatedIds: string[];
  eliminatedReasons?: Record<string, EliminationReason>;
}

export function emitRoundEnded(ctx: RoundEndedEmitContext) {
  const {
    server,
    roomId,
    matchId,
    state,
    correctAnswer,
    survivingCount,
    eliminatedIds,
    eliminatedReasons,
  } = ctx;
  const channel = getRoomChannel(roomId);
  const payload: RoundEndedPayload = {
    matchId,
    roundNo: state.currentRoundNo,
    correctAnswer, // standalone field, NOT inside question
    survivingCount,
    eliminatedPlayerIds: eliminatedIds,
    ...(eliminatedReasons ? { eliminatedReasons } : {}),
  };
  // Broadcast trimmed ROUND_ENDED delta (no full survivingPlayerIds or playerResults list)
  server.to(channel).emit(ServerEvent.ROUND_ENDED, payload);
}

export interface PlayerEliminatedReason {
  matchId: string;
  roomId: string;
  server: Server;
  state: MatchStateLike;
  playerId: string;
  playerName: string;
  answeredThisRound: boolean;
  /** True when the player still had an online socket at elimination. */
  wasOnline: boolean;
}

export function emitPlayerEliminated(ctx: PlayerEliminatedReason) {
  const {
    server,
    roomId,
    matchId,
    state,
    playerId,
    playerName,
    answeredThisRound,
    wasOnline,
  } = ctx;
  const channel = getRoomChannel(roomId);
  // WRONG_ANSWER: submitted but incorrect.
  // AFK: no answer while still connected (idle / didn't press).
  // TIMEOUT: no answer and already offline (disconnect mid-round).
  let reason: "WRONG_ANSWER" | "AFK" | "TIMEOUT";
  if (answeredThisRound) {
    reason = "WRONG_ANSWER";
  } else if (wasOnline) {
    reason = "AFK";
  } else {
    reason = "TIMEOUT";
  }
  server.to(channel).emit(ServerEvent.PLAYER_ELIMINATED, {
    matchId,
    roundNo: state.currentRoundNo,
    playerId,
    playerName,
    reason,
  });
}

export function emitMatchFinished(
  server: Server,
  roomId: string,
  matchId: string,
  state: MatchStateLike,
  winnerId: string | null,
) {
  const channel = getRoomChannel(roomId);
  const playerInfos = Array.from(state.players.values());
  server.to(channel).emit(ServerEvent.MATCH_FINISHED, {
    matchId,
    winnerId,
    totalRounds: state.currentRoundNo,
    players: playerInfos,
  });
}

export function emitMatchPlayerLeft(
  server: Server,
  roomId: string,
  playerId: string,
  reason: "LEFT" | "STALE" = "LEFT",
) {
  const channel = getRoomChannel(roomId);
  server.to(channel).emit(ServerEvent.PLAYER_LEFT, {
    roomId,
    playerId,
    reason,
  });
}

export function emitMatchDisconnected(
  server: Server,
  roomId: string,
  playerId: string,
) {
  const channel = getRoomChannel(roomId);
  server.to(channel).emit(ServerEvent.PLAYER_LEFT, {
    roomId,
    playerId,
    reason: "DISCONNECTED",
  });
}

// ---------------------------------------------------------------------------
// Topic Ban Voting Emitters (Pre-match Draft)
// ---------------------------------------------------------------------------

export function emitTopicVotingStarted(
  server: Server,
  roomId: string,
  matchId: string,
  candidateTopics: string[],
  endsAt: number,
  durationMs: number = GAME_CONFIG.TOPIC_VOTING_DURATION_MS,
) {
  const channel = getRoomChannel(roomId);
  const payload: TopicVotingStartedPayload = {
    matchId,
    candidateTopics,
    endsAt,
    durationMs,
  };
  server.to(channel).emit(ServerEvent.TOPIC_VOTING_STARTED, payload);
}

export function emitTopicVotingSummary(
  server: Server,
  roomId: string,
  matchId: string,
  voteCounts: Record<string, number>,
  totalVotes: number,
) {
  const channel = getRoomChannel(roomId);
  const payload: TopicVotingSummaryPayload = {
    matchId,
    voteCounts,
    totalVotes,
  };
  server.to(channel).emit(ServerEvent.TOPIC_VOTING_SUMMARY, payload);
}

export function emitTopicVotingFinished(
  server: Server,
  roomId: string,
  matchId: string,
  bannedTopics: string[],
  activeTopics: string[],
  voteCounts: Record<string, number>,
) {
  const channel = getRoomChannel(roomId);
  const payload: TopicVotingFinishedPayload = {
    matchId,
    bannedTopics,
    activeTopics,
    voteCounts,
  };
  server.to(channel).emit(ServerEvent.TOPIC_VOTING_FINISHED, payload);
}

// ---------------------------------------------------------------------------
// Class & Card Emitters (Phase 2)
// ---------------------------------------------------------------------------

export function emitClassAssigned(
  server: Server,
  matchId: string,
  assignments: Array<{ playerId: string; classId: ClassId }>,
  botIds?: ReadonlySet<string>,
): void {
  for (const assignment of assignments) {
    if (botIds?.has(assignment.playerId)) continue;
    const payload: ClassAssignedSocketPayload = {
      matchId,
      playerId: assignment.playerId,
      classId: assignment.classId,
    };
    server
      .to(getPlayerChannel(assignment.playerId))
      .emit(ServerEvent.CLASS_ASSIGNED, payload);
  }
}

export interface CardOfferEmitContext {
  server: Server;
  playerId: string;
  roomId: string;
  matchId: string;
  roundNo: number;
  offeredCardIds: readonly [CardId, CardId, CardId];
  offerSeqNo: number;
  seedUsed: string;
  expiresAt?: number;
}

export function emitCardOffer(ctx: CardOfferEmitContext): void {
  const {
    server,
    playerId,
    roomId,
    matchId,
    roundNo,
    offeredCardIds,
    offerSeqNo,
    seedUsed,
    expiresAt,
  } = ctx;

  // Emit full payload (including offeredCardIds and seedUsed) to player private channel
  const playerChannel = getPlayerChannel(playerId);
  server.to(playerChannel).emit(ServerEvent.CARD_OFFER, {
    matchId,
    roundNo,
    playerId,
    offeredCardIds,
    offerSeqNo,
    seedUsed,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  });

  // Emit reduced public payload to room channel (excluding sensitive offeredCardIds and seedUsed)
  const roomChannel = getRoomChannel(roomId);
  server
    .to(roomChannel)
    .except(playerChannel)
    .emit(ServerEvent.CARD_OFFER, {
      matchId,
      roundNo,
      playerId,
      offerSeqNo,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
}

export function emitCardPicked(
  server: Server,
  _roomId: string,
  payload: {
    matchId: string;
    roundNo: number;
    playerId: string;
    selectedCardId: CardId;
    offerSeqNo: number;
    commandId?: string;
  },
): void {
  server
    .to(getPlayerChannel(payload.playerId))
    .emit(ServerEvent.CARD_PICKED, payload);
}
