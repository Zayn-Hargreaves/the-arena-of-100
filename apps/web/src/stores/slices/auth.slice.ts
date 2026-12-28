import type { StateCreator } from "zustand";
import { ClientEvent } from "@arena/shared";
import { loginAsGuest, refreshAuthToken } from "@/lib/api/auth";
import type { SocketState } from "../socket-store.types";
import {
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

          set({
            accessToken: data.accessToken,
            userId: data.user.id,
            username: data.user.username,
            userRole: data.user.role,
          });

          return data.accessToken;
        } catch {
          if (generation === authGeneration) {
            set({
              accessToken: null,
              isAuthenticated: false,
              userId: null,
              username: null,
              userRole: null,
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
      set({
        accessToken: auth.accessToken,
        userId: auth.userId,
        username: auth.username,
        userRole: auth.userRole,
        isAuthenticated: false,
      });

      const socket = get().socket;
      if (socket?.connected) {
        const ack = waitForAuthAck(socket, auth.userId);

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
        }
      } else {
        try {
          await get().connect();
        } catch (err) {
          if (generation !== authGeneration) {
            throw new AuthSupersededError();
          }
          throw err;
        }
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
      }
    },

    authenticate: async (nickname: string): Promise<void> => {
      requireSocket(get().socket);

      const generation = ++authGeneration;
      inFlightRefresh = null;
      const avatar = getStoredAvatarSeed();
      let token: string;
      let userId: string;
      try {
        const data = await loginAsGuest(nickname, avatar);
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
        persistGuestIdentity(data.user.id, data.user.username);

        set({
          accessToken: data.accessToken,
          userId: data.user.id,
          username: data.user.username,
          userRole: data.user.role,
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

      const socket = requireSocket(get().socket);

      const ack = waitForAuthAck(socket, userId);

      emitIfConnected(socket, ClientEvent.AUTHENTICATE, {
        token,
      });

      try {
        await ack;
      } catch (err) {
        if (generation !== authGeneration) {
          throw new AuthSupersededError();
        }
        if (get().socket === socket) {
          socket.disconnect();
        }
        throw err;
      }
    },
  };
};
