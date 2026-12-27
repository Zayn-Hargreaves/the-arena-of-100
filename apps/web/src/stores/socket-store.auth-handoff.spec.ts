import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { ClientEvent, ServerEvent } from "@arena/shared";
import { createConnectionSlice } from "./slices/connection.slice";
import { createAuthSlice } from "./slices/auth.slice";
import { createRoomSlice } from "./slices/room.slice";
import { createMatchSlice } from "./slices/match.slice";
import { createCardSlice } from "./slices/card.slice";
import type { SocketState } from "./socket-store.types";
import { AUTH_TIMEOUT_MS } from "./socket-store.helpers";

type Listener = (...args: unknown[]) => void;

const ioState = vi.hoisted(() => ({
  nextSocket: null as ReturnType<typeof createFakeSocket> | null,
}));

function createFakeSocket() {
  const listeners = new Map<string, Set<Listener>>();
  const socket = {
    connected: true,
    on: vi.fn((event: string, fn: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return socket;
    }),
    off: vi.fn((event: string, fn: Listener) => {
      listeners.get(event)?.delete(fn);
      return socket;
    }),
    emit: vi.fn(),
    disconnect: vi.fn(() => {
      socket.connected = false;
    }),
    removeAllListeners: vi.fn(() => listeners.clear()),
    trigger(event: string, payload?: unknown) {
      listeners.get(event)?.forEach((fn) => fn(payload));
    },
  };
  return socket;
}

vi.mock("socket.io-client", () => ({
  io: vi.fn(() => ioState.nextSocket),
}));

describe("connect() and updateAuth() real combined slices handoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ioState.nextSocket = createFakeSocket();
  });

  afterEach(() => {
    vi.useRealTimers();
    ioState.nextSocket?.removeAllListeners();
    ioState.nextSocket = null;
  });

  it("keeps the socket alive after Bob's AUTHENTICATED ACK succeeds and Alice's pending waitForAuthAck times out", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    store.setState({
      accessToken: "alice-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "alice-token",
    });

    // Bob supersedes Alice while Alice's real waitForAuthAck is still pending.
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "ADMIN",
    });

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "bob-token",
    });

    // Bob's AUTHENTICATED event arrives and succeeds.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await bobAuthPromise;

    expect(store.getState().socket).toBe(socket);
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().userId).toBe("bob");

    // Advance past Alice's real AUTH_TIMEOUT_MS waitForAuthAck timer.
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
    await connectPromise;

    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(socket);
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().userId).toBe("bob");
    expect(store.getState().heartbeatInterval).not.toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });
});
