import {
  MatchStatus,
  PlayerStatus,
  RoomStatus,
  GAME_CONFIG,
  ReplayEventSchema,
  type AnswerResultPayload,
  type EventBatchPayload,
  type MatchFinishedPayload,
  type MatchStartedRealtimePayload,
  type MatchStartingRealtimePayload,
  type PlayerEliminatedPayload,
  type RoundEndedPayload,
  type RoundStartedPayload,
  type SnapshotPayload,
} from "@arena/shared";
import {
  createInitialCardState,
  type LastAnswerResult,
  type Player,
  type SocketState,
  type TopicVotingState,
} from "../socket-store.types";
import { CLEARED_ROOM_TERMINATION_STATE } from "../socket-store.helpers";
import {
  applyCardResolvedState,
  applyConsumeSecondChance,
} from "./card.updaters";

export function shouldApplyMatchStarting(
  state: SocketState,
  data: MatchStartingRealtimePayload,
): boolean {
  if (state.room && data.roomId && state.room.id !== data.roomId) {
    return false;
  }
  if (
    state.room?.status === RoomStatus.IN_GAME &&
    state.room.currentMatchId !== data.matchId
  ) {
    return false;
  }
  if (
    !data.roomId &&
    state.room?.currentMatchId &&
    state.room.currentMatchId !== data.matchId
  ) {
    return false;
  }
  if (
    !data.roomId &&
    state.match?.id &&
    state.match.id !== data.matchId &&
    state.match.status !== MatchStatus.FINISHED
  ) {
    return false;
  }
  return true;
}

export function applyMatchStartingState(
  state: SocketState,
  data: MatchStartingRealtimePayload,
): Partial<SocketState> {
  if (!shouldApplyMatchStarting(state, data)) {
    return {};
  }

  return {
    remainingCount: null,
    cardState: createInitialCardState(),
    lastAnswerResult: null,
    pendingAnswer: null,
    room: state.room
      ? {
          ...state.room,
          status: RoomStatus.STARTING,
          currentMatchId: data.matchId,
          countdownEndsAt: null,
        }
      : null,
  };
}

export function applyMatchStartedState(
  state: SocketState,
  data: MatchStartedRealtimePayload,
): Partial<SocketState> {
  if (state.room && state.room.id !== data.roomId) {
    return {};
  }

  const isNewMatch =
    state.match?.id !== data.matchId &&
    state.room?.currentMatchId !== data.matchId;

  return {
    ...(isNewMatch
      ? {
          remainingCount: null,
          cardState: createInitialCardState(),
          lastAnswerResult: null,
          pendingAnswer: null,
        }
      : {}),
    isEliminated: false,
    eliminationReason: null,
    room: state.room
      ? {
          ...state.room,
          status: RoomStatus.IN_GAME,
          currentMatchId: data.matchId,
          countdownEndsAt: null,
        }
      : null,
    match: {
      id: data.matchId,
      status: data.status,
      currentRoundNo: 0,
      players: state.room?.players ?? [],
      currentQuestion: null,
      roundEndTime: null,
    },
    // Plan D — reset the delta cursor on match boundary
    lastSeenSeqNo: 0,
  };
}

export function applyRoundStartedState(
  state: SocketState,
  data: RoundStartedPayload,
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (activeMatchId === null || activeMatchId !== data.matchId) return {};

  const currentMatch = state.match?.id === data.matchId ? state.match : null;
  const basePlayers = currentMatch?.players ?? state.room?.players ?? [];

  // Activate pending card effects targeted for this round
  const pendingEffects = state.cardState?.pendingNextRoundEffects ?? [];
  const activatingEffects = pendingEffects.filter(
    (e) => (e.targetRoundNo ?? e.roundNo + 1) <= data.roundNo,
  );
  const remainingPending = pendingEffects.filter(
    (e) => (e.targetRoundNo ?? e.roundNo + 1) > data.roundNo,
  );

  return {
    match: currentMatch
      ? {
          ...currentMatch,
          id: data.matchId,
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: data.roundNo,
          currentQuestion: data.question,
          roundEndTime: data.endsAt,
        }
      : {
          id: data.matchId,
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: data.roundNo,
          players: basePlayers,
          currentQuestion: data.question,
          roundEndTime: data.endsAt,
        },
    ...(state.cardState
      ? {
          cardState: {
            ...state.cardState,
            activeRoundEffects: activatingEffects,
            pendingNextRoundEffects: remainingPending,
          },
        }
      : {}),
    topicVoting: null,
    lastAnswerResult: null,
    pendingAnswer: null,
  };
}

function updateRoundEndedPlayers(
  basePlayers: Player[],
  eliminatedSet: Set<string>,
): Player[] {
  return basePlayers.map((player) => {
    if (eliminatedSet.has(player.id)) {
      return { ...player, status: PlayerStatus.ELIMINATED };
    }
    return player;
  });
}

function resolveRoundEndedIsEliminated(
  userId: string | null,
  fallback: boolean,
  eliminatedSet: Set<string>,
  updatedPlayers: Player[],
): boolean {
  if (!userId) return fallback;
  if (eliminatedSet.has(userId)) return true;

  const localPlayer = updatedPlayers.find((p) => p.id === userId);
  return localPlayer
    ? localPlayer.status === PlayerStatus.ELIMINATED
    : fallback;
}

function buildRoundEndedAnswerResult(
  matchId: string,
  roundNo: number,
  correctAnswer: string,
  prior: LastAnswerResult | null,
): LastAnswerResult {
  return {
    matchId,
    roundNo,
    ...(prior?.submissionId !== undefined && {
      submissionId: prior.submissionId,
    }),
    ...(prior?.submittedAnswer !== undefined && {
      submittedAnswer: prior.submittedAnswer,
    }),
    ...(prior?.isCorrect !== undefined && {
      isCorrect: prior.isCorrect,
    }),
    ...(prior?.responseTimeMs !== undefined && {
      responseTimeMs: prior.responseTimeMs,
    }),
    correctAnswer,
  };
}

export function applyRoundEndedState(
  state: SocketState,
  data: RoundEndedPayload,
  priorForThisRound: LastAnswerResult | null = null,
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (activeMatchId === null || activeMatchId !== data.matchId) return {};

  const currentMatch = state.match?.id === data.matchId ? state.match : null;
  const basePlayers = currentMatch?.players ?? state.room?.players ?? [];
  const eliminatedSet = new Set(data.eliminatedPlayerIds);

  const updatedPlayers = updateRoundEndedPlayers(basePlayers, eliminatedSet);

  const isEliminated = resolveRoundEndedIsEliminated(
    state.userId,
    state.isEliminated,
    eliminatedSet,
    updatedPlayers,
  );

  const batchedReason =
    state.userId && eliminatedSet.has(state.userId)
      ? data.eliminatedReasons?.[state.userId]
      : undefined;
  const eliminationReason = isEliminated
    ? (batchedReason ?? state.eliminationReason)
    : null;

  return {
    match: currentMatch
      ? {
          ...currentMatch,
          id: data.matchId,
          players: updatedPlayers,
          status: MatchStatus.ROUND_RESULT,
          roundEndTime: null,
        }
      : {
          id: data.matchId,
          status: MatchStatus.ROUND_RESULT,
          currentRoundNo: data.roundNo,
          players: updatedPlayers,
          currentQuestion: null,
          roundEndTime: null,
        },
    lastAnswerResult: buildRoundEndedAnswerResult(
      data.matchId,
      data.roundNo,
      data.correctAnswer,
      priorForThisRound,
    ),
    remainingCount: data.survivingCount,
    isEliminated,
    eliminationReason,
    pendingAnswer:
      state.pendingAnswer?.matchId === data.matchId &&
      state.pendingAnswer.roundNo === data.roundNo
        ? null
        : state.pendingAnswer,
  };
}

export function applyPlayerEliminatedState(
  state: SocketState,
  data: PlayerEliminatedPayload,
): Partial<SocketState> | SocketState {
  if (!state.match) return state;

  const target = state.match.players.find(
    (player) => player.id === data.playerId,
  );
  if (!target || target.status === PlayerStatus.ELIMINATED) {
    return state;
  }

  return {
    match: {
      ...state.match,
      players: state.match.players.map((player) =>
        player.id === data.playerId
          ? { ...player, status: PlayerStatus.ELIMINATED }
          : player,
      ),
    },
  };
}

export function applyMatchFinishedState(
  state: SocketState,
  data: MatchFinishedPayload,
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (activeMatchId === null || activeMatchId !== data.matchId) return {};

  const currentMatch = state.match?.id === data.matchId ? state.match : null;

  return {
    cardState: createInitialCardState(),
    room: state.room
      ? {
          ...state.room,
          status: RoomStatus.FINISHED,
          countdownEndsAt: null,
        }
      : null,
    match: currentMatch
      ? {
          ...currentMatch,
          id: data.matchId,
          status: MatchStatus.FINISHED,
          roundEndTime: null,
        }
      : {
          id: data.matchId,
          status: MatchStatus.FINISHED,
          currentRoundNo: 0,
          players: state.room?.players ?? [],
          currentQuestion: null,
          roundEndTime: null,
        },
  };
}

function calculateTotalVotes(
  voteCounts: Record<string, number> | undefined,
): number {
  if (!voteCounts) return 0;
  return Object.values(voteCounts).reduce((sum, n) => sum + n, 0);
}

export interface ApplySnapshotOptions {
  preserveMyVotedTopic?: boolean;
  allowRoomMismatch?: boolean;
}

function resolveSnapshotMyVotedTopic(
  snapshotVote: string | null | undefined,
  priorVoting: TopicVotingState | null,
  preserveMyVotedTopic: boolean,
): string | null {
  if (preserveMyVotedTopic && priorVoting) {
    return priorVoting.myVotedTopic;
  }
  return snapshotVote !== undefined
    ? snapshotVote
    : (priorVoting?.myVotedTopic ?? null);
}

function buildSnapshotTopicVoting(
  data: SnapshotPayload,
  matchStatus: MatchStatus,
  totalVotes: number,
  priorVoting: TopicVotingState | null,
  preserveMyVotedTopic = false,
): TopicVotingState {
  return {
    matchId: data.matchId,
    candidateTopics: data.candidateTopics ?? [],
    endsAt: data.phaseEndsAt ?? data.roundEndTime ?? 0,
    durationMs: GAME_CONFIG.TOPIC_VOTING_DURATION_MS,
    myVotedTopic: resolveSnapshotMyVotedTopic(
      data.myVotedTopic,
      priorVoting,
      preserveMyVotedTopic,
    ),
    voteCounts: data.voteCounts ?? {},
    totalVotes,
    bannedTopics: data.bannedTopics ?? priorVoting?.bannedTopics ?? [],
    activeTopics: data.activeTopics ?? priorVoting?.activeTopics ?? [],
    isFinished: matchStatus !== MatchStatus.TOPIC_VOTING,
  };
}

export function resolveSnapshotTopicVoting(
  state: SocketState,
  data: SnapshotPayload,
  options?: ApplySnapshotOptions,
): TopicVotingState | null {
  const matchStatus = normalizeMatchStatus(data.status);
  if (!matchStatus) {
    return state.topicVoting;
  }

  if (
    matchStatus !== MatchStatus.TOPIC_VOTING &&
    matchStatus !== MatchStatus.COUNTDOWN
  ) {
    return null;
  }

  const isFinished = matchStatus !== MatchStatus.TOPIC_VOTING;
  const totalVotes = calculateTotalVotes(data.voteCounts);
  const preserveMyVotedTopic = options?.preserveMyVotedTopic ?? false;

  const priorVoting =
    state.topicVoting?.matchId === data.matchId ? state.topicVoting : null;

  if (data.candidateTopics && data.candidateTopics.length > 0) {
    return buildSnapshotTopicVoting(
      data,
      matchStatus,
      totalVotes,
      priorVoting,
      preserveMyVotedTopic,
    );
  }

  if (priorVoting) {
    return {
      ...priorVoting,
      myVotedTopic: resolveSnapshotMyVotedTopic(
        data.myVotedTopic,
        priorVoting,
        preserveMyVotedTopic,
      ),
      bannedTopics: data.bannedTopics ?? priorVoting.bannedTopics ?? [],
      activeTopics: data.activeTopics ?? priorVoting.activeTopics ?? [],
      isFinished: isFinished || priorVoting.isFinished,
    };
  }

  const hasTopicResults =
    (data.bannedTopics?.length ?? 0) > 0 ||
    (data.activeTopics?.length ?? 0) > 0;
  if (hasTopicResults) {
    return buildSnapshotTopicVoting(
      data,
      matchStatus,
      totalVotes,
      null,
      preserveMyVotedTopic,
    );
  }

  return null;
}

export function normalizePlayerStatus(status: unknown): PlayerStatus | null {
  if (
    typeof status === "string" &&
    Object.values(PlayerStatus).includes(status as PlayerStatus)
  ) {
    return status as PlayerStatus;
  }
  return null;
}

export function normalizeMatchStatus(status: unknown): MatchStatus | null {
  if (
    typeof status === "string" &&
    Object.values(MatchStatus).includes(status as MatchStatus)
  ) {
    return status as MatchStatus;
  }
  return null;
}

function normalizeSnapshotPlayers(
  state: SocketState,
  data: SnapshotPayload,
): Player[] {
  const previousPlayersById =
    state.match?.id === data.matchId
      ? new Map(state.match.players.map((p) => [p.id, p]))
      : null;

  const players: Player[] = [];
  for (const player of data.players) {
    const playerStatus = normalizePlayerStatus(player.status);
    if (!playerStatus) {
      const previousPlayer = previousPlayersById?.get(player.id);
      if (previousPlayer) {
        players.push(previousPlayer);
      }
      if (process.env.NODE_ENV !== "production") {
        console.warn(
          `⚠️ Snapshot hydration: invalid player status "${String(player.status)}" for player "${player.id}". Skipping player.`,
        );
      }
      continue;
    }
    players.push({
      id: player.id,
      name: player.name,
      status: playerStatus,
      score: player.score,
      isOnline: player.isOnline ?? true,
    });
  }
  return players;
}

function resolveSelfEliminated(
  state: SocketState,
  matchId: string,
  players: Player[],
): boolean {
  if (!state.userId) {
    return false;
  }
  const selfPlayer = players.find((p) => p.id === state.userId);
  if (selfPlayer) {
    return selfPlayer.status === PlayerStatus.ELIMINATED;
  }
  return state.match?.id === matchId ? state.isEliminated : false;
}

export function applySnapshotState(
  state: SocketState,
  data: SnapshotPayload,
  options?: ApplySnapshotOptions,
): Partial<SocketState> {
  if (
    state.roomTerminated &&
    (state.terminatedMatchId === data.matchId ||
      (data.roomId !== undefined && state.terminatedRoomId === data.roomId))
  ) {
    return {};
  }
  const hasRoomMismatch = Boolean(
    state.room && data.roomId && state.room.id !== data.roomId,
  );
  if (hasRoomMismatch && !options?.allowRoomMismatch) {
    return {};
  }

  const matchStatus = normalizeMatchStatus(data.status);
  if (!matchStatus) {
    if (process.env.NODE_ENV !== "production") {
      console.warn(
        `⚠️ Snapshot hydration failed: invalid match status "${String(data.status)}". Dropping snapshot.`,
      );
    }
    return {};
  }

  if (!Array.isArray(data.players)) {
    if (process.env.NODE_ENV !== "production") {
      console.warn(
        "⚠️ Snapshot hydration failed: players is not an array. Dropping snapshot.",
      );
    }
    return {};
  }

  const players = normalizeSnapshotPlayers(state, data);
  const selfEliminated = resolveSelfEliminated(state, data.matchId, players);
  const resolvedRoomId =
    data.roomId ??
    (state.match?.id === data.matchId ? state.match.roomId : undefined);

  return {
    room:
      state.room && !hasRoomMismatch
        ? {
            ...state.room,
            status:
              matchStatus === MatchStatus.FINISHED
                ? RoomStatus.FINISHED
                : RoomStatus.IN_GAME,
            currentMatchId: data.matchId,
            countdownEndsAt: null,
          }
        : null,
    match: {
      id: data.matchId,
      ...(resolvedRoomId !== undefined ? { roomId: resolvedRoomId } : {}),
      status: matchStatus,
      currentRoundNo: data.currentRoundNo,
      players,
      currentQuestion: data.currentQuestion,
      roundEndTime:
        matchStatus === MatchStatus.ROUND_RESULT ||
        matchStatus === MatchStatus.FINISHED
          ? null
          : data.roundEndTime,
    },
    isEliminated: selfEliminated,
    eliminationReason: null,
    remainingCount: null,
    lastAnswerResult: null,
    pendingAnswer: null,
    ...CLEARED_ROOM_TERMINATION_STATE,
    lastSeenSeqNo: data.lastEventSeqNo,
    topicVoting: resolveSnapshotTopicVoting(state, data, options),
  };
}

type ReplayAccumulator = {
  match: NonNullable<SocketState["match"]>;
  room: SocketState["room"];
  remainingCount: SocketState["remainingCount"];
  lastAnswerResult: SocketState["lastAnswerResult"];
  pendingAnswer: SocketState["pendingAnswer"];
  topicVoting: SocketState["topicVoting"];
  cardState: SocketState["cardState"];
  isEliminated: boolean;
  eliminationReason: SocketState["eliminationReason"];
};

type ReplayEvent = Extract<
  ReturnType<typeof ReplayEventSchema.safeParse>,
  { success: true }
>["data"];

function mergeAccumulator(
  acc: ReplayAccumulator,
  res: Partial<SocketState>,
): ReplayAccumulator {
  return {
    match: (res.match ?? acc.match) as NonNullable<SocketState["match"]>,
    room: res.room ?? acc.room,
    remainingCount:
      res.remainingCount !== undefined
        ? res.remainingCount
        : acc.remainingCount,
    lastAnswerResult:
      res.lastAnswerResult !== undefined
        ? res.lastAnswerResult
        : acc.lastAnswerResult,
    pendingAnswer:
      res.pendingAnswer !== undefined ? res.pendingAnswer : acc.pendingAnswer,
    topicVoting:
      res.topicVoting !== undefined ? res.topicVoting : acc.topicVoting,
    cardState: res.cardState ?? acc.cardState,
    isEliminated:
      res.isEliminated !== undefined ? res.isEliminated : acc.isEliminated,
    eliminationReason:
      res.eliminationReason !== undefined
        ? res.eliminationReason
        : acc.eliminationReason,
  };
}

function foldReplayEvent(
  acc: ReplayAccumulator,
  event: ReplayEvent,
  matchId: string,
  userId: SocketState["userId"],
  eventSeqNo: number,
): ReplayAccumulator {
  const synthState = {
    userId,
    room: acc.room,
    match: acc.match,
    remainingCount: acc.remainingCount,
    lastAnswerResult: acc.lastAnswerResult,
    pendingAnswer: acc.pendingAnswer,
    topicVoting: acc.topicVoting,
    cardState: acc.cardState,
    isEliminated: acc.isEliminated,
    eliminationReason: acc.eliminationReason,
  } as SocketState;

  switch (event.type) {
    case "STATE_TRANSITION":
      return {
        ...acc,
        match: {
          ...acc.match,
          status: event.payload.to,
          ...(event.payload.to === MatchStatus.ROUND_RESULT ||
          event.payload.to === MatchStatus.FINISHED
            ? { roundEndTime: null }
            : {}),
        },
      };
    case "ROUND_STARTED": {
      const res = applyRoundStartedState(synthState, {
        matchId,
        roundNo: event.payload.roundNo,
        question: event.payload.question,
        startedAt: Date.now(),
        endsAt: event.payload.endsAt,
      });
      return mergeAccumulator(acc, res);
    }
    case "ROUND_EVALUATED": {
      const res = applyRoundEndedState(
        synthState,
        {
          matchId,
          roundNo: event.payload.roundNo,
          correctAnswer: event.payload.correctAnswer,
          eliminatedPlayerIds: event.payload.eliminatedIds,
          survivingCount: event.payload.survivingCount,
          ...(event.payload.eliminatedReasons
            ? { eliminatedReasons: event.payload.eliminatedReasons }
            : {}),
        },
        acc.lastAnswerResult,
      );
      return mergeAccumulator(acc, res);
    }
    case "MATCH_FINISHED": {
      const res = applyMatchFinishedState(synthState, {
        matchId,
        winnerId: event.payload.winnerId ?? "",
        totalRounds: event.payload.totalRounds ?? 0,
        finishedAt: Date.now(),
      });
      return mergeAccumulator(acc, res);
    }
    case "CARD_RESOLVED": {
      const payload =
        event.payload.seqNo !== undefined
          ? event.payload
          : { ...event.payload, seqNo: eventSeqNo };
      const res = applyCardResolvedState(synthState, payload, {
        isReplay: true,
      });
      return mergeAccumulator(acc, res);
    }
    case "SECOND_CHANCE_CONSUMED": {
      const res = applyConsumeSecondChance(
        synthState,
        event.payload.playerId,
        event.payload.roundNo,
      );
      return mergeAccumulator(acc, res);
    }
    default:
      return acc;
  }
}

function computeIsEliminated(
  userId: string | null,
  match: NonNullable<SocketState["match"]>,
  fallback: boolean,
): boolean {
  if (!userId) return fallback;
  const player = match.players.find((p) => p.id === userId);
  if (!player) return fallback;
  return player.status === PlayerStatus.ELIMINATED;
}

const HANDLED_REPLAY_EVENT_TYPES = new Set([
  "STATE_TRANSITION",
  "ROUND_STARTED",
  "ROUND_EVALUATED",
  "MATCH_FINISHED",
  "CARD_RESOLVED",
  "SECOND_CHANCE_CONSUMED",
]);

export function applyEventBatchState(
  state: SocketState,
  data: EventBatchPayload,
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (!activeMatchId || activeMatchId !== data.matchId) return {};
  if (state.match?.id !== data.matchId) return {};

  let current: ReplayAccumulator = {
    match: state.match,
    room: state.room,
    remainingCount: state.remainingCount,
    lastAnswerResult: state.lastAnswerResult,
    pendingAnswer: state.pendingAnswer,
    topicVoting: state.topicVoting,
    cardState: state.cardState,
    isEliminated: state.isEliminated,
    eliminationReason: state.eliminationReason,
  };
  let cursor = state.lastSeenSeqNo;

  for (const rawEvent of data.events) {
    if (rawEvent.seqNo <= cursor) continue;
    if (!HANDLED_REPLAY_EVENT_TYPES.has(rawEvent.type)) {
      cursor = rawEvent.seqNo;
      continue;
    }

    const parsed = ReplayEventSchema.safeParse({
      type: rawEvent.type,
      payload: rawEvent.payload,
    });
    if (!parsed.success) {
      if (process.env.NODE_ENV !== "production") {
        console.warn(
          `⚠️ Replay event parse failed at seqNo ${rawEvent.seqNo}, skipping event.`,
          parsed.error,
        );
      }
      cursor = rawEvent.seqNo;
      continue;
    }
    cursor = rawEvent.seqNo;
    current = foldReplayEvent(
      current,
      parsed.data,
      data.matchId,
      state.userId,
      rawEvent.seqNo,
    );
  }

  const selfEliminated = computeIsEliminated(
    state.userId,
    current.match,
    current.isEliminated,
  );

  return {
    ...current,
    isEliminated: selfEliminated,
    eliminationReason: selfEliminated ? current.eliminationReason : null,
    lastSeenSeqNo: cursor,
  };
}

export function applyAnswerResultState(
  state: SocketState,
  data: AnswerResultPayload,
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (activeMatchId === null || activeMatchId !== data.matchId) return {};
  const isPendingAnswer =
    state.pendingAnswer?.matchId === data.matchId &&
    state.pendingAnswer.roundNo === data.roundNo &&
    state.pendingAnswer.submissionId === data.submissionId;
  let submittedAnswer: string | undefined;
  if (isPendingAnswer) {
    submittedAnswer = state.pendingAnswer?.answer;
  } else if (
    state.lastAnswerResult?.matchId === data.matchId &&
    state.lastAnswerResult.roundNo === data.roundNo
  ) {
    submittedAnswer = state.lastAnswerResult.submittedAnswer;
  }

  const isRetry = Boolean(
    state.lastAnswerResult?.matchId === data.matchId &&
    state.lastAnswerResult.roundNo === data.roundNo &&
    state.lastAnswerResult.submissionId &&
    data.submissionId &&
    state.lastAnswerResult.submissionId !== data.submissionId,
  );

  const consumed = isRetry
    ? applyConsumeSecondChance(state, state.userId ?? undefined, data.roundNo)
    : {};

  return {
    ...consumed,
    lastAnswerResult: {
      ...data,
      submittedAnswer,
    },
    pendingAnswer: isPendingAnswer ? null : state.pendingAnswer,
  };
}
