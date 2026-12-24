import type { StateCreator } from "zustand";
import { ClientEvent } from "@arena/shared";
import { apiFetch } from "@/lib/api";
import { parseErrorPayload } from "@/lib/api-client";
import type { AuthResponse, SocketState } from "../socket-store.types";
import {
  emitIfConnected,
  requireSocket,
  waitForAuthAck,
} from "../socket-store.helpers";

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
}

function getStoredLegacyGuestSecret(nickname: string): string | undefined {
  if (typeof window === "undefined") return undefined;
  const trimmedNickname = nickname.trim();
  if (!trimmedNickname) return undefined;
  try {
    const stored = localStorage
      .getItem(`guestSecret:${trimmedNickname}`)
      ?.trim();
    if (!stored || stored.length > 128) return undefined;
    return stored;
  } catch {
    return undefined;
  }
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

async function extractAuthErrorMessage(response: Response): Promise<string> {
  try {
    const errorData = await response.json();
    const parsed = parseErrorPayload(errorData);
    if (parsed) {
      return parsed;
    }
  } catch {
    // Ignore JSON parse failure
  }
  return "Authentication failed";
}

async function requestGuestLogin(
  nickname: string,
  avatar?: string,
  guestSecret?: string,
): Promise<AuthResponse> {
  const response = await apiFetch("/api/v1/auth/guest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: nickname,
      avatar,
      guestSecret,
    }),
  });

  if (!response.ok) {
    const errorMessage = await extractAuthErrorMessage(response);
    throw new Error(errorMessage);
  }

  const raw = (await response.json()) as {
    data?: AuthResponse;
  } & AuthResponse;
  const data = raw.data || raw;

  if (!data.user) {
    throw new Error("Invalid authentication response");
  }

  return data;
}

export const createAuthSlice: StateCreator<SocketState, [], [], AuthSlice> = (
  set,
  get,
) => ({
  isAuthenticated: false,
  userId: null,
  username: null,
  accessToken: null,
  userRole: null,

  refreshAccessToken: async () => {
    try {
      const response = await apiFetch("/api/v1/auth/refresh", {
        method: "POST",
      });

      if (!response.ok) {
        set({
          accessToken: null,
          isAuthenticated: false,
          userId: null,
          username: null,
          userRole: null,
        });
        return null;
      }

      const raw = (await response.json()) as {
        data?: AuthResponse;
      } & AuthResponse;
      const data = raw.data || raw;

      if (!data.user) {
        throw new Error("Invalid authentication response");
      }

      set({
        accessToken: data.accessToken,
        userId: data.user.id,
        username: data.user.username,
        userRole: data.user.role,
      });

      return data.accessToken;
    } catch {
      set({
        accessToken: null,
        isAuthenticated: false,
        userId: null,
        username: null,
        userRole: null,
      });
      return null;
    }
  },

  updateAuth: async (auth: {
    accessToken: string;
    userId: string;
    username: string;
    userRole: string;
  }): Promise<void> => {
    set({
      accessToken: auth.accessToken,
      userId: auth.userId,
      username: auth.username,
      userRole: auth.userRole,
      isAuthenticated: false,
    });

    const socket = get().socket;
    if (socket?.connected) {
      const ack = waitForAuthAck(socket);

      socket.emit(ClientEvent.AUTHENTICATE, { token: auth.accessToken });
      try {
        await ack;
        if (get().socket === socket) {
          set({ isAuthenticated: true });
        }
      } catch (err) {
        if (get().socket === socket) {
          socket.disconnect();
        }
        throw err;
      }
    } else {
      await get().connect();
    }
  },

  authenticate: async (nickname: string): Promise<void> => {
    requireSocket(get().socket);

    const avatar = getStoredAvatarSeed();
    const legacyGuestSecret = getStoredLegacyGuestSecret(nickname);
    let token: string;
    try {
      const data = await requestGuestLogin(nickname, avatar, legacyGuestSecret);
      persistGuestIdentity(data.user.id, data.user.username);

      set({
        accessToken: data.accessToken,
        userId: data.user.id,
        username: data.user.username,
        userRole: data.user.role,
      });
      token = data.accessToken;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to authenticate";
      set({ error: message });
      console.error("❌ Authentication error:", err);
      throw err instanceof Error ? err : new Error(message);
    }

    const socket = requireSocket(get().socket);

    const ack = waitForAuthAck(socket);

    emitIfConnected(socket, ClientEvent.AUTHENTICATE, {
      token,
    });

    try {
      await ack;
    } catch (err) {
      if (get().socket === socket) {
        socket.disconnect();
      }
      throw err;
    }
  },
});
