import type { StateCreator } from "zustand";
import { io, type Socket } from "socket.io-client";
import {
  ClientEvent,
  ServerEvent,
  ErrorCode,
  type AnswerResultPayload,
  type CardId,
  type ErrorPayload,
  type EventBatchPayload,
  type MatchFinishedPayload,
  type MatchmakingMatchedPayload,
  type MatchmakingStatusPayload,
  type PlayerEliminatedPayload,
  type RoomCountdownCancelledPayload,
  type RoomCountdownStartedPayload,
  type RoomCreatedPayload,
  type RoomJoinedPayload,
  type RoomPlayerJoinedPayload,
  type RoomPlayerLeftPayload,
  type RoomPresenceUpdatedPayload,
  type RoomStatusUpdatedPayload,
  type RoomTerminatedPayload,
  type RoundEndedPayload,
  type RoundStartedPayload,
  type SnapshotPayload,
  type TopicVotingFinishedPayload,
  type TopicVotingStartedPayload,
  type TopicVotingSummaryPayload,
} from "@arena/shared";
import { API_URL } from "@/lib/api";
import {
  createInitialCardState,
  type SocketState,
} from "../socket-store.types";
import {
  CLEARED_ROOM_TERMINATION_STATE,
  JOIN_ROOM_TIMEOUT_MS,
  debugLog,
  emitIfConnected,
  nextJoinRequestId,
  waitForAuthAck,
} from "../socket-store.helpers";
import { AuthSupersededError } from "./auth.slice";
import {
  applyAnswerResultState,
  applyAuthenticatedState,
  applyCardCommandErrorState,
  applyCardOfferState,
  applyCardPickedState,
  applyCardResolvedState,
  applyClassAssignedState,
  applyEventBatchState,
  applyMatchFinishedState,
  applyMatchmakingMatchedState,
  applyMatchmakingStatusState,
  applyMatchStartedState,
  applyMatchStartingState,
  applyPlayerEliminatedState,
  applyPlayerJoinedState,
  applyPlayerLeftState,
  applyRoomCountdownCancelledState,
  applyRoomCountdownStartedState,
  applyRoomCreatedState,
  applyRoomJoinedState,
  applyRoomPresenceUpdatedState,
  applyRoomStatusUpdatedState,
  applyRoomTerminatedState,
  applyRoundEndedState,
  applyRoundStartedState,
  applySnapshotState,
  applySubmitAnswerErrorState,
  applyTopicVoteErrorState,
  applyTopicVotingFinishedState,
  applyTopicVotingStartedState,
  applyTopicVotingSummaryState,
  applyUnauthorizedErrorState,
  removePendingTopicVoteCommand,
  shouldApplyMatchStarting,
} from "../socket-store.updaters";
import {
  beginJoinRoomRequest,
  bumpMatchmakingQueueEpoch,
  clearCardCommandState,
  clearJoinRoomTrackingState,
  clearPendingJoinMatchmakingEpoch,
  clearTopicVoteState,
  consumeCompensationJoinRequest,
  consumePendingJoinMatchmakingEpoch,
  consumeSupersededJoinRequest,
  consumedSecondChanceBySubmissionId,
  finishJoinRoomRequest,
  getMatchmakingQueueEpoch,
  hasActiveJoinRequestForRoom,
  hasPendingRoomTransition,
  hasPendingTopicVoteCommands,
  pendingCardCommands,
  resolvePendingCardCommand,
  setConfirmedTopicVoteBaseline,
  trackCompensationJoinRequest,
} from "../socket-store.state-maps";

export interface ConnectionSlice {
  socket: Socket | null;
  isConnected: boolean;
  heartbeatInterval: ReturnType<typeof setInterval> | null;
  error: string | null;

  connect: () => Promise<void>;
  disconnect: () => void;
}

type SliceGet = () => SocketState;
type SliceSet = (
  partial:
    | SocketState
    | Partial<SocketState>
    | ((state: SocketState) => SocketState | Partial<SocketState>),
) => void;

function reauthenticateOnReconnect(newSocket: Socket, get: SliceGet): void {
  const stateToken = get().accessToken;
  if (stateToken) {
    newSocket.emit(ClientEvent.AUTHENTICATE, { token: stateToken });
    return;
  }

  void get()
    .refreshAccessToken()
    .then((refreshedToken) => {
      if (get().socket !== newSocket || !refreshedToken) return;
      newSocket.emit(ClientEvent.AUTHENTICATE, { token: refreshedToken });
    })
    .catch(() => undefined);
}

function handleFailedEventError(
  data: ErrorPayload,
  get: SliceGet,
  set: SliceSet,
): void {
  if (data.failedEvent === ClientEvent.JOIN_ROOM && data.requestId) {
    const compRoomCode = consumeCompensationJoinRequest(data.requestId);
    if (compRoomCode) {
      finishJoinRoomRequest(data.requestId);
      const currentRoom = get().room;
      if (
        currentRoom?.code === compRoomCode &&
        !hasPendingRoomTransition(currentRoom.id)
      ) {
        set({ room: null, error: data.message });
      }
    }
    return;
  }

  if (data.failedEvent === ClientEvent.SUBMIT_ANSWER) {
    const saved = data.submissionId
      ? consumedSecondChanceBySubmissionId.get(data.submissionId)
      : undefined;
    if (data.submissionId) {
      consumedSecondChanceBySubmissionId.delete(data.submissionId);
    }
    set((state) => applySubmitAnswerErrorState(state, data, saved));
    return;
  }

  if (
    data.failedEvent === ClientEvent.CARD_PICK ||
    data.failedEvent === ClientEvent.CARD_PLAY
  ) {
    const pending = data.commandId
      ? pendingCardCommands.get(data.commandId)
      : undefined;
    if (data.commandId) {
      pendingCardCommands.delete(data.commandId);
    }
    set((state) => applyCardCommandErrorState(state, data, pending));
    return;
  }

  if (data.failedEvent === ClientEvent.VOTE_BAN_TOPIC) {
    const { matchId, recomputedTopic } = data.commandId
      ? removePendingTopicVoteCommand(data.commandId)
      : { matchId: null, recomputedTopic: null };
    set((state) => applyTopicVoteErrorState(state, matchId, recomputedTopic));
  }
}

function applySocketDisconnectedState(
  state: SocketState,
): Partial<SocketState> {
  return {
    isConnected: false,
    isAuthenticated: false,
    pendingAnswer: null,
    heartbeatInterval: null,
    matchmaking: {
      ...state.matchmaking,
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: 0,
      playersInQueue: 0,
      queueAttemptId: null,
    },
  };
}

function handleSocketError(
  data: ErrorPayload,
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
): void {
  if (get().socket !== newSocket) return;

  handleFailedEventError(data, get, set);

  if (
    data.code === ErrorCode.INVALID_TOKEN ||
    data.code === ErrorCode.UNAUTHORIZED
  ) {
    if (get().socket === newSocket) {
      const { heartbeatInterval: hb } = get();
      if (hb) clearInterval(hb);
      clearTopicVoteState();
      clearCardCommandState();
      set((state) => applyUnauthorizedErrorState(data.message, state));
    }
    newSocket.disconnect();
  }

  console.error("❌ Error:", data.message);
}

type ConnectTokenResult =
  | { status: "token"; token: string }
  | { status: "stale" }
  | { status: "missing" };

async function resolveConnectToken(get: SliceGet): Promise<ConnectTokenResult> {
  const stateToken = get().accessToken;
  if (stateToken) return { status: "token", token: stateToken };

  const refreshPromise = get().refreshAccessToken();
  const startedGeneration = get().getAuthGeneration();
  let refreshedToken: string | null;
  try {
    refreshedToken = await refreshPromise;
  } catch {
    refreshedToken = null;
  }
  if (refreshedToken) {
    return { status: "token", token: refreshedToken };
  }
  if (get().getAuthGeneration() !== startedGeneration) {
    return { status: "stale" };
  }
  return { status: "missing" };
}

function clearSocketAuthFailure(
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
  error: string,
): void {
  if (get().socket === newSocket) {
    set({
      socket: null,
      isConnected: false,
      isAuthenticated: false,
      error,
    });
  }
  newSocket.disconnect();
}

function startHeartbeatInterval(
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
): void {
  const currentState = get();
  if (currentState.socket !== newSocket) {
    newSocket.disconnect();
    return;
  }
  if (currentState.heartbeatInterval) {
    clearInterval(currentState.heartbeatInterval);
  }
  const interval = setInterval(() => {
    const state = get();
    if (state.socket?.connected && state.room?.id) {
      state.socket.emit(ClientEvent.HEARTBEAT, {
        roomId: state.room.id,
        sentAt: Date.now(),
      });
    }
  }, 25000);

  if (get().socket !== newSocket) {
    clearInterval(interval);
    newSocket.disconnect();
    return;
  }

  set({ heartbeatInterval: interval });
}

export const createConnectionSlice: StateCreator<
  SocketState,
  [],
  [],
  ConnectionSlice
> = (set, get) => {
  let inFlightConnectPromise: Promise<void> | null = null;
  let connectGeneration = 0;

  return {
    socket: null,
    isConnected: false,
    heartbeatInterval: null,
    error: null,

    connect: () => {
      const state = get();
      if (state.socket?.connected && state.isAuthenticated) {
        return Promise.resolve();
      }
      if (inFlightConnectPromise) {
        return inFlightConnectPromise;
      }

      const generation = ++connectGeneration;

      inFlightConnectPromise = (async () => {
        try {
          if (state.heartbeatInterval) {
            clearInterval(state.heartbeatInterval);
          }
          if (state.socket) {
            // Mirror the disconnect listener cleanup before removeAllListeners()
            // suppresses it when replacing an unauthenticated live socket.
            clearPendingJoinMatchmakingEpoch();
            clearJoinRoomTrackingState();
            clearTopicVoteState();
            clearCardCommandState();
            set(applySocketDisconnectedState);
            state.socket.removeAllListeners();
            state.socket.disconnect();
          }

          const newSocket = io(`${API_URL}/game`, {
            transports: ["websocket", "polling"],
            autoConnect: true,
          });

          set({ socket: newSocket });

          let pendingSnapshotRequest: {
            matchId: string;
            lastSeenSeqNo: number;
          } | null = null;
          let ignoringStaleAuthRestore = false;
          let authenticatedUserId: string | null = null;
          const pendingTerminatedRooms = new Map<
            string,
            RoomTerminatedPayload
          >();
          const terminatedRoomIds = new Set<string>();
          const terminatedMatchIds = new Set<string>();
          const terminatedRoomQueueEpoch = new Map<string, number>();
          const terminatedMatchQueueEpoch = new Map<string, number>();
          const MAX_PENDING_TERMINATED_ROOMS = 16;
          const recordBoundedMapEntry = (
            target: Map<string, number>,
            id: string,
            epoch: number,
          ): void => {
            if (target.has(id)) {
              target.delete(id);
            } else if (target.size >= MAX_PENDING_TERMINATED_ROOMS) {
              const oldestKey = target.keys().next().value;
              if (oldestKey !== undefined) {
                target.delete(oldestKey);
              }
            }
            target.set(id, epoch);
          };
          const recordBoundedId = (target: Set<string>, id: string): void => {
            if (target.has(id)) {
              target.delete(id);
            } else if (target.size >= MAX_PENDING_TERMINATED_ROOMS) {
              const oldestId = target.values().next().value;
              if (oldestId !== undefined) {
                target.delete(oldestId);
              }
            }
            target.add(id);
          };
          const recordTerminatedRoomId = (
            roomId: string,
            queueEpoch = getMatchmakingQueueEpoch(),
          ): void => {
            recordBoundedId(terminatedRoomIds, roomId);
            if (!terminatedRoomQueueEpoch.has(roomId)) {
              recordBoundedMapEntry(
                terminatedRoomQueueEpoch,
                roomId,
                queueEpoch,
              );
            }
          };
          const recordTerminatedMatchId = (
            matchId: string | null | undefined,
            queueEpoch = getMatchmakingQueueEpoch(),
          ): void => {
            if (!matchId) return;
            recordBoundedId(terminatedMatchIds, matchId);
            if (!terminatedMatchQueueEpoch.has(matchId)) {
              recordBoundedMapEntry(
                terminatedMatchQueueEpoch,
                matchId,
                queueEpoch,
              );
            }
          };
          const isTerminatedRoom = (
            roomId: string | null | undefined,
          ): boolean =>
            Boolean(
              roomId &&
              (terminatedRoomIds.has(roomId) ||
                pendingTerminatedRooms.has(roomId) ||
                (get().roomTerminated && get().terminatedRoomId === roomId)),
            );
          const isTerminatedMatch = (
            matchId: string | null | undefined,
          ): boolean =>
            Boolean(
              matchId &&
              (terminatedMatchIds.has(matchId) ||
                (get().roomTerminated && get().terminatedMatchId === matchId)),
            );
          const isStaleUserRestore = (): boolean => {
            if (ignoringStaleAuthRestore) return true;
            const currentUserId = get().userId;
            return (
              authenticatedUserId !== null &&
              currentUserId !== null &&
              authenticatedUserId !== currentUserId
            );
          };

          let isInitialConnect = true;
          newSocket.on("connect", () => {
            if (get().socket !== newSocket) return;
            set({ isConnected: true, error: null });
            debugLog("🔌 Connected to game server");

            if (isInitialConnect) {
              isInitialConnect = false;
              return;
            }

            reauthenticateOnReconnect(newSocket, get);
          });

          newSocket.on("disconnect", () => {
            if (get().socket !== newSocket) return;
            const { heartbeatInterval: hb } = get();
            if (hb) {
              clearInterval(hb);
            }
            // Do not assume pending topic votes were rejected on disconnect;
            // server-confirmed myVotedTopic arrives in SNAPSHOT on reconnect.
            ignoringStaleAuthRestore = false;
            authenticatedUserId = null;
            pendingTerminatedRooms.clear();
            terminatedRoomIds.clear();
            terminatedMatchIds.clear();
            terminatedRoomQueueEpoch.clear();
            terminatedMatchQueueEpoch.clear();
            clearPendingJoinMatchmakingEpoch();
            clearJoinRoomTrackingState();
            clearTopicVoteState();
            clearCardCommandState();
            set(applySocketDisconnectedState);
            debugLog("🔌 Disconnected from game server");
          });

          newSocket.on(ServerEvent.AUTHENTICATED, (data) => {
            if (get().socket !== newSocket) return;
            const currentUserId = get().userId;
            if (currentUserId && data?.userId !== currentUserId) {
              if (!get().isAuthenticated) {
                ignoringStaleAuthRestore = true;
              }
              debugLog(
                `⚠️ Ignoring stale AUTHENTICATED event for user ${data?.userId} (current user: ${currentUserId})`,
              );
              return;
            }
            ignoringStaleAuthRestore = false;
            const nextAuthenticatedUserId = data?.userId ?? null;
            if (
              authenticatedUserId !== null &&
              authenticatedUserId !== nextAuthenticatedUserId
            ) {
              pendingTerminatedRooms.clear();
              terminatedRoomIds.clear();
              terminatedMatchIds.clear();
              terminatedRoomQueueEpoch.clear();
              terminatedMatchQueueEpoch.clear();
              clearPendingJoinMatchmakingEpoch();
              clearJoinRoomTrackingState();
            }
            authenticatedUserId = nextAuthenticatedUserId;
            set(applyAuthenticatedState(data));
            if (!get().heartbeatInterval) {
              startHeartbeatInterval(newSocket, get, set);
            }
            debugLog("✅ Authenticated");

            const { match, room, lastSeenSeqNo } = get();
            const matchId = match?.id ?? room?.currentMatchId;
            if (matchId) {
              pendingSnapshotRequest = { matchId, lastSeenSeqNo };
            } else {
              pendingSnapshotRequest = null;
            }
          });

          newSocket.on(ServerEvent.ROOM_CREATED, (data: RoomCreatedPayload) => {
            if (get().socket !== newSocket) return;
            if (isStaleUserRestore()) {
              debugLog(
                `⚠️ Ignoring stale ROOM_CREATED event for room ${data.code} after user switch or stale AUTHENTICATED`,
              );
              return;
            }
            const pendingTermination = pendingTerminatedRooms.get(data.roomId);
            if (pendingTermination) {
              pendingTerminatedRooms.clear();
              recordTerminatedRoomId(data.roomId);
              recordTerminatedMatchId(pendingTermination.matchId);
              clearTopicVoteState();
              clearCardCommandState();
              set((state) =>
                applyRoomTerminatedState(
                  pendingTermination,
                  data.code,
                  pendingTermination.matchId ?? null,
                  state.matchmaking,
                ),
              );
              console.warn(
                "🛑 Room terminated before ROOM_CREATED:",
                pendingTermination,
              );
              return;
            }
            if (terminatedRoomIds.has(data.roomId)) {
              debugLog(
                `⚠️ Ignoring late ROOM_CREATED event for already-terminated room ${data.code}`,
              );
              return;
            }
            pendingTerminatedRooms.clear();
            clearTopicVoteState();
            clearCardCommandState();
            set(applyRoomCreatedState(data));
            debugLog("🏠 Room created", { code: data.code });
          });

          newSocket.on(ServerEvent.ROOM_JOINED, (data: RoomJoinedPayload) => {
            if (get().socket !== newSocket) return;
            if (isStaleUserRestore()) {
              debugLog(
                `⚠️ Ignoring stale ROOM_JOINED event for room ${data.code} after user switch or stale AUTHENTICATED`,
              );
              return;
            }
            const pendingTermination = pendingTerminatedRooms.get(data.roomId);
            if (pendingTermination) {
              if (data.requestId !== undefined) {
                finishJoinRoomRequest(data.requestId);
                consumeCompensationJoinRequest(data.requestId);
              }
              pendingTerminatedRooms.clear();
              recordTerminatedRoomId(data.roomId);
              recordTerminatedMatchId(data.currentMatchId);
              recordTerminatedMatchId(pendingTermination.matchId);
              clearTopicVoteState();
              clearCardCommandState();
              const terminatedMatchId =
                data.currentMatchId ?? pendingTermination.matchId ?? null;
              set((state) =>
                applyRoomTerminatedState(
                  pendingTermination,
                  data.code,
                  terminatedMatchId,
                  state.matchmaking,
                ),
              );
              console.warn(
                "🛑 Room terminated during session restore:",
                pendingTermination,
              );
              return;
            }
            if (terminatedRoomIds.has(data.roomId)) {
              if (data.requestId !== undefined) {
                finishJoinRoomRequest(data.requestId);
                consumeCompensationJoinRequest(data.requestId);
              }
              recordTerminatedMatchId(data.currentMatchId);
              debugLog(
                `⚠️ Ignoring late ROOM_JOINED event for already-terminated room ${data.code}`,
              );
              return;
            }
            if (consumeSupersededJoinRequest(data.requestId)) {
              if (data.requestId !== undefined) {
                consumeCompensationJoinRequest(data.requestId);
              }
              const currentRoom = get().room;
              const shouldLeaveStaleRoom =
                data.joinedAs !== "SPECTATOR" &&
                currentRoom?.id !== data.roomId &&
                !hasActiveJoinRequestForRoom(data.code);
              if (shouldLeaveStaleRoom) {
                emitIfConnected(newSocket, ClientEvent.LEAVE_ROOM, {
                  roomId: data.roomId,
                });
                if (
                  newSocket.connected &&
                  currentRoom &&
                  !hasPendingRoomTransition(currentRoom.id)
                ) {
                  // A committed superseded non-spectator join auto-left
                  // currentRoom on the server; re-join so client and server
                  // stay aligned. Bound the tracked request with
                  // JOIN_ROOM_TIMEOUT_MS so an unanswered emit cannot freeze
                  // future recovery.
                  const compensationRequestId = nextJoinRequestId();
                  beginJoinRoomRequest(currentRoom.code, compensationRequestId);
                  const timeoutId = setTimeout(() => {
                    consumeCompensationJoinRequest(compensationRequestId);
                    finishJoinRoomRequest(compensationRequestId);
                    if (get().socket === newSocket) {
                      debugLog(
                        `⏱️ Compensating JOIN_ROOM timed out for room ${currentRoom.code}`,
                      );
                    }
                  }, JOIN_ROOM_TIMEOUT_MS);
                  trackCompensationJoinRequest(
                    compensationRequestId,
                    currentRoom.code,
                    timeoutId,
                  );
                  emitIfConnected(newSocket, ClientEvent.JOIN_ROOM, {
                    roomCode: currentRoom.code,
                    requestId: compensationRequestId,
                  });
                }
              }
              debugLog(
                `⚠️ Ignoring superseded ROOM_JOINED event for room ${data.code}`,
              );
              return;
            }
            if (data.requestId !== undefined) {
              consumeCompensationJoinRequest(data.requestId);
            }
            pendingTerminatedRooms.clear();
            clearTopicVoteState();
            clearCardCommandState();
            set(applyRoomJoinedState(data));
            debugLog("🏠 Room joined", {
              code: data.code,
              joinedAs: data.joinedAs,
            });
          });

          newSocket.on(
            ServerEvent.PLAYER_JOINED,
            (data: RoomPlayerJoinedPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyPlayerJoinedState(state, data));
              debugLog("👤 Player joined");
            },
          );

          newSocket.on(
            ServerEvent.PLAYER_LEFT,
            (data: RoomPlayerLeftPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyPlayerLeftState(state, data));
              debugLog("👤 Player left");
            },
          );

          newSocket.on(
            ServerEvent.ROOM_STATUS_UPDATED,
            (data: RoomStatusUpdatedPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyRoomStatusUpdatedState(state, data));
            },
          );

          newSocket.on(
            ServerEvent.ROOM_COUNTDOWN_STARTED,
            (data: RoomCountdownStartedPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyRoomCountdownStartedState(state, data));
            },
          );

          newSocket.on(
            ServerEvent.ROOM_COUNTDOWN_CANCELLED,
            (data: RoomCountdownCancelledPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyRoomCountdownCancelledState(state, data));
            },
          );

          newSocket.on(
            ServerEvent.ROOM_PRESENCE_UPDATED,
            (data: RoomPresenceUpdatedPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyRoomPresenceUpdatedState(state, data));
            },
          );

          newSocket.on(
            ServerEvent.TOPIC_VOTING_STARTED,
            (data: TopicVotingStartedPayload) => {
              if (get().socket !== newSocket) return;
              if (isStaleUserRestore() || isTerminatedMatch(data.matchId)) {
                debugLog(
                  `⚠️ Ignoring stale/terminated TOPIC_VOTING_STARTED for match ${data.matchId}`,
                );
                return;
              }
              clearTopicVoteState(data.matchId);
              set((state) => applyTopicVotingStartedState(state, data));
              debugLog("🗳️ Topic voting started", { matchId: data.matchId });
            },
          );

          newSocket.on(
            ServerEvent.TOPIC_VOTING_SUMMARY,
            (data: TopicVotingSummaryPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyTopicVotingSummaryState(state, data));
              debugLog("🗳️ Topic voting summary", { matchId: data.matchId });
            },
          );

          newSocket.on(
            ServerEvent.TOPIC_VOTING_FINISHED,
            (data: TopicVotingFinishedPayload) => {
              if (get().socket !== newSocket) return;
              clearTopicVoteState(data.matchId);
              set((state) => applyTopicVotingFinishedState(state, data));
              debugLog("🗳️ Topic voting finished", { matchId: data.matchId });
            },
          );

          newSocket.on(
            ServerEvent.MATCHMAKING_STATUS,
            (data: MatchmakingStatusPayload) => {
              if (get().socket !== newSocket) return;
              if (isStaleUserRestore()) {
                debugLog(
                  "⚠️ Ignoring stale MATCHMAKING_STATUS after user switch or stale AUTHENTICATED",
                );
                return;
              }
              const prevMatchmaking = get().matchmaking;
              if (
                data.queueAttemptId != null &&
                prevMatchmaking.queueAttemptId != null &&
                data.queueAttemptId !== prevMatchmaking.queueAttemptId
              ) {
                debugLog(
                  `⚠️ Ignoring stale MATCHMAKING_STATUS for queueAttemptId ${data.queueAttemptId}`,
                );
                return;
              }
              if (data.isQueued) {
                const consumedJoinEpoch = consumePendingJoinMatchmakingEpoch();
                if (
                  !consumedJoinEpoch &&
                  (!prevMatchmaking.isQueued ||
                    (data.queuedAt !== null &&
                      prevMatchmaking.queuedAt !== null &&
                      data.queuedAt !== prevMatchmaking.queuedAt))
                ) {
                  bumpMatchmakingQueueEpoch();
                }
              } else {
                clearPendingJoinMatchmakingEpoch();
              }
              set((state) => applyMatchmakingStatusState(state, data));
              debugLog("🎯 Matchmaking status");
            },
          );

          newSocket.on(
            ServerEvent.MATCHMAKING_MATCHED,
            (data: MatchmakingMatchedPayload) => {
              if (get().socket !== newSocket) return;
              if (isStaleUserRestore()) {
                debugLog(
                  `⚠️ Ignoring stale MATCHMAKING_MATCHED for room ${data.roomCode}`,
                );
                return;
              }
              const currentQueueAttemptId = get().matchmaking.queueAttemptId;
              if (
                data.queueAttemptId != null &&
                currentQueueAttemptId != null &&
                data.queueAttemptId !== currentQueueAttemptId
              ) {
                debugLog(
                  `⚠️ Ignoring stale MATCHMAKING_MATCHED for queueAttemptId ${data.queueAttemptId}`,
                );
                return;
              }
              if (
                isTerminatedRoom(data.roomId) ||
                isTerminatedMatch(data.matchId)
              ) {
                const currentEpoch = getMatchmakingQueueEpoch();
                const terminatedEpoch =
                  terminatedRoomQueueEpoch.get(data.roomId) ??
                  (data.matchId
                    ? terminatedMatchQueueEpoch.get(data.matchId)
                    : undefined) ??
                  currentEpoch;
                recordTerminatedRoomId(data.roomId, terminatedEpoch);
                recordTerminatedMatchId(data.matchId, terminatedEpoch);
                set((state) => {
                  const matchesMatchedTarget =
                    state.matchmaking.matchedRoomId === data.roomId ||
                    state.matchmaking.matchedRoomCode === data.roomCode ||
                    (Boolean(data.matchId) &&
                      state.matchmaking.matchedMatchId === data.matchId);
                  const hasNewerActiveQueue =
                    state.matchmaking.isQueued &&
                    currentEpoch > terminatedEpoch;
                  return {
                    matchmaking: {
                      ...state.matchmaking,
                      ...(!hasNewerActiveQueue
                        ? {
                            isQueued: false,
                            queuedAt: null,
                            elapsedSeconds: 0,
                            estimatedWaitSeconds: 0,
                            queueAttemptId: null,
                          }
                        : {}),
                      ...(matchesMatchedTarget
                        ? {
                            matchedRoomCode: null,
                            matchedRoomId: null,
                            matchedMatchId: null,
                          }
                        : {}),
                    },
                  };
                });
                debugLog(
                  `⚠️ Ignoring MATCHMAKING_MATCHED for terminated room ${data.roomCode}`,
                );
                return;
              }
              set((state) => applyMatchmakingMatchedState(state, data));
              debugLog("🎉 Matchmaking matched", { roomCode: data.roomCode });
            },
          );

          newSocket.on(ServerEvent.MATCH_STARTING, (data) => {
            if (get().socket !== newSocket) return;
            if (isStaleUserRestore()) {
              debugLog(
                `⚠️ Ignoring stale MATCH_STARTING for match ${data.matchId}`,
              );
              return;
            }
            if (isTerminatedRoom(data.roomId)) {
              const roomQueueEpoch = data.roomId
                ? terminatedRoomQueueEpoch.get(data.roomId)
                : undefined;
              if (data.roomId) {
                recordTerminatedRoomId(data.roomId, roomQueueEpoch);
              }
              recordTerminatedMatchId(data.matchId, roomQueueEpoch);
              debugLog(
                `⚠️ Ignoring MATCH_STARTING for terminated room ${data.roomId}`,
              );
              return;
            }
            if (isTerminatedMatch(data.matchId)) {
              debugLog(
                `⚠️ Ignoring terminated MATCH_STARTING for match ${data.matchId}`,
              );
              return;
            }
            if (!shouldApplyMatchStarting(get(), data)) return;
            clearCardCommandState();
            set((state) => applyMatchStartingState(state, data));
            debugLog("⚔️ Match starting", { matchId: data.matchId });
          });

          newSocket.on(ServerEvent.MATCH_STARTED, (data) => {
            if (get().socket !== newSocket) return;
            if (isStaleUserRestore()) {
              debugLog(
                `⚠️ Ignoring stale MATCH_STARTED for match ${data.matchId}`,
              );
              return;
            }
            if (isTerminatedRoom(data.roomId)) {
              const roomQueueEpoch = data.roomId
                ? terminatedRoomQueueEpoch.get(data.roomId)
                : undefined;
              if (data.roomId) {
                recordTerminatedRoomId(data.roomId, roomQueueEpoch);
              }
              recordTerminatedMatchId(data.matchId, roomQueueEpoch);
              debugLog(
                `⚠️ Ignoring MATCH_STARTED for terminated room ${data.roomId}`,
              );
              return;
            }
            if (isTerminatedMatch(data.matchId)) {
              debugLog(
                `⚠️ Ignoring terminated MATCH_STARTED for match ${data.matchId}`,
              );
              return;
            }
            const currentRoomId = get().room?.id;
            if (currentRoomId && currentRoomId !== data.roomId) return;
            set((state) => applyMatchStartedState(state, data));
            debugLog("🚀 Match started", { matchId: data.matchId });
          });

          newSocket.on(
            ServerEvent.ROUND_STARTED,
            (data: RoundStartedPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyRoundStartedState(state, data));
              debugLog("⏱️ Round started", {
                matchId: data.matchId,
                roundNo: data.roundNo,
              });
            },
          );

          newSocket.on(ServerEvent.ROUND_ENDED, (data: RoundEndedPayload) => {
            if (get().socket !== newSocket) return;
            const prev = get().lastAnswerResult;
            const priorForThisRound =
              prev?.matchId === data.matchId && prev?.roundNo === data.roundNo
                ? prev
                : null;

            set((state) =>
              applyRoundEndedState(state, data, priorForThisRound),
            );
            debugLog("🏁 Round ended", {
              matchId: data.matchId,
              roundNo: data.roundNo,
            });
          });

          newSocket.on(
            ServerEvent.PLAYER_ELIMINATED,
            (data: PlayerEliminatedPayload) => {
              if (get().socket !== newSocket) return;
              const currentState = get();
              const activeMatchId =
                currentState.room?.currentMatchId ??
                currentState.match?.id ??
                null;
              if (activeMatchId === null || activeMatchId !== data.matchId)
                return;
              if (data.playerId === currentState.userId) {
                set({ isEliminated: true, eliminationReason: data.reason });
              }
              set((state) => applyPlayerEliminatedState(state, data));
              debugLog("💀 Player eliminated", { matchId: data.matchId });
            },
          );

          newSocket.on(
            ServerEvent.MATCH_FINISHED,
            (data: MatchFinishedPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyMatchFinishedState(state, data));
              debugLog("🏆 Match finished", { matchId: data.matchId });
            },
          );

          newSocket.on(ServerEvent.SNAPSHOT, (data: SnapshotPayload) => {
            if (get().socket !== newSocket) return;
            if (isStaleUserRestore()) {
              debugLog(
                `⚠️ Ignoring stale SNAPSHOT event for match ${data.matchId} after user switch or stale AUTHENTICATED`,
              );
              return;
            }
            if (isTerminatedMatch(data.matchId)) {
              let bufferedTermination: RoomTerminatedPayload | null = null;
              for (const [
                bufferedRoomId,
                payload,
              ] of pendingTerminatedRooms.entries()) {
                if (payload.matchId === data.matchId) {
                  bufferedTermination = payload;
                  pendingTerminatedRooms.delete(bufferedRoomId);
                  recordTerminatedRoomId(bufferedRoomId);
                  break;
                }
              }
              if (bufferedTermination) {
                const currentState = get();
                const hasOtherActiveSession = Boolean(
                  (currentState.match?.id &&
                    currentState.match.id !== data.matchId) ||
                  (currentState.room?.id &&
                    currentState.room.id !== bufferedTermination.roomId),
                );
                if (!hasOtherActiveSession) {
                  clearTopicVoteState(data.matchId);
                  clearCardCommandState(data.matchId);
                  set((state) =>
                    applyRoomTerminatedState(
                      bufferedTermination,
                      null,
                      data.matchId,
                      state.matchmaking,
                    ),
                  );
                }
              }
              debugLog(
                `⚠️ Ignoring SNAPSHOT for match ${data.matchId} belonging to a terminated room`,
              );
              return;
            }

            const hasPendingVote = hasPendingTopicVoteCommands(data.matchId);
            if (data.myVotedTopic !== undefined) {
              setConfirmedTopicVoteBaseline(data.matchId, data.myVotedTopic);
            }

            const reconcileSnapshot = (
              state: SocketState,
            ): Partial<SocketState> =>
              applySnapshotState(state, data, {
                preserveMyVotedTopic: hasPendingVote,
              });

            const pending = pendingSnapshotRequest;
            pendingSnapshotRequest = null;
            if (pending?.matchId === data.matchId) {
              set((state) => {
                const hydrated = reconcileSnapshot(state);
                return { ...hydrated, lastSeenSeqNo: state.lastSeenSeqNo };
              });
              get().requestSnapshot(
                pending.matchId,
                pending.lastSeenSeqNo,
                data,
              );
            } else {
              set(reconcileSnapshot);
            }
            debugLog("📸 Snapshot received");
          });

          newSocket.on(ServerEvent.EVENT_BATCH, (data: EventBatchPayload) => {
            if (get().socket !== newSocket) return;
            if (isStaleUserRestore() || isTerminatedMatch(data.matchId)) {
              debugLog(
                `⚠️ Ignoring stale/terminated EVENT_BATCH for match ${data.matchId}`,
              );
              return;
            }
            set((state) => applyEventBatchState(state, data));
            debugLog(`🔁 Event batch received (${data.events.length} events)`);
          });

          newSocket.on(
            ServerEvent.ANSWER_RESULT,
            (data: AnswerResultPayload) => {
              if (get().socket !== newSocket) return;
              if (data.submissionId) {
                consumedSecondChanceBySubmissionId.delete(data.submissionId);
              }
              set((state) => applyAnswerResultState(state, data));
              debugLog("✅ Answer result", {
                matchId: data.matchId,
                roundNo: data.roundNo,
              });
            },
          );

          newSocket.on(ServerEvent.CLASS_ASSIGNED, (data) => {
            if (get().socket !== newSocket) return;
            set((state) => applyClassAssignedState(state, data));
            debugLog("🛡️ Class assigned", { matchId: data.matchId });
          });

          newSocket.on(ServerEvent.CARD_OFFER, (data) => {
            if (get().socket !== newSocket) return;
            set((state) => applyCardOfferState(state, data));
            debugLog("🃏 Card offer received", {
              matchId: data.matchId,
              roundNo: data.roundNo,
              offerSeqNo: data.offerSeqNo,
            });
          });

          newSocket.on(ServerEvent.CARD_PICKED, (data) => {
            if (get().socket !== newSocket) return;
            if (data.playerId === get().userId) {
              resolvePendingCardCommand(
                "PICK",
                data.matchId,
                data.selectedCardId as CardId,
                data.commandId,
              );
            }
            set((state) => applyCardPickedState(state, data));
            debugLog("🎴 Card picked", {
              matchId: data.matchId,
              cardId: data.selectedCardId,
            });
          });

          newSocket.on(ServerEvent.CARD_RESOLVED, (data) => {
            if (get().socket !== newSocket) return;
            if (data.playedByPlayerId === get().userId) {
              resolvePendingCardCommand(
                "PLAY",
                data.matchId,
                data.cardId as CardId,
                data.commandId,
              );
            }
            set((state) => applyCardResolvedState(state, data));
            debugLog("✨ Card resolved", {
              matchId: data.matchId,
              cardId: data.cardId,
            });
          });

          newSocket.on(
            ServerEvent.ROOM_TERMINATED,
            (data: RoomTerminatedPayload) => {
              if (get().socket !== newSocket) return;
              if (isStaleUserRestore()) return;
              const currentState = get();
              const currentRoomId = currentState.room?.id ?? null;
              const matchesActiveRoom = currentRoomId === data.roomId;
              const matchesActiveMatchmakingOrMatch =
                !currentRoomId &&
                (currentState.matchmaking.matchedRoomId === data.roomId ||
                  (Boolean(data.matchId) &&
                    currentState.match?.id === data.matchId) ||
                  currentState.match?.roomId === data.roomId);

              if (!currentRoomId && !matchesActiveMatchmakingOrMatch) {
                if (
                  authenticatedUserId !== null &&
                  authenticatedUserId === currentState.userId
                ) {
                  if (
                    !pendingTerminatedRooms.has(data.roomId) &&
                    pendingTerminatedRooms.size >= MAX_PENDING_TERMINATED_ROOMS
                  ) {
                    const oldestKey = pendingTerminatedRooms
                      .keys()
                      .next().value;
                    if (oldestKey !== undefined) {
                      pendingTerminatedRooms.delete(oldestKey);
                    }
                  }
                  pendingTerminatedRooms.set(data.roomId, data);
                  if (!terminatedRoomQueueEpoch.has(data.roomId)) {
                    recordBoundedMapEntry(
                      terminatedRoomQueueEpoch,
                      data.roomId,
                      getMatchmakingQueueEpoch(),
                    );
                  }
                  recordTerminatedMatchId(data.matchId);
                }
                return;
              }
              if (!matchesActiveRoom && !matchesActiveMatchmakingOrMatch) {
                return;
              }
              pendingTerminatedRooms.delete(data.roomId);
              recordTerminatedRoomId(data.roomId);
              const matchingMatchedMatchId =
                currentState.matchmaking.matchedRoomId === data.roomId
                  ? currentState.matchmaking.matchedMatchId
                  : null;
              const matchBelongsToTerminatedRoom = Boolean(
                currentState.match?.id &&
                ((Boolean(data.matchId) &&
                  currentState.match.id === data.matchId) ||
                  (matchingMatchedMatchId !== null &&
                    currentState.match.id === matchingMatchedMatchId) ||
                  currentState.match.roomId === data.roomId),
              );
              const hasUnrelatedActiveMatch = Boolean(
                !matchesActiveRoom &&
                currentState.match?.id &&
                !matchBelongsToTerminatedRoom,
              );
              if (hasUnrelatedActiveMatch) {
                recordTerminatedMatchId(data.matchId);
                recordTerminatedMatchId(matchingMatchedMatchId);
                set((state) => ({
                  matchmaking: {
                    ...state.matchmaking,
                    matchedRoomCode: null,
                    matchedRoomId: null,
                    matchedMatchId: null,
                  },
                }));
                console.warn(
                  "🛑 Matched room terminated while in another match:",
                  data,
                );
                return;
              }
              pendingSnapshotRequest = null;
              const activeMatchBelongsToOtherMatchedRoom = Boolean(
                currentState.match?.id &&
                currentState.matchmaking.matchedRoomId &&
                currentState.matchmaking.matchedRoomId !== data.roomId &&
                currentState.matchmaking.matchedMatchId ===
                  currentState.match.id,
              );
              const currentMatchIdForRoom = activeMatchBelongsToOtherMatchedRoom
                ? null
                : (currentState.match?.id ?? null);
              const terminatedMatchId =
                data.matchId ??
                currentState.room?.currentMatchId ??
                currentMatchIdForRoom ??
                matchingMatchedMatchId ??
                null;
              recordTerminatedMatchId(data.matchId);
              recordTerminatedMatchId(currentState.room?.currentMatchId);
              recordTerminatedMatchId(currentMatchIdForRoom);
              recordTerminatedMatchId(matchingMatchedMatchId);
              clearTopicVoteState();
              clearCardCommandState();
              const terminatedRoomCode =
                currentState.room?.code ??
                (currentState.matchmaking.matchedRoomId === data.roomId
                  ? currentState.matchmaking.matchedRoomCode
                  : null);
              set((state) =>
                applyRoomTerminatedState(
                  data,
                  terminatedRoomCode,
                  terminatedMatchId,
                  state.matchmaking,
                ),
              );
              console.warn("🛑 Room terminated by server:", data);
            },
          );

          newSocket.on(ServerEvent.ERROR, (data: ErrorPayload) => {
            handleSocketError(data, newSocket, get, set);
          });

          const tokenResult = await resolveConnectToken(get);
          if (get().socket !== newSocket || connectGeneration !== generation) {
            return;
          }

          let effectiveToken: string | null = null;
          if (tokenResult.status === "token") {
            effectiveToken = tokenResult.token;
          } else if (tokenResult.status === "stale") {
            if (get().isAuthenticated) {
              // The newer session already completed AUTHENTICATE on this
              // socket, so just ensure heartbeat is running and exit cleanly.
              startHeartbeatInterval(newSocket, get, set);
              return;
            }
            effectiveToken = get().accessToken;
            if (!effectiveToken) {
              // A newer auth flow (e.g. authenticate() awaiting login) has not
              // produced a token yet; leave this socket untouched for it, and
              // signal supersession so callers do not continue into authenticate().
              throw new AuthSupersededError();
            }
          }

          if (!effectiveToken) {
            clearSocketAuthFailure(
              newSocket,
              get,
              set,
              "Authentication required",
            );
            throw new Error("Authentication required");
          }

          while (true) {
            if (
              get().socket !== newSocket ||
              connectGeneration !== generation
            ) {
              return;
            }
            const currentState = get();
            if (currentState.isAuthenticated) {
              startHeartbeatInterval(newSocket, get, set);
              return;
            }
            if (currentState.accessToken) {
              effectiveToken = currentState.accessToken;
            }
            const authGenAtEmit = currentState.getAuthGeneration();
            const authPromise = waitForAuthAck(
              newSocket,
              currentState.userId ?? undefined,
            );
            newSocket.emit(ClientEvent.AUTHENTICATE, { token: effectiveToken });
            try {
              await authPromise;
            } catch (error) {
              if (connectGeneration !== generation) {
                return;
              }
              if (get().getAuthGeneration() !== authGenAtEmit) {
                if (get().socket !== newSocket) {
                  if (get().socket === null) {
                    throw error;
                  }
                  return;
                }
                if (get().isAuthenticated) {
                  startHeartbeatInterval(newSocket, get, set);
                  return;
                }
                const nextToken = get().accessToken;
                if (!nextToken) {
                  throw new AuthSupersededError();
                }
                effectiveToken = nextToken;
                continue;
              }
              if (get().socket !== newSocket) {
                // handleSocketError already cleared socket to null for
                // INVALID_TOKEN / UNAUTHORIZED on this attempt; still surface
                // the rejection to callers like updateAuth().
                if (get().socket === null) {
                  throw error;
                }
                return;
              }
              const message =
                error instanceof Error
                  ? error.message
                  : "Authentication failed";
              clearSocketAuthFailure(newSocket, get, set, message);
              throw error;
            }

            if (
              get().socket !== newSocket ||
              connectGeneration !== generation
            ) {
              return;
            }
            if (get().getAuthGeneration() !== authGenAtEmit) {
              if (get().isAuthenticated) {
                startHeartbeatInterval(newSocket, get, set);
                return;
              }
              const nextToken = get().accessToken;
              if (!nextToken) {
                throw new AuthSupersededError();
              }
              effectiveToken = nextToken;
              continue;
            }
            startHeartbeatInterval(newSocket, get, set);
            return;
          }
        } finally {
          if (connectGeneration === generation) {
            inFlightConnectPromise = null;
          }
        }
      })();

      return inFlightConnectPromise;
    },

    disconnect: () => {
      connectGeneration++;
      inFlightConnectPromise = null;

      const { socket, heartbeatInterval } = get();
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
      }
      if (socket) {
        clearPendingJoinMatchmakingEpoch();
        clearJoinRoomTrackingState();
        clearTopicVoteState();
        clearCardCommandState();
        socket.removeAllListeners();
        socket.disconnect();
        set((state) => ({
          socket: null,
          isConnected: false,
          isAuthenticated: false,
          userId: null,
          username: null,
          accessToken: null,
          userRole: null,
          room: null,
          match: null,
          cardState: createInitialCardState(),
          topicVoting: null,
          remainingCount: null,
          lastAnswerResult: null,
          pendingAnswer: null,
          isEliminated: false,
          eliminationReason: null,
          heartbeatInterval: null,
          ...CLEARED_ROOM_TERMINATION_STATE,
          matchmaking: {
            isQueued: false,
            queuedAt: null,
            elapsedSeconds: 0,
            estimatedWaitSeconds: 0,
            playersInQueue: 0,
            matchedRoomCode: state.matchmaking.matchedRoomCode,
            matchedRoomId: state.matchmaking.matchedRoomId,
            matchedMatchId: state.matchmaking.matchedMatchId,
            queueAttemptId: null,
          },
          lastSeenSeqNo: 0,
        }));
      }
    },
  };
};
