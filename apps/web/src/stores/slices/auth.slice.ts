import type { StateCreator } from "zustand";
import { ClientEvent } from "@arena/shared";
import { loginAsGuest, refreshAuthToken } from "@/lib/api/auth";
import { ApiError } from "@/lib/api-client";
import {
  createInitialCardState,
  type SocketState,
} from "../socket-store.types";
import {
  abortAuthWaitForSocket,
  activeManagedAuthWaits,
  authTimeoutControls,
  authWaitAbortControllers,
  clearCancelledQueueAttempts,
  clearCardCommandState,
  clearJoinRoomTrackingState,
  clearPendingJoinMatchmakingEpoch,
  clearRequestedSnapshotMatch,
  clearTopicVoteState,
  shouldIgnoreAuthWaitError,
  type ActiveAuthWait,
  type AuthWaitTimeoutControl,
} from "../socket-store.state-maps";
import {
  CLEARED_ROOM_TERMINATION_STATE,
  emitIfConnected,
  requireSocket,
  waitForAuthAck,
} from "../socket-store.helpers";

export class AuthSupersededError extends Error {
  constructor() {
    super("Authentication superseded by a newer session");
    this.name = "AuthSupersededError";
  }
}

export interface AuthSlice {
  isAuthenticated: boolean;
  userId: string | null;
  username: string | null;
  accessToken: string | null;
  userRole: string | null;

  authenticate: (nickname: string) => Promise<void>;
  updateAuth: (auth: {
    accessToken: string;
    userId: string;
    username: string;
    userRole: string;
  }) => Promise<void>;
  refreshAccessToken: () => Promise<string | null>;
  getAuthGeneration: () => number;
}

function buildUserSwitchResetState(): Partial<SocketState> {
  return {
    room: null,
    match: null,
    cardState: createInitialCardState(),
    topicVoting: null,
    remainingCount: null,
    lastAnswerResult: null,
    pendingAnswer: null,
    isEliminated: false,
    eliminationReason: null,
    ...CLEARED_ROOM_TERMINATION_STATE,
    lastSeenSeqNo: 0,
    matchmaking: {
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: 0,
      playersInQueue: 0,
      matchedRoomCode: null,
      matchedRoomId: null,
      matchedMatchId: null,
      queueAttemptId: null,
    },
  };
}

function getStoredAvatarSeed(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return localStorage.getItem("avatarSeed") || undefined;
  } catch {
    return undefined;
  }
}

function persistGuestIdentity(userId: string, username?: string): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem("userId", userId);
    if (username) {
      localStorage.setItem("callsign", username);
    }
  } catch {
    // ignore storage error
  }
}

function startManagedAuthAck(
  socket: NonNullable<SocketState["socket"]>,
  expectedUserId: string,
  get: () => SocketState,
): { ack: Promise<void>; cleanup: () => void } {
  abortAuthWaitForSocket(socket);
  const generation = get().getAuthGeneration();
  const authWaitAbortController = new AbortController();
  authWaitAbortControllers.set(socket, authWaitAbortController);
  let registeredCtrl: AuthWaitTimeoutControl | null = null;
  const ack = waitForAuthAck(
    socket,
    expectedUserId,
    authWaitAbortController.signal,
    {
      shouldIgnoreError: () =>
        shouldIgnoreAuthWaitError(socket, () => get().getAuthGeneration()),
      registerTimeoutControl: (ctrl) => {
        registeredCtrl = ctrl;
        authTimeoutControls.set(socket, ctrl);
      },
    },
  );
  const activeWait: ActiveAuthWait = { generation, promise: ack };
  activeManagedAuthWaits.set(socket, activeWait);
  const cleanup = () => {
    if (registeredCtrl && authTimeoutControls.get(socket) === registeredCtrl) {
      authTimeoutControls.delete(socket);
    }
    if (authWaitAbortControllers.get(socket) === authWaitAbortController) {
      authWaitAbortControllers.delete(socket);
    }
    if (activeManagedAuthWaits.get(socket) === activeWait) {
      activeManagedAuthWaits.delete(socket);
    }
  };
  return { ack, cleanup };
}

export const createAuthSlice: StateCreator<SocketState, [], [], AuthSlice> = (
  set,
  get,
) => {
  let authGeneration = 0;
  let refreshRequestId = 0;
  let inFlightRefresh: {
    generation: number;
    requestId: number;
    promise: Promise<string | null>;
  } | null = null;

  return {
    isAuthenticated: false,
    userId: null,
    username: null,
    accessToken: null,
    userRole: null,

    getAuthGeneration: () => authGeneration,

    refreshAccessToken: () => {
      if (inFlightRefresh && inFlightRefresh.generation === authGeneration) {
        return inFlightRefresh.promise;
      }

      const generation = authGeneration;
      const requestId = ++refreshRequestId;
      const promise = (async (): Promise<string | null> => {
        try {
          const data = await refreshAuthToken();
          if (generation !== authGeneration) {
            return null;
          }

          const isUserSwitch =
            get().userId !== null && get().userId !== data.user.id;
          if (isUserSwitch) {
            get().disconnect();
            clearPendingJoinMatchmakingEpoch();
            clearJoinRoomTrackingState();
            clearCancelledQueueAttempts();
            clearCardCommandState();
            clearTopicVoteState();
          }

          set({
            accessToken: data.accessToken,
            userId: data.user.id,
            username: data.user.username,
            userRole: data.user.role,
            ...(isUserSwitch ? buildUserSwitchResetState() : {}),
          });

          return data.accessToken;
        } catch (error) {
          const isDefinitiveAuthFailure =
            error instanceof ApiError &&
            (error.status === 401 || error.status === 403);
          if (!isDefinitiveAuthFailure) {
            return null;
          }
          if (generation === authGeneration) {
            get().disconnect("auth_failure");
            clearPendingJoinMatchmakingEpoch();
            clearJoinRoomTrackingState();
            clearCancelledQueueAttempts();
            clearCardCommandState();
            clearTopicVoteState();
            clearRequestedSnapshotMatch();
            set({
              accessToken: null,
              isAuthenticated: false,
              userId: null,
              username: null,
              userRole: null,
              ...buildUserSwitchResetState(),
            });
          }
          return null;
        } finally {
          if (inFlightRefresh?.requestId === requestId) {
            inFlightRefresh = null;
          }
        }
      })();

      inFlightRefresh = { generation, requestId, promise };
      return promise;
    },

    updateAuth: async (auth: {
      accessToken: string;
      userId: string;
      username: string;
      userRole: string;
    }): Promise<void> => {
      const generation = ++authGeneration;
      inFlightRefresh = null;
      const isUserSwitch =
        get().userId !== null && get().userId !== auth.userId;
      if (isUserSwitch) {
        // Disconnect and recreate the socket across user identity switches
        // (Alice → Bob) so late events on the prior user's stream cannot bleed
        // into the new user's session.
        get().disconnect();
        clearPendingJoinMatchmakingEpoch();
        clearJoinRoomTrackingState();
        clearCancelledQueueAttempts();
        clearCardCommandState();
        clearTopicVoteState();
      }
      set({
        accessToken: auth.accessToken,
        userId: auth.userId,
        username: auth.username,
        userRole: auth.userRole,
        isAuthenticated: false,
        ...(isUserSwitch ? buildUserSwitchResetState() : {}),
      });

      const socket = get().socket;
      if (!isUserSwitch && socket?.connected) {
        const { ack, cleanup } = startManagedAuthAck(socket, auth.userId, get);

        socket.emit(ClientEvent.AUTHENTICATE, { token: auth.accessToken });
        try {
          await ack;
          if (generation !== authGeneration) {
            throw new AuthSupersededError();
          }
          if (get().socket === socket) {
            set({ isAuthenticated: true });
          }
        } catch (err) {
          if (err instanceof AuthSupersededError) {
            throw err;
          }
          if (generation !== authGeneration) {
            throw new AuthSupersededError();
          }
          if (get().socket === socket) {
            socket.disconnect();
          }
          throw err;
        } finally {
          cleanup();
        }
      } else {
        try {
          await get().connect();
        } catch (err) {
          if (generation !== authGeneration) {
            throw new AuthSupersededError();
          }
          if (err instanceof AuthSupersededError) {
            // This generation is still current, so nothing superseded it:
            // connect() lost the token (e.g. a failed refresh cleared it).
            throw new Error("Authentication required");
          }
          throw err;
        }
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
      }
    },

    authenticate: async (nickname: string): Promise<void> => {
      const generation = ++authGeneration;
      inFlightRefresh = null;
      const avatar = getStoredAvatarSeed();
      let token: string;
      let userId: string;
      let isUserSwitch = false;
      try {
        const data = await loginAsGuest(nickname, avatar);
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
        persistGuestIdentity(data.user.id, data.user.username);

        isUserSwitch = get().userId !== null && get().userId !== data.user.id;
        if (isUserSwitch) {
          get().disconnect();
          clearPendingJoinMatchmakingEpoch();
          clearJoinRoomTrackingState();
          clearCancelledQueueAttempts();
          clearCardCommandState();
          clearTopicVoteState();
        }
        set({
          accessToken: data.accessToken,
          userId: data.user.id,
          username: data.user.username,
          userRole: data.user.role,
          isAuthenticated: false,
          ...(isUserSwitch ? buildUserSwitchResetState() : {}),
        });
        token = data.accessToken;
        userId = data.user.id;
      } catch (err) {
        if (err instanceof AuthSupersededError) {
          throw err;
        }
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
        const message =
          err instanceof Error ? err.message : "Failed to authenticate";
        set({ error: message });
        console.error("❌ Authentication error:", err);
        throw err instanceof Error ? err : new Error(message);
      }

      if (isUserSwitch || !get().socket?.connected) {
        try {
          await get().connect();
        } catch (err) {
          if (generation !== authGeneration) {
            throw new AuthSupersededError();
          }
          if (err instanceof AuthSupersededError) {
            throw new Error("Authentication required");
          }
          throw err;
        }
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
        return;
      }

      const socket = requireSocket(get().socket);

      const { ack, cleanup } = startManagedAuthAck(socket, userId, get);

      emitIfConnected(socket, ClientEvent.AUTHENTICATE, {
        token,
      });

      try {
        await ack;
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
        if (get().socket === socket) {
          set({ isAuthenticated: true });
        }
      } catch (err) {
        if (err instanceof AuthSupersededError) {
          throw err;
        }
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
        if (get().socket === socket) {
          socket.disconnect();
        }
        throw err;
      } finally {
        cleanup();
      }
    },
  };
};
