import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientEvent } from "@arena/shared";
import { createAuthSlice } from "./auth.slice";
import type { SocketState } from "../socket-store.types";

const apiFetchMock = vi.hoisted(() => vi.fn());
const waitForAuthAckMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("../socket-store.helpers", () => ({
  requireSocket: (socket: unknown) => {
    if (!socket) {
      throw new Error("Socket not initialized");
    }
    return socket;
  },
  waitForAuthAck: waitForAuthAckMock,
  emitIfConnected: (
    socket: { connected?: boolean; emit: (e: string, p: unknown) => void },
    event: string,
    payload: unknown,
  ) => {
    if (socket?.connected) {
      socket.emit(event, payload);
    }
  },
}));

describe("auth.slice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  function setupAuthStore() {
    const socket = {
      connected: true,
      emit: vi.fn(),
      disconnect: vi.fn(),
    };
    let state = {
      socket,
      connect: vi.fn(),
    } as unknown as SocketState;

    const set = (
      partial:
        | Partial<SocketState>
        | ((prev: SocketState) => Partial<SocketState>),
    ) => {
      const next = typeof partial === "function" ? partial(state) : partial;
      state = { ...state, ...next };
    };
    const get = () => state;

    const slice = createAuthSlice(set as never, get as never, {} as never);
    state = { ...state, ...slice };

    return { socket, getState: get };
  }

  it("sends legacy guestSecret to migrate to HttpOnly cookie and persists callsign without persisting new secret", async () => {
    const { socket, getState } = setupAuthStore();

    localStorage.setItem("avatarSeed", "jellyfrog");
    localStorage.setItem("guestSecret:Hero", "legacy-secret");

    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        accessToken: "access-jwt-123",
        guestSecret: "new-secret-must-not-be-persisted",
        user: {
          id: "user-1",
          username: "Hero",
          role: "GUEST",
        },
      }),
    });
    waitForAuthAckMock.mockResolvedValue(undefined);

    await getState().authenticate("Hero");

    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/v1/auth/guest",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          username: "Hero",
          avatar: "jellyfrog",
          guestSecret: "legacy-secret",
        }),
      }),
    );

    expect(localStorage.getItem("userId")).toBe("user-1");
    expect(localStorage.getItem("callsign")).toBe("Hero");
    expect(localStorage.getItem("guestSecret:Hero")).toBe("legacy-secret");

    expect(getState().accessToken).toBe("access-jwt-123");
    expect(getState().userId).toBe("user-1");
    expect(getState().username).toBe("Hero");
    expect(getState().userRole).toBe("GUEST");

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "access-jwt-123",
    });
  });

  it("authenticates guest via HttpOnly cookie only when no legacy guestSecret exists", async () => {
    const { socket, getState } = setupAuthStore();

    localStorage.setItem("avatarSeed", "jellyfrog");

    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        accessToken: "access-jwt-456",
        guestSecret: "ignored-secret",
        user: {
          id: "user-2",
          username: "Hero",
          role: "GUEST",
        },
      }),
    });
    waitForAuthAckMock.mockResolvedValue(undefined);

    await getState().authenticate("Hero");

    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/v1/auth/guest",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          username: "Hero",
          avatar: "jellyfrog",
        }),
      }),
    );

    const requestBody = JSON.parse(
      (apiFetchMock.mock.calls[0]?.[1] as RequestInit).body as string,
    ) as Record<string, unknown>;
    expect(requestBody).not.toHaveProperty("guestSecret");

    expect(localStorage.getItem("userId")).toBe("user-2");
    expect(localStorage.getItem("callsign")).toBe("Hero");
    expect(localStorage.getItem("guestSecret:Hero")).toBeNull();

    expect(getState().accessToken).toBe("access-jwt-456");
    expect(getState().userId).toBe("user-2");
    expect(getState().username).toBe("Hero");
    expect(getState().userRole).toBe("GUEST");

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "access-jwt-456",
    });
  });
});
