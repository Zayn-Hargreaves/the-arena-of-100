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

  it("authenticates guest via HttpOnly cookie without sending or persisting guestSecret or callsign", async () => {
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

    localStorage.setItem("avatarSeed", "jellyfrog");
    localStorage.setItem("guestSecret:Hero", "stale-secret");

    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        accessToken: "access-jwt-123",
        user: {
          id: "user-1",
          username: "Hero",
          role: "GUEST",
        },
      }),
    });
    waitForAuthAckMock.mockResolvedValue(undefined);

    await state.authenticate("Hero");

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

    expect(localStorage.getItem("userId")).toBe("user-1");
    expect(localStorage.getItem("callsign")).toBeNull();
    expect(localStorage.getItem("guestSecret:Hero")).toBe("stale-secret");

    expect(state.accessToken).toBe("access-jwt-123");
    expect(state.userId).toBe("user-1");
    expect(state.username).toBe("Hero");
    expect(state.userRole).toBe("GUEST");

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "access-jwt-123",
    });
  });
});
