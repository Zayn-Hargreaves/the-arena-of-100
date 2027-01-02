import type { StateCreator } from "zustand";
import { io, type Socket } from "socket.io-client";
import {
  ClientEvent,
  ServerEvent,
  ErrorCode,
  type AnswerResultPayload,
  type CardId,
  type ClassAssignedSocketPayload,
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
  getMatchLeavingResetState,
  type SocketState,
} from "../socket-store.types";
import {
  CLEARED_ROOM_TERMINATION_STATE,
  debugLog,
  emitCompensationJoinRoom,
  emitIfConnected,
  recoverOrClearCompensatedRoom,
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
  applyCompensationRoomJoinedState,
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
  abortAuthWaitForSocket,
  activeManagedAuthWaits,
  authTimeoutControls,
  authWaitAbortControllers,
  bumpMatchmakingQueueEpoch,
  cancelPendingSnapshotRequests,
  clearCancelledQueueAttempts,
  clearCardCommandState,
  clearCompensationJoinRequestsForRoom,
  clearJoinRoomTrackingState,
  clearPendingJoinMatchmakingEpoch,
  clearRequestedSnapshotMatch,
  clearRoomNeedsCompensation,
  clearSocketAuthWaitTracking,
  clearTimedOutCompensationJoinRequests,
  clearTopicVoteState,
  consumeCompensationJoinRequest,
  consumePendingJoinMatchmakingEpoch,
  consumeRequestedSnapshotMatch,
  consumeSupersededJoinRequest,
  consumeTimedOutCompensationJoinRequest,
  consumedSecondChanceBySubmissionId,
  finishJoinRoomRequest,
  getMatchmakingQueueEpoch,
  hasActiveJoinRequestForRoom,
  hasPendingRoomTransition,
  hasPendingTopicVoteCommands,
  isQueueAttemptCancelled,
  isRequestedSnapshotMatch,
  isStaleTokenRefreshInFlight,
  isUsedStateTokenForReauth,
  markRoomNeedsCompensation,
  pendingCardCommands,
  resolvePendingCardCommand,
  setConfirmedTopicVoteBaseline,
  shouldIgnoreAuthWaitError,
  staleTokenRefreshAttempted,
  staleTokenRefreshInFlight,
  usedStateTokenForReauth,
  type AuthWaitTimeoutControl,
} from "../socket-store.state-maps";

export interface ConnectionSlice {
  socket: Socket | null;
  isConnected: boolean;
  heartbeatInterval: ReturnType<typeof setInterval> | null;
  error: string | null;

  connect: () => Promise<void>;
  disconnect: (reason?: "auth_failure") => void;
}

type SliceGet = () => SocketState;
type SliceSet = (
  partial:
    | SocketState
    | Partial<SocketState>
    | ((state: SocketState) => SocketState | Partial<SocketState>),
) => void;

function shouldReconnectAfterRefreshUserSwitch(
  get: SliceGet,
  prevUserId: string | null,
  refreshedToken: string,
): boolean {
  return (
    get().socket === null &&
    get().accessToken === refreshedToken &&
    prevUserId !== null &&
    get().userId !== null &&
    get().userId !== prevUserId
  );
}

const drainRetryCleanups = new WeakMap<Socket, () => void>();
const reauthRetryTimers = new WeakMap<Socket, ReturnType<typeof setTimeout>>();
const MAX_REAUTH_REFRESH_RETRIES = 3;

function clearReauthRetryTimer(socket: Socket): void {
  const timer = reauthRetryTimers.get(socket);
  if (timer !== undefined) {
    clearTimeout(timer);
    reauthRetryTimers.delete(socket);
  }
}

function clearDrainRetryTimerForSocket(socket: Socket): void {
  const cleanup = drainRetryCleanups.get(socket);
  if (cleanup) {
    cleanup();
    drainRetryCleanups.delete(socket);
  }
}

function restartPausedAuthTimeoutIfCurrent(
  socket: Socket,
  pausedTimeoutControl?: AuthWaitTimeoutControl,
): void {
  if (
    pausedTimeoutControl &&
    authTimeoutControls.get(socket) === pausedTimeoutControl
  ) {
    pausedTimeoutControl.restart();
  }
}

function scheduleReauthRetry(
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
  startedGeneration: number,
  attempt: number,
  pausedTimeoutControl?: AuthWaitTimeoutControl,
): void {
  if (
    get().socket !== newSocket ||
    !newSocket.connected ||
    get().isAuthenticated ||
    get().getAuthGeneration() !== startedGeneration
  ) {
    return;
  }
  if (attempt >= MAX_REAUTH_REFRESH_RETRIES) {
    // Retries exhausted on a live unauthenticated socket: tear down and mark
    // disconnected with an auth error so UI/callers can explicitly retry.
    const { heartbeatInterval: hb } = get();
    if (hb) clearInterval(hb);
    clearPendingJoinMatchmakingEpoch();
    clearJoinRoomTrackingState();
    clearCancelledQueueAttempts();
    clearRequestedSnapshotMatch();
    clearTopicVoteState();
    clearCardCommandState();
    set((state) => ({
      ...applySocketDisconnectedState(state),
      socket: null,
      error: "Authentication required",
    }));
    teardownSocket(newSocket, new Error("Authentication required"));
    return;
  }
  clearReauthRetryTimer(newSocket);
  const delayMs = 1000 * 2 ** attempt;
  const timer = setTimeout(() => {
    reauthRetryTimers.delete(newSocket);
    if (
      get().socket !== newSocket ||
      !newSocket.connected ||
      get().isAuthenticated ||
      get().getAuthGeneration() !== startedGeneration
    ) {
      return;
    }
    reauthenticateOnReconnect(
      newSocket,
      get,
      set,
      attempt + 1,
      pausedTimeoutControl,
    );
  }, delayMs);
  reauthRetryTimers.set(newSocket, timer);
}

function reauthenticateOnReconnect(
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
  attempt = 0,
  pausedTimeoutControl?: AuthWaitTimeoutControl,
): void {
  clearReauthRetryTimer(newSocket);
  const stateToken = get().accessToken;
  if (stateToken) {
    authTimeoutControls.get(newSocket)?.restart();
    usedStateTokenForReauth.set(newSocket, get().getAuthGeneration());
    newSocket.emit(ClientEvent.AUTHENTICATE, { token: stateToken });
    return;
  }
  usedStateTokenForReauth.delete(newSocket);

  const prevUserId = get().userId;
  const startedGeneration = get().getAuthGeneration();
  void get()
    .refreshAccessToken()
    .then((refreshedToken) => {
      if (get().getAuthGeneration() !== startedGeneration) {
        if (staleTokenRefreshInFlight.get(newSocket) === startedGeneration) {
          staleTokenRefreshInFlight.delete(newSocket);
        }
        restartPausedAuthTimeoutIfCurrent(newSocket, pausedTimeoutControl);
        return;
      }
      // Definitive 401/403 is already disconnected & cleared inside auth.slice.ts.
      // A null return here is a transient failure (5xx/network/timeout), so retry
      // auth with bounded backoff while the socket stays connected.
      if (!refreshedToken) {
        scheduleReauthRetry(
          newSocket,
          get,
          set,
          startedGeneration,
          attempt,
          pausedTimeoutControl,
        );
        return;
      }
      if (get().socket === newSocket) {
        staleTokenRefreshInFlight.delete(newSocket);
        const existingCtrl = authTimeoutControls.get(newSocket);
        if (existingCtrl) {
          existingCtrl.restart();
        } else {
          const authGenAtEmit = get().getAuthGeneration();
          abortAuthWaitForSocket(newSocket);
          const authWaitAbortController = new AbortController();
          authWaitAbortControllers.set(newSocket, authWaitAbortController);
          let registeredCtrl: AuthWaitTimeoutControl | null = null;
          void waitForAuthAck(
            newSocket,
            get().userId ?? undefined,
            authWaitAbortController.signal,
            {
              shouldIgnoreError: () =>
                shouldIgnoreAuthWaitError(newSocket, () =>
                  get().getAuthGeneration(),
                ),
              registerTimeoutControl: (ctrl) => {
                registeredCtrl = ctrl;
                authTimeoutControls.set(newSocket, ctrl);
              },
            },
          )
            .catch((error) => {
              if (
                get().socket !== newSocket ||
                get().getAuthGeneration() !== authGenAtEmit ||
                get().isAuthenticated
              ) {
                return;
              }
              const message =
                error instanceof Error
                  ? error.message
                  : "Authentication timed out";
              clearSocketAuthFailure(newSocket, get, set, message);
            })
            .finally(() => {
              if (
                registeredCtrl &&
                authTimeoutControls.get(newSocket) === registeredCtrl
              ) {
                authTimeoutControls.delete(newSocket);
              }
              if (
                authWaitAbortControllers.get(newSocket) ===
                authWaitAbortController
              ) {
                authWaitAbortControllers.delete(newSocket);
              }
            });
        }
        newSocket.emit(ClientEvent.AUTHENTICATE, { token: refreshedToken });
        return;
      }
      if (
        shouldReconnectAfterRefreshUserSwitch(get, prevUserId, refreshedToken)
      ) {
        void get()
          .connect()
          .catch(() => undefined);
      }
    })
    .catch(() => {
      if (get().getAuthGeneration() !== startedGeneration) {
        if (staleTokenRefreshInFlight.get(newSocket) === startedGeneration) {
          staleTokenRefreshInFlight.delete(newSocket);
        }
        restartPausedAuthTimeoutIfCurrent(newSocket, pausedTimeoutControl);
        return;
      }
      scheduleReauthRetry(
        newSocket,
        get,
        set,
        startedGeneration,
        attempt,
        pausedTimeoutControl,
      );
    });
}

function handleFailedEventError(
  data: ErrorPayload,
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
): void {
  if (data.failedEvent === ClientEvent.JOIN_ROOM && data.requestId) {
    const compRoomCode =
      consumeCompensationJoinRequest(data.requestId) ??
      consumeTimedOutCompensationJoinRequest(data.requestId);
    if (compRoomCode) {
      finishJoinRoomRequest(data.requestId);
      const currentRoom = get().room;
      if (currentRoom?.code === compRoomCode) {
        if (hasPendingRoomTransition(currentRoom.id)) {
          markRoomNeedsCompensation(currentRoom.id, compRoomCode);
        } else {
          clearRoomNeedsCompensation();
          clearTopicVoteState();
          clearCardCommandState();
          set({
            room: null,
            match: null,
            cardState: createInitialCardState(),
            topicVoting: null,
            lastAnswerResult: null,
            pendingAnswer: null,
            remainingCount: null,
            lastSeenSeqNo: 0,
            isEliminated: false,
            eliminationReason: null,
            error: data.message,
          });
        }
      }
      return;
    }
    const wasActiveRequest = finishJoinRoomRequest(data.requestId);
    if (!wasActiveRequest) {
      return;
    }
    recoverOrClearCompensatedRoom(newSocket, get, set, {
      room: null,
      match: null,
      cardState: createInitialCardState(),
      topicVoting: null,
      lastAnswerResult: null,
      pendingAnswer: null,
      remainingCount: null,
      lastSeenSeqNo: 0,
      isEliminated: false,
      eliminationReason: null,
      error: data.message,
    });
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

function teardownSocket(socket: Socket, authAbortReason?: Error): void {
  abortAuthWaitForSocket(socket, authAbortReason);
  clearReauthRetryTimer(socket);
  clearDrainRetryTimerForSocket(socket);
  clearSocketAuthWaitTracking(socket);
  socket.removeAllListeners();
  socket.io?.off?.("reconnect_failed");
  socket.disconnect();
}

function handleSocketError(
  data: ErrorPayload,
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
): void {
  if (get().socket !== newSocket) return;

  handleFailedEventError(data, newSocket, get, set);

  if (
    data.code === ErrorCode.INVALID_TOKEN ||
    data.code === ErrorCode.UNAUTHORIZED
  ) {
    if (
      isStaleTokenRefreshInFlight(newSocket, () => get().getAuthGeneration())
    ) {
      return;
    }
    if (
      isUsedStateTokenForReauth(newSocket, () => get().getAuthGeneration()) &&
      !staleTokenRefreshAttempted.has(newSocket)
    ) {
      usedStateTokenForReauth.delete(newSocket);
      staleTokenRefreshAttempted.add(newSocket);
      staleTokenRefreshInFlight.set(newSocket, get().getAuthGeneration());
      const pausedTimeoutControl = authTimeoutControls.get(newSocket);
      pausedTimeoutControl?.pause();
      set({ accessToken: null });
      reauthenticateOnReconnect(newSocket, get, set, 0, pausedTimeoutControl);
      return;
    }
    if (get().socket === newSocket) {
      const { heartbeatInterval: hb } = get();
      if (hb) clearInterval(hb);
      clearTopicVoteState();
      clearCardCommandState();
      set((state) => applyUnauthorizedErrorState(data.message, state));
    }
    teardownSocket(
      newSocket,
      new Error(data.message || "Authentication timed out"),
    );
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

  const startedGeneration = get().getAuthGeneration();
  const refreshPromise = get().refreshAccessToken();
  let refreshedToken: string | null;
  try {
    refreshedToken = await refreshPromise;
  } catch {
    refreshedToken = null;
  }
  if (get().getAuthGeneration() !== startedGeneration) {
    return { status: "stale" };
  }
  if (refreshedToken) {
    return { status: "token", token: refreshedToken };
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
  teardownSocket(newSocket);
}

function startHeartbeatInterval(
  newSocket: Socket,
  get: SliceGet,
  set: SliceSet,
): void {
  const currentState = get();
  if (currentState.socket !== newSocket) {
    teardownSocket(newSocket);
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
    teardownSocket(newSocket);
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
  let authFailureDisconnectGeneration = -1;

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

      const connectPromise = (async () => {
        try {
          if (state.heartbeatInterval) {
            clearInterval(state.heartbeatInterval);
          }
          if (state.socket) {
            // Mirror the disconnect listener cleanup before removeAllListeners()
            // suppresses it when replacing an unauthenticated live socket.
            clearDrainRetryTimerForSocket(state.socket);
            clearPendingJoinMatchmakingEpoch();
            clearJoinRoomTrackingState();
            clearCancelledQueueAttempts();
            clearRequestedSnapshotMatch();
            clearTopicVoteState();
            clearCardCommandState();
            set(applySocketDisconnectedState);
            teardownSocket(state.socket);
          }

          const newSocket = io(`${API_URL}/game`, {
            transports: ["websocket", "polling"],
            autoConnect: true,
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 10_000,
            randomizationFactor: 0.5,
            timeout: 20_000,
          });

          set({ socket: newSocket });

          const MAX_DRAIN_RECONNECT_ATTEMPTS = 5;
          let drainRetryAttempts = 0;
          let drainRetryTimer: ReturnType<typeof setTimeout> | null = null;
          const clearDrainRetryTimer = () => {
            if (drainRetryTimer !== null) {
              clearTimeout(drainRetryTimer);
              drainRetryTimer = null;
            }
          };
          drainRetryCleanups.set(newSocket, clearDrainRetryTimer);

          newSocket.on("connect_error", (err: Error) => {
            if (get().socket !== newSocket) return;
            set({ error: err?.message || "Connection failed" });
            const errData = (err as Error & { data?: { code?: string } })?.data;
            const isDrainRejection =
              err?.message === "SERVER_SHUTTING_DOWN" ||
              errData?.code === "SERVICE_UNAVAILABLE";
            if (
              isDrainRejection &&
              drainRetryAttempts < MAX_DRAIN_RECONNECT_ATTEMPTS
            ) {
              const attempt = drainRetryAttempts++;
              const baseDelayMs = Math.min(1000 * 2 ** attempt, 10_000);
              const delayMs = Math.round(
                baseDelayMs * (0.75 + Math.random() * 0.5),
              );
              clearDrainRetryTimer();
              drainRetryTimer = setTimeout(() => {
                drainRetryTimer = null;
                if (get().socket !== newSocket || newSocket.connected) return;
                newSocket.connect();
              }, delayMs);
            }
          });

          newSocket.io?.on?.("reconnect_failed", () => {
            if (get().socket !== newSocket) return;
            set({ error: "Reconnection failed" });
          });

          let pendingSnapshotRequest: {
            matchId: string;
            lastSeenSeqNo: number;
          } | null = null;
          let pendingRestoreSnapshotTimer: ReturnType<
            typeof setTimeout
          > | null = null;
          let pendingRestoreSnapshotMatchId: string | null = null;
          const clearPendingRestoreSnapshot = () => {
            if (pendingRestoreSnapshotTimer !== null) {
              clearTimeout(pendingRestoreSnapshotTimer);
              pendingRestoreSnapshotTimer = null;
            }
            pendingRestoreSnapshotMatchId = null;
          };
          let hasCompletedExplicitRoomEntry = false;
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
          const deferredSnapshotMatchByRoom = new Map<string, string>();
          const MAX_PENDING_TERMINATED_ROOMS = 16;
          const recordBoundedStringEntry = (
            target: Map<string, string>,
            key: string,
            value: string,
          ): void => {
            if (target.has(key)) {
              target.delete(key);
            } else if (target.size >= MAX_PENDING_TERMINATED_ROOMS) {
              const oldestKey = target.keys().next().value;
              if (oldestKey !== undefined) {
                target.delete(oldestKey);
              }
            }
            target.set(key, value);
          };
          const recordBoundedMapEntry = (
            target: Map<string, number>,
            id: string,
            epoch: number,
            preserveExisting = false,
          ): void => {
            const existing = target.get(id);
            if (existing !== undefined) {
              target.delete(id);
              target.set(id, preserveExisting ? existing : epoch);
              return;
            }
            if (target.size >= MAX_PENDING_TERMINATED_ROOMS) {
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
            recordBoundedMapEntry(
              terminatedRoomQueueEpoch,
              roomId,
              queueEpoch,
              true,
            );
          };
          const recordTerminatedMatchId = (
            matchId: string | null | undefined,
            queueEpoch = getMatchmakingQueueEpoch(),
          ): void => {
            if (!matchId) return;
            recordBoundedId(terminatedMatchIds, matchId);
            recordBoundedMapEntry(
              terminatedMatchQueueEpoch,
              matchId,
              queueEpoch,
              true,
            );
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
            drainRetryAttempts = 0;
            clearDrainRetryTimer();
            set({ isConnected: true, error: null });
            debugLog("🔌 Connected to game server");

            if (isInitialConnect) {
              isInitialConnect = false;
              return;
            }

            hasCompletedExplicitRoomEntry = false;
            reauthenticateOnReconnect(newSocket, get, set);
          });

          newSocket.on("disconnect", () => {
            if (get().socket !== newSocket) return;
            drainRetryAttempts = 0;
            clearDrainRetryTimer();
            clearReauthRetryTimer(newSocket);
            clearSocketAuthWaitTracking(newSocket);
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
            deferredSnapshotMatchByRoom.clear();
            hasCompletedExplicitRoomEntry = false;
            pendingSnapshotRequest = null;
            clearPendingRestoreSnapshot();
            clearPendingJoinMatchmakingEpoch();
            clearJoinRoomTrackingState();
            clearCancelledQueueAttempts();
            clearRequestedSnapshotMatch();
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
              deferredSnapshotMatchByRoom.clear();
              hasCompletedExplicitRoomEntry = false;
              clearPendingRestoreSnapshot();
              clearPendingJoinMatchmakingEpoch();
              clearJoinRoomTrackingState();
              clearCancelledQueueAttempts();
              clearRequestedSnapshotMatch();
            }
            authenticatedUserId = nextAuthenticatedUserId;
            clearReauthRetryTimer(newSocket);
            clearSocketAuthWaitTracking(newSocket);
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
            clearTimedOutCompensationJoinRequests();
            clearRoomNeedsCompensation();
            cancelPendingSnapshotRequests();
            pendingSnapshotRequest = null;
            clearPendingRestoreSnapshot();
            hasCompletedExplicitRoomEntry = true;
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
              const wasActiveRequest =
                data.requestId !== undefined
                  ? finishJoinRoomRequest(data.requestId)
                  : true;
              if (data.requestId !== undefined) {
                consumeCompensationJoinRequest(data.requestId);
                consumeTimedOutCompensationJoinRequest(data.requestId);
              }
              pendingTerminatedRooms.delete(data.roomId);
              recordTerminatedRoomId(data.roomId);
              recordTerminatedMatchId(data.currentMatchId);
              recordTerminatedMatchId(pendingTermination.matchId);
              const activeMatch = get().match;
              const hasOtherActiveMatch = Boolean(
                activeMatch &&
                activeMatch.roomId !== data.roomId &&
                activeMatch.id !== data.currentMatchId &&
                activeMatch.id !== pendingTermination.matchId,
              );
              if (!wasActiveRequest && hasOtherActiveMatch) {
                return;
              }
              pendingTerminatedRooms.clear();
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
                consumeTimedOutCompensationJoinRequest(data.requestId);
              }
              recordTerminatedMatchId(data.currentMatchId);
              debugLog(
                `⚠️ Ignoring late ROOM_JOINED event for already-terminated room ${data.code}`,
              );
              return;
            }
            let compRoomCode: string | null = null;
            if (consumeSupersededJoinRequest(data.requestId)) {
              const timedOutCompRoomCode =
                consumeTimedOutCompensationJoinRequest(data.requestId);
              const currentRoom = get().room;
              const canApplyLateCompensation =
                timedOutCompRoomCode !== null &&
                currentRoom?.code === timedOutCompRoomCode &&
                currentRoom.id === data.roomId &&
                !hasPendingRoomTransition(currentRoom.id);
              if (!canApplyLateCompensation) {
                if (data.requestId !== undefined) {
                  consumeCompensationJoinRequest(data.requestId);
                }
                const shouldLeaveStaleRoom =
                  data.joinedAs !== "SPECTATOR" &&
                  currentRoom?.id !== data.roomId &&
                  !hasActiveJoinRequestForRoom(data.code);
                if (shouldLeaveStaleRoom) {
                  emitIfConnected(newSocket, ClientEvent.LEAVE_ROOM, {
                    roomId: data.roomId,
                  });
                  if (currentRoom && newSocket.connected) {
                    if (!hasPendingRoomTransition(currentRoom.id)) {
                      // A committed superseded non-spectator join auto-left
                      // currentRoom on the server; re-join so client and server
                      // stay aligned. Bound the tracked request with
                      // JOIN_ROOM_TIMEOUT_MS so an unanswered emit cannot freeze
                      // future recovery, while keeping the timed-out requestId
                      // addressable for late ERROR/ROOM_JOINED replies.
                      emitCompensationJoinRoom(
                        newSocket,
                        currentRoom.code,
                        get,
                        () => {
                          clearTopicVoteState();
                          clearCardCommandState();
                          set({
                            room: null,
                            match: null,
                            cardState: createInitialCardState(),
                            topicVoting: null,
                            lastAnswerResult: null,
                            pendingAnswer: null,
                            remainingCount: null,
                            lastSeenSeqNo: 0,
                            isEliminated: false,
                            eliminationReason: null,
                          });
                        },
                      );
                    } else {
                      // Another join/create transition is still in flight; if it
                      // fails, recover membership in currentRoom (or clear it)
                      // instead of displaying stale membership after eviction.
                      markRoomNeedsCompensation(
                        currentRoom.id,
                        currentRoom.code,
                      );
                    }
                  }
                }
                debugLog(
                  `⚠️ Ignoring superseded ROOM_JOINED event for room ${data.code}`,
                );
                return;
              }
              compRoomCode = timedOutCompRoomCode;
            } else if (data.requestId !== undefined) {
              compRoomCode = consumeCompensationJoinRequest(data.requestId);
            }
            const currentRoomIdForRestore =
              get().room?.id ?? get().match?.roomId ?? null;
            const isRequestedSnapshotRoom = Boolean(
              data.currentMatchId &&
              isRequestedSnapshotMatch(data.currentMatchId),
            );
            if (
              data.requestId === undefined &&
              hasCompletedExplicitRoomEntry &&
              currentRoomIdForRestore !== data.roomId &&
              !isRequestedSnapshotRoom
            ) {
              debugLog(
                `⚠️ Ignoring late server-initiated ROOM_JOINED for room ${data.code} after an explicit room entry completed`,
              );
              return;
            }
            if (data.requestId !== undefined) {
              hasCompletedExplicitRoomEntry = true;
            }
            const deferredMatchId = deferredSnapshotMatchByRoom.get(
              data.roomId,
            );
            if (deferredMatchId !== undefined) {
              deferredSnapshotMatchByRoom.delete(data.roomId);
            }
            clearCompensationJoinRequestsForRoom(data.code);
            clearTimedOutCompensationJoinRequests();
            clearRoomNeedsCompensation();
            if (data.roomId !== currentRoomIdForRestore) {
              if (
                (currentRoomIdForRestore !== null ||
                  data.requestId !== undefined) &&
                !isRequestedSnapshotRoom
              ) {
                cancelPendingSnapshotRequests();
              } else {
                clearRequestedSnapshotMatch();
              }
            } else if (data.currentMatchId) {
              consumeRequestedSnapshotMatch(data.currentMatchId);
            }
            if (
              pendingSnapshotRequest &&
              pendingSnapshotRequest.matchId !== data.currentMatchId
            ) {
              pendingSnapshotRequest = null;
            }
            pendingTerminatedRooms.clear();
            if (compRoomCode !== null) {
              clearPendingRestoreSnapshot();
              const currentState = get();
              const sameRoom = currentState.room?.id === data.roomId;
              const sameMatch =
                (currentState.match?.id ?? null) ===
                (data.currentMatchId ?? null);
              const sameJoinMode =
                (currentState.room?.joinMode ?? "PLAYER") ===
                (data.joinedAs ?? "PLAYER");
              if (sameRoom && sameMatch && sameJoinMode) {
                set(applyCompensationRoomJoinedState(data));
                if (data.currentMatchId) {
                  get().requestSnapshot(
                    data.currentMatchId,
                    currentState.lastSeenSeqNo,
                  );
                }
              } else {
                clearTopicVoteState();
                clearCardCommandState();
                set(applyRoomJoinedState(data));
                if (data.currentMatchId) {
                  get().requestSnapshot(data.currentMatchId, 0);
                }
              }
              debugLog("🏠 Room joined (compensation)", {
                code: data.code,
                joinedAs: data.joinedAs,
                preservedMatch: sameRoom && sameMatch && sameJoinMode,
              });
              return;
            }
            clearTopicVoteState();
            clearCardCommandState();
            set(applyRoomJoinedState(data));
            if (
              data.currentMatchId &&
              deferredMatchId === data.currentMatchId
            ) {
              clearPendingRestoreSnapshot();
              get().requestSnapshot(data.currentMatchId, 0);
            } else if (data.requestId === undefined && data.currentMatchId) {
              // If the server skipped its automatic SNAPSHOT (e.g.
              // waitForApplied timed out while player_reconnect was in flight),
              // pull a snapshot after a short grace window. Cleared immediately
              // when the automatic SNAPSHOT arrives on the happy path.
              clearPendingRestoreSnapshot();
              const restoreMatchId = data.currentMatchId;
              const restoreRoomId = data.roomId;
              pendingRestoreSnapshotMatchId = restoreMatchId;
              pendingRestoreSnapshotTimer = setTimeout(() => {
                if (pendingRestoreSnapshotMatchId === restoreMatchId) {
                  pendingRestoreSnapshotTimer = null;
                  pendingRestoreSnapshotMatchId = null;
                } else {
                  return;
                }
                const currentState = get();
                const matchMismatch =
                  (currentState.match?.id !== undefined &&
                    currentState.match.id !== restoreMatchId) ||
                  (currentState.room?.currentMatchId != null &&
                    currentState.room.currentMatchId !== restoreMatchId);
                if (
                  currentState.socket !== newSocket ||
                  isTerminatedMatch(restoreMatchId) ||
                  isTerminatedRoom(restoreRoomId) ||
                  currentState.room?.id !== restoreRoomId ||
                  matchMismatch
                ) {
                  return;
                }
                const cursor =
                  currentState.match?.id === restoreMatchId
                    ? currentState.lastSeenSeqNo
                    : 0;
                pendingSnapshotRequest = null;
                currentState.requestSnapshot(restoreMatchId, cursor);
              }, 1000);
            } else {
              clearPendingRestoreSnapshot();
            }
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
              if (isQueueAttemptCancelled(data.queueAttemptId)) {
                debugLog(
                  `⚠️ Ignoring cancelled MATCHMAKING_STATUS for queueAttemptId ${data.queueAttemptId}`,
                );
                return;
              }
              const prevMatchmaking = get().matchmaking;
              if (
                !data.isQueued &&
                data.queueAttemptId === null &&
                prevMatchmaking.queueAttemptId != null
              ) {
                debugLog(
                  `⚠️ Ignoring unattributed idle MATCHMAKING_STATUS while queueAttemptId ${prevMatchmaking.queueAttemptId} is active`,
                );
                return;
              }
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
              if (isQueueAttemptCancelled(data.queueAttemptId)) {
                debugLog(
                  `⚠️ Ignoring cancelled MATCHMAKING_MATCHED for queueAttemptId ${data.queueAttemptId}`,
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
                    (state.matchmaking.isQueued ||
                      state.matchmaking.queueAttemptId != null) &&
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
            if (
              isTerminatedMatch(data.matchId) ||
              isTerminatedRoom(data.roomId)
            ) {
              if (isTerminatedRoom(data.roomId)) {
                const roomQueueEpoch = data.roomId
                  ? terminatedRoomQueueEpoch.get(data.roomId)
                  : undefined;
                recordTerminatedMatchId(data.matchId, roomQueueEpoch);
              }
              let bufferedTermination: RoomTerminatedPayload | null = null;
              for (const [
                bufferedRoomId,
                payload,
              ] of pendingTerminatedRooms.entries()) {
                if (
                  payload.matchId === data.matchId ||
                  (data.roomId !== undefined && bufferedRoomId === data.roomId)
                ) {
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

            const currentRoom = get().room;
            const activeRoomId = currentRoom?.id ?? get().match?.roomId ?? null;
            const isCrossRoomSnapshot = Boolean(
              activeRoomId && data.roomId && activeRoomId !== data.roomId,
            );
            const isExpectedCrossRoomSnapshot =
              isCrossRoomSnapshot &&
              (isRequestedSnapshotMatch(data.matchId) ||
                get().matchmaking.matchedRoomId === data.roomId ||
                get().matchmaking.matchedMatchId === data.matchId ||
                get().match?.id === data.matchId ||
                pendingSnapshotRequest?.matchId === data.matchId);
            if (isCrossRoomSnapshot && !isExpectedCrossRoomSnapshot) {
              if (data.roomId) {
                recordBoundedStringEntry(
                  deferredSnapshotMatchByRoom,
                  data.roomId,
                  data.matchId,
                );
              }
              debugLog(
                `⚠️ Deferring cross-room SNAPSHOT for match ${data.matchId} (room ${data.roomId}) while room ${activeRoomId} is active`,
              );
              return;
            }
            if (isExpectedCrossRoomSnapshot && data.roomId) {
              recordBoundedStringEntry(
                deferredSnapshotMatchByRoom,
                data.roomId,
                data.matchId,
              );
            }
            consumeRequestedSnapshotMatch(data.matchId);

            const hasPendingVote = hasPendingTopicVoteCommands(data.matchId);
            if (data.myVotedTopic !== undefined) {
              setConfirmedTopicVoteBaseline(data.matchId, data.myVotedTopic);
            }

            const reconcileSnapshot = (
              state: SocketState,
            ): Partial<SocketState> =>
              applySnapshotState(state, data, {
                preserveMyVotedTopic: hasPendingVote,
                allowRoomMismatch: isExpectedCrossRoomSnapshot,
              });

            if (pendingRestoreSnapshotMatchId === data.matchId) {
              clearPendingRestoreSnapshot();
            }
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
                { allowRoomMismatch: isExpectedCrossRoomSnapshot },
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
            consumeRequestedSnapshotMatch(data.matchId);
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

          newSocket.on(
            ServerEvent.CLASS_ASSIGNED,
            (data: ClassAssignedSocketPayload) => {
              if (get().socket !== newSocket) return;
              set((state) => applyClassAssignedState(state, data));
              debugLog("🛡️ Class assigned", { matchId: data.matchId });
            },
          );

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
                if (
                  currentRoomId !== null &&
                  currentState.matchmaking.matchedRoomId === data.roomId
                ) {
                  const matchingMatchedMatchId =
                    currentState.matchmaking.matchedMatchId;
                  pendingTerminatedRooms.delete(data.roomId);
                  recordTerminatedRoomId(data.roomId);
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
                    "🛑 Matched room terminated while in another room:",
                    data,
                  );
                }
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
              clearPendingRestoreSnapshot();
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
              clearRoomNeedsCompensation();
              if (activeMatchBelongsToOtherMatchedRoom) {
                clearRequestedSnapshotMatch();
              } else {
                cancelPendingSnapshotRequests();
              }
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

          const prevUserIdAtConnect = get().userId;
          const tokenResult = await resolveConnectToken(get);
          if (get().socket !== newSocket || connectGeneration !== generation) {
            if (
              tokenResult.status === "token" &&
              shouldReconnectAfterRefreshUserSwitch(
                get,
                prevUserIdAtConnect,
                tokenResult.token,
              )
            ) {
              return get().connect();
            }
            if (
              tokenResult.status === "missing" &&
              authFailureDisconnectGeneration === generation &&
              get().socket === null
            ) {
              authFailureDisconnectGeneration = -1;
              set({ error: "Authentication required" });
              throw new Error("Authentication required");
            }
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
            const activeManaged = activeManagedAuthWaits.get(newSocket);
            let authWaitAbortController: AbortController | null = null;
            let registeredTimeoutControl: AuthWaitTimeoutControl | null = null;
            let authPromise: Promise<void>;
            if (activeManaged?.generation === authGenAtEmit) {
              // updateAuth()/authenticate() already took ownership of auth ACK
              // for this generation; wait on its promise instead of aborting it.
              authPromise = activeManaged.promise;
            } else {
              abortAuthWaitForSocket(newSocket);
              const controller = new AbortController();
              authWaitAbortController = controller;
              authWaitAbortControllers.set(newSocket, controller);
              authPromise = waitForAuthAck(
                newSocket,
                currentState.userId ?? undefined,
                controller.signal,
                {
                  shouldIgnoreError: () =>
                    shouldIgnoreAuthWaitError(newSocket, () =>
                      get().getAuthGeneration(),
                    ),
                  registerTimeoutControl: (ctrl) => {
                    registeredTimeoutControl = ctrl;
                    authTimeoutControls.set(newSocket, ctrl);
                  },
                },
              );
              newSocket.emit(ClientEvent.AUTHENTICATE, {
                token: effectiveToken,
              });
            }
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
            } finally {
              if (
                registeredTimeoutControl &&
                authTimeoutControls.get(newSocket) === registeredTimeoutControl
              ) {
                authTimeoutControls.delete(newSocket);
              }
              if (
                authWaitAbortControllers.get(newSocket) ===
                authWaitAbortController
              ) {
                authWaitAbortControllers.delete(newSocket);
              }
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

      if (connectGeneration === generation) {
        inFlightConnectPromise = connectPromise;
      }

      return connectPromise;
    },

    disconnect: (reason?: "auth_failure") => {
      const disconnectedGeneration = connectGeneration;
      connectGeneration++;
      inFlightConnectPromise = null;
      if (reason === "auth_failure") {
        authFailureDisconnectGeneration = disconnectedGeneration;
      }

      const { socket, heartbeatInterval } = get();
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
      }
      if (socket) {
        clearDrainRetryTimerForSocket(socket);
        clearPendingJoinMatchmakingEpoch();
        clearJoinRoomTrackingState();
        clearCancelledQueueAttempts();
        clearRequestedSnapshotMatch();
        clearTopicVoteState();
        clearCardCommandState();
        teardownSocket(socket);
        set((state) => ({
          ...getMatchLeavingResetState(),
          socket: null,
          isConnected: false,
          isAuthenticated: false,
          userId: null,
          username: null,
          accessToken: null,
          userRole: null,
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
        }));
      }
    },
  };
};
