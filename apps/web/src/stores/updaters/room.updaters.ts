import {
  MatchStatus,
  PlayerStatus,
  RoomStatus,
  type RoomStatusValue,
  type MatchmakingMatchedPayload,
  type MatchmakingStatusPayload,
  type RoomCountdownCancelledPayload,
  type RoomCountdownStartedPayload,
  type RoomCreatedPayload,
  type RoomJoinedPayload,
  type RoomPlayerJoinedPayload,
  type RoomPlayerLeftPayload,
  type RoomPresenceUpdatedPayload,
  type RoomStatusUpdatedPayload,
  type RoomTerminatedPayload,
} from "@arena/shared";
import {
  createInitialCardState,
  type MatchmakingState,
  type Player,
  type SocketState,
} from "../socket-store.types";
import { CLEARED_ROOM_TERMINATION_STATE } from "../socket-store.helpers";

const ROOM_STATUS_BY_VALUE: Record<RoomStatusValue, RoomStatus> = {
  [RoomStatus.WAITING]: RoomStatus.WAITING,
  [RoomStatus.COUNTDOWN]: RoomStatus.COUNTDOWN,
  [RoomStatus.STARTING]: RoomStatus.STARTING,
  [RoomStatus.IN_GAME]: RoomStatus.IN_GAME,
  [RoomStatus.FINISHED]: RoomStatus.FINISHED,
};

function toRoomStatus(status: RoomStatus | RoomStatusValue): RoomStatus {
  return ROOM_STATUS_BY_VALUE[status];
}

function mapSocketPlayers(
  players: Array<{ playerId: string; playerName: string; isOnline: boolean }>,
): Player[] {
  return players.map((player) => ({
    id: player.playerId,
    name: player.playerName,
    status: PlayerStatus.ACTIVE,
    score: 0,
    isOnline: player.isOnline,
  }));
}

function buildRoomState(
  data: RoomCreatedPayload | RoomJoinedPayload,
  countdownEndsAt: number | null,
): NonNullable<SocketState["room"]> {
  return {
    id: data.roomId,
    code: data.code,
    status: toRoomStatus(data.roomStatus),
    hostId: data.hostId,
    ...(typeof data.hostVersion === "number"
      ? { hostVersion: data.hostVersion }
      : {}),
    roomType: data.roomType,
    maxPlayers: data.maxPlayers,
    currentMatchId: data.currentMatchId,
    countdownEndsAt,
    joinMode: data.joinedAs ?? "PLAYER",
    players: mapSocketPlayers(data.players),
  };
}

function createRoomEnteredState(
  data: RoomCreatedPayload | RoomJoinedPayload,
  countdownEndsAt: number | null,
): Partial<SocketState> {
  return {
    match: null,
    cardState: createInitialCardState(),
    topicVoting: null,
    lastAnswerResult: null,
    pendingAnswer: null,
    remainingCount: null,
    lastSeenSeqNo: 0,
    isEliminated: false,
    eliminationReason: null,
    // Entering a room supersedes any previous room's termination notice.
    ...CLEARED_ROOM_TERMINATION_STATE,
    room: buildRoomState(data, countdownEndsAt),
  };
}

export function applyRoomCreatedState(
  data: RoomCreatedPayload,
): Partial<SocketState> {
  return createRoomEnteredState(data, null);
}

export function applyRoomJoinedState(
  data: RoomJoinedPayload,
): Partial<SocketState> {
  return createRoomEnteredState(data, data.countdownEndsAt);
}

export function applyCompensationRoomJoinedState(
  data: RoomJoinedPayload,
): Partial<SocketState> {
  return {
    error: null,
    ...CLEARED_ROOM_TERMINATION_STATE,
    room: buildRoomState(data, data.countdownEndsAt),
  };
}

export function applyPlayerJoinedState(
  state: SocketState,
  data: RoomPlayerJoinedPayload,
): Partial<SocketState> | SocketState {
  if (state.room?.id !== data.roomId) {
    return state;
  }

  const hasPlayer = state.room.players.some(
    (player) => player.id === data.playerId,
  );

  return {
    room: {
      ...state.room,
      players: hasPlayer
        ? state.room.players.map((player) =>
            player.id === data.playerId
              ? {
                  ...player,
                  name: data.playerName,
                  isOnline: data.isOnline,
                }
              : player,
          )
        : [
            ...state.room.players,
            {
              id: data.playerId,
              name: data.playerName,
              status: PlayerStatus.ACTIVE,
              score: 0,
              isOnline: data.isOnline,
            },
          ],
    },
  };
}

export function applyPlayerLeftState(
  state: SocketState,
  data: RoomPlayerLeftPayload,
): Partial<SocketState> | SocketState {
  if (state.room?.id !== data.roomId) {
    return state;
  }

  const remainingPlayers = state.room.players.filter(
    (player) => player.id !== data.playerId,
  );

  let shouldUpdateHost = false;
  if (data.hostId) {
    if (typeof data.hostVersion === "number") {
      shouldUpdateHost =
        state.room.hostVersion === undefined ||
        data.hostVersion > state.room.hostVersion;
    } else {
      shouldUpdateHost = remainingPlayers.some(
        (player) => player.id === data.hostId,
      );
    }
  }

  return {
    room: {
      ...state.room,
      ...(shouldUpdateHost
        ? {
            hostId: data.hostId,
            ...(typeof data.hostVersion === "number"
              ? { hostVersion: data.hostVersion }
              : {}),
          }
        : {}),
      players: remainingPlayers,
    },
  };
}

export function applyRoomStatusUpdatedState(
  state: SocketState,
  data: RoomStatusUpdatedPayload,
): Partial<SocketState> | SocketState {
  if (state.room?.id !== data.roomId) {
    return state;
  }

  return {
    room: {
      ...state.room,
      status: toRoomStatus(data.roomStatus),
      currentMatchId: data.currentMatchId,
      countdownEndsAt: null,
    },
  };
}

export function applyRoomCountdownStartedState(
  state: SocketState,
  data: RoomCountdownStartedPayload,
): Partial<SocketState> | SocketState {
  if (state.room?.id !== data.roomId) {
    return state;
  }

  return {
    room: {
      ...state.room,
      status: data.roomStatus as RoomStatus,
      countdownEndsAt: data.countdownEndsAt,
    },
  };
}

export function applyRoomCountdownCancelledState(
  state: SocketState,
  data: RoomCountdownCancelledPayload,
): Partial<SocketState> | SocketState {
  if (state.room?.id !== data.roomId) {
    return state;
  }

  return {
    room: {
      ...state.room,
      status: toRoomStatus(data.roomStatus),
      countdownEndsAt: null,
    },
  };
}

export function applyRoomPresenceUpdatedState(
  state: SocketState,
  data: RoomPresenceUpdatedPayload,
): Partial<SocketState> | SocketState {
  if (state.room?.id !== data.roomId) {
    return state;
  }

  return {
    room: {
      ...state.room,
      players: state.room.players.map((player) =>
        player.id === data.playerId
          ? { ...player, isOnline: data.isOnline }
          : player,
      ),
    },
  };
}

export function applyRoomTerminatedState(
  data: RoomTerminatedPayload,
  roomCode: string | null = null,
  matchId: string | null = data.matchId ?? null,
  currentMatchmaking?: MatchmakingState,
): Partial<SocketState> {
  const matchesTerminatedMatchmaking = Boolean(
    currentMatchmaking &&
    (currentMatchmaking.matchedRoomId === data.roomId ||
      (roomCode !== null && currentMatchmaking.matchedRoomCode === roomCode) ||
      (matchId !== null && currentMatchmaking.matchedMatchId === matchId)),
  );

  return {
    room: null,
    match: null,
    topicVoting: null,
    lastSeenSeqNo: 0,
    cardState: createInitialCardState(),
    remainingCount: null,
    lastAnswerResult: null,
    pendingAnswer: null,
    isEliminated: false,
    eliminationReason: null,
    roomTerminated: true,
    roomTerminationMessage: data.message ?? null,
    terminatedRoomId: data.roomId,
    terminatedRoomCode: roomCode,
    terminatedMatchId: matchId,
    ...(matchesTerminatedMatchmaking && currentMatchmaking
      ? {
          matchmaking: {
            ...currentMatchmaking,
            isQueued: false,
            queuedAt: null,
            elapsedSeconds: 0,
            estimatedWaitSeconds: 0,
            matchedRoomCode: null,
            matchedRoomId: null,
            matchedMatchId: null,
            queueAttemptId: null,
          },
        }
      : {}),
  };
}

export function applyMatchmakingStatusState(
  state: SocketState,
  data: MatchmakingStatusPayload,
): Partial<SocketState> {
  return {
    ...(data.isQueued ? { error: null } : {}),
    matchmaking: {
      isQueued: data.isQueued,
      queuedAt: data.queuedAt,
      elapsedSeconds: data.elapsedSeconds,
      estimatedWaitSeconds: data.estimatedWaitSeconds,
      playersInQueue: data.playersInQueue,
      matchedRoomCode: state.matchmaking.matchedRoomCode,
      matchedRoomId: state.matchmaking.matchedRoomId,
      matchedMatchId: state.matchmaking.matchedMatchId,
      queueAttemptId:
        data.queueAttemptId != null
          ? data.queueAttemptId
          : (state.matchmaking.queueAttemptId ?? null),
    },
  };
}

export function applyMatchmakingMatchedState(
  state: SocketState,
  data: MatchmakingMatchedPayload,
): Partial<SocketState> {
  const isSameMatch = Boolean(data.matchId && state.match?.id === data.matchId);
  const isSameTopicVoting = Boolean(
    data.matchId && state.topicVoting?.matchId === data.matchId,
  );

  let nextMatch = state.match;
  if (!isSameMatch) {
    nextMatch = data.matchId
      ? {
          id: data.matchId,
          status: MatchStatus.TOPIC_VOTING,
          currentRoundNo: 0,
          players: state.room?.players ?? [],
          currentQuestion: null,
          roundEndTime: null,
        }
      : null;
  }

  return {
    match: nextMatch,
    topicVoting: isSameTopicVoting ? state.topicVoting : null,
    cardState: isSameMatch ? state.cardState : createInitialCardState(),
    lastAnswerResult: isSameMatch ? state.lastAnswerResult : null,
    pendingAnswer: isSameMatch ? state.pendingAnswer : null,
    remainingCount: isSameMatch ? state.remainingCount : null,
    isEliminated: isSameMatch ? state.isEliminated : false,
    eliminationReason: isSameMatch ? state.eliminationReason : null,
    matchmaking: {
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: 0,
      playersInQueue: state.matchmaking?.playersInQueue ?? 0,
      matchedRoomCode: data.roomCode,
      matchedRoomId: data.roomId,
      matchedMatchId: data.matchId ?? null,
      queueAttemptId:
        data.queueAttemptId !== undefined
          ? data.queueAttemptId
          : (state.matchmaking.queueAttemptId ?? null),
    },
  };
}
