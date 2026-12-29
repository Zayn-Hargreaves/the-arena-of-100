import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientEvent } from "@arena/shared";
import { AuthSupersededError, createAuthSlice } from "./auth.slice";
import type { SocketState } from "../socket-store.types";

const apiFetchMock = vi.hoisted(() => vi.fn());
const waitForAuthAckMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
  apiFetch: apiFetchMock,
}));

vi.mock("../socket-store.helpers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../socket-store.helpers")>();
  return {
    ...actual,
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
  };
});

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
    const disconnect = vi.fn(() => {
      socket.disconnect();
      state = { ...state, socket: null, isAuthenticated: false };
    });
    let state = {
      socket,
      connect: vi.fn(),
      disconnect,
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

    return { socket, getState: get, setState: set };
  }

  it("authenticates guest via HttpOnly cookie without sending guestSecret in body", async () => {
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

  it("ignores a stale refresh failure after updateAuth starts a newer session", async () => {
    const { getState } = setupAuthStore();

    let rejectRefresh!: (reason?: unknown) => void;
    apiFetchMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectRefresh = reject;
      }),
    );
    waitForAuthAckMock.mockResolvedValueOnce(undefined);

    const refreshPromise = getState().refreshAccessToken();

    await getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    rejectRefresh(new Error("Request timed out"));
    const refreshedToken = await refreshPromise;

    expect(refreshedToken).toBeNull();
    expect(getState().accessToken).toBe("admin-jwt");
    expect(getState().userId).toBe("admin-1");
    expect(getState().username).toBe("admin");
    expect(getState().userRole).toBe("ADMIN");
    expect(getState().isAuthenticated).toBe(true);
  });

  it("ignores a stale refresh success after updateAuth starts a newer session", async () => {
    const { getState } = setupAuthStore();

    let resolveRefresh!: (value: Response) => void;
    apiFetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    waitForAuthAckMock.mockResolvedValueOnce(undefined);

    const refreshPromise = getState().refreshAccessToken();

    await getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    resolveRefresh({
      ok: true,
      json: async () => ({
        accessToken: "stale-jwt",
        user: {
          id: "guest-1",
          username: "OldGuest",
          role: "GUEST",
        },
      }),
    } as Response);
    const refreshedToken = await refreshPromise;

    expect(refreshedToken).toBeNull();
    expect(getState().accessToken).toBe("admin-jwt");
    expect(getState().userId).toBe("admin-1");
    expect(getState().username).toBe("admin");
    expect(getState().userRole).toBe("ADMIN");
    expect(getState().isAuthenticated).toBe(true);
  });

  it("coalesces concurrent refreshAccessToken calls in the same session so all callers get the token", async () => {
    const { getState } = setupAuthStore();

    let resolveRefresh!: (value: Response) => void;
    apiFetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefresh = resolve;
      }),
    );

    const firstRefresh = getState().refreshAccessToken();
    const secondRefresh = getState().refreshAccessToken();

    expect(secondRefresh).toBe(firstRefresh);
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    resolveRefresh({
      ok: true,
      json: async () => ({
        accessToken: "shared-jwt",
        user: {
          id: "guest-1",
          username: "PlayerOne",
          role: "GUEST",
        },
      }),
    } as Response);

    const [firstToken, secondToken] = await Promise.all([
      firstRefresh,
      secondRefresh,
    ]);

    expect(firstToken).toBe("shared-jwt");
    expect(secondToken).toBe("shared-jwt");
    expect(getState().accessToken).toBe("shared-jwt");
  });

  it("does not reuse an in-flight refresh promise after updateAuth starts a new session", async () => {
    const { getState } = setupAuthStore();

    let resolveFirst!: (value: Response) => void;
    let resolveSecond!: (value: Response) => void;
    apiFetchMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
      );
    waitForAuthAckMock.mockResolvedValueOnce(undefined);

    const firstRefresh = getState().refreshAccessToken();

    await getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    const secondRefresh = getState().refreshAccessToken();
    expect(secondRefresh).not.toBe(firstRefresh);
    expect(apiFetchMock).toHaveBeenCalledTimes(2);

    resolveFirst({
      ok: true,
      json: async () => ({
        accessToken: "stale-jwt",
        user: { id: "guest-1", username: "OldGuest", role: "GUEST" },
      }),
    } as Response);
    resolveSecond({
      ok: true,
      json: async () => ({
        accessToken: "fresh-admin-jwt",
        user: { id: "admin-1", username: "admin", role: "ADMIN" },
      }),
    } as Response);

    expect(await firstRefresh).toBeNull();
    expect(await secondRefresh).toBe("fresh-admin-jwt");
    expect(getState().accessToken).toBe("fresh-admin-jwt");
  });

  it("rejects with AuthSupersededError when updateAuth replaces the session while authenticate is awaiting guest login", async () => {
    const { getState } = setupAuthStore();

    let resolveGuestLogin!: (value: Response) => void;
    apiFetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveGuestLogin = resolve;
      }),
    );
    waitForAuthAckMock.mockResolvedValueOnce(undefined);

    const guestAuthPromise = getState().authenticate("OldGuest");

    await getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    resolveGuestLogin({
      ok: true,
      json: async () => ({
        accessToken: "guest-jwt",
        user: { id: "guest-1", username: "OldGuest", role: "GUEST" },
      }),
    } as Response);

    await expect(guestAuthPromise).rejects.toBeInstanceOf(AuthSupersededError);
    expect(getState().accessToken).toBe("admin-jwt");
    expect(getState().userId).toBe("admin-1");
    expect(getState().userRole).toBe("ADMIN");
    expect(getState().isAuthenticated).toBe(true);
  });

  it("rejects with AuthSupersededError when guest login rejects after updateAuth replaced the session", async () => {
    const { getState } = setupAuthStore();

    let rejectGuestLogin!: (err: Error) => void;
    apiFetchMock.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectGuestLogin = reject;
      }),
    );
    waitForAuthAckMock.mockResolvedValueOnce(undefined);

    const guestAuthPromise = getState().authenticate("OldGuest");

    await getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    rejectGuestLogin(new Error("Network error"));

    await expect(guestAuthPromise).rejects.toBeInstanceOf(AuthSupersededError);
    expect(getState().accessToken).toBe("admin-jwt");
    expect(getState().error).toBeUndefined();
  });

  it("rejects with AuthSupersededError when auth ACK rejects after updateAuth replaced the session", async () => {
    const { getState, socket } = setupAuthStore();

    let rejectGuestAck!: (err: Error) => void;
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        accessToken: "guest-jwt",
        user: { id: "guest-1", username: "OldGuest", role: "GUEST" },
      }),
    } as Response);
    waitForAuthAckMock
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectGuestAck = reject;
        }),
      )
      .mockResolvedValueOnce(undefined);

    const guestAuthPromise = getState().authenticate("OldGuest");
    await vi.waitFor(() => expect(waitForAuthAckMock).toHaveBeenCalledTimes(1));

    await getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    rejectGuestAck(new Error("Authentication timed out"));

    await expect(guestAuthPromise).rejects.toBeInstanceOf(AuthSupersededError);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(getState().connect).toHaveBeenCalledTimes(1);
    expect(getState().accessToken).toBe("admin-jwt");
  });

  it("rejects with AuthSupersededError when updateAuth is superseded while awaiting connect()", async () => {
    let resolveConnect!: () => void;
    const sharedConnectPromise = new Promise<void>((resolve) => {
      resolveConnect = resolve;
    });
    const connectMock = vi.fn(() => sharedConnectPromise);
    const { getState, socket } = setupAuthStore();
    socket.connected = false;
    getState().connect = connectMock;

    const firstUpdate = getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    const secondUpdate = getState().updateAuth({
      accessToken: "user-jwt",
      userId: "user-2",
      username: "PlayerTwo",
      userRole: "GUEST",
    });

    resolveConnect();

    await expect(firstUpdate).rejects.toBeInstanceOf(AuthSupersededError);
    await expect(secondUpdate).resolves.toBeUndefined();
    expect(getState().accessToken).toBe("user-jwt");
    expect(getState().userId).toBe("user-2");
  });

  it("rejects with AuthSupersededError when updateAuth is superseded while awaiting auth ACK", async () => {
    let resolveFirstAck!: () => void;
    waitForAuthAckMock
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveFirstAck = resolve;
        }),
      )
      .mockResolvedValueOnce(undefined);
    const { getState, socket } = setupAuthStore();

    const firstUpdate = getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    const secondUpdate = getState().updateAuth({
      accessToken: "user-jwt",
      userId: "user-2",
      username: "PlayerTwo",
      userRole: "GUEST",
    });

    resolveFirstAck();

    await expect(firstUpdate).rejects.toBeInstanceOf(AuthSupersededError);
    await expect(secondUpdate).resolves.toBeUndefined();
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(getState().connect).toHaveBeenCalledTimes(1);
    expect(getState().accessToken).toBe("user-jwt");
    expect(getState().userId).toBe("user-2");
  });

  it("clears previous user room, match, and matchmaking state when authenticate switches user", async () => {
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        accessToken: "bob-jwt",
        user: {
          id: "bob",
          username: "Bob",
          role: "GUEST",
        },
      }),
    });
    waitForAuthAckMock.mockResolvedValueOnce(undefined);
    const { getState, setState, socket } = setupAuthStore();
    setState({
      userId: "alice",
      username: "Alice",
      accessToken: "alice-jwt",
      isAuthenticated: true,
      room: {
        id: "room-alice",
        code: "ALICE1",
      } as unknown as SocketState["room"],
      match: { id: "match-alice" } as unknown as SocketState["match"],
      lastSeenSeqNo: 12,
      matchmaking: {
        isQueued: true,
        queuedAt: 1000,
        elapsedSeconds: 4,
        estimatedWaitSeconds: 15,
        playersInQueue: 6,
        matchedRoomCode: "ALICE1",
        matchedRoomId: "room-alice",
        matchedMatchId: "match-alice",
      },
    });

    await getState().authenticate("Bob");

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(getState().connect).toHaveBeenCalledTimes(1);
    expect(getState().userId).toBe("bob");
    expect(getState().room).toBeNull();
    expect(getState().match).toBeNull();
    expect(getState().lastSeenSeqNo).toBe(0);
    expect(getState().matchmaking).toEqual({
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: 0,
      playersInQueue: 0,
      matchedRoomCode: null,
      matchedRoomId: null,
      matchedMatchId: null,
      queueAttemptId: null,
    });
  });

  it("resets isAuthenticated to false before connect and rejects with AuthSupersededError if superseded before connect resolves", async () => {
    let resolveGuestConnect!: () => void;
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        accessToken: "bob-jwt",
        user: {
          id: "bob",
          username: "Bob",
          role: "GUEST",
        },
      }),
    });

    const { socket, getState, setState } = setupAuthStore();
    vi.mocked(getState().connect)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveGuestConnect = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    setState({
      userId: "alice",
      username: "Alice",
      accessToken: "alice-jwt",
      isAuthenticated: true,
    });

    const guestAuthPromise = getState().authenticate("Bob");
    await vi.waitFor(() => expect(getState().connect).toHaveBeenCalledTimes(1));

    // Must drop isAuthenticated and disconnect Alice's socket on user switch.
    expect(getState().isAuthenticated).toBe(false);
    expect(getState().userId).toBe("bob");
    expect(socket.disconnect).toHaveBeenCalledTimes(1);

    // Another session supersedes before Bob's connect resolves.
    const adminUpdatePromise = getState().updateAuth({
      accessToken: "admin-jwt",
      userId: "admin-1",
      username: "admin",
      userRole: "ADMIN",
    });

    resolveGuestConnect();

    await expect(guestAuthPromise).rejects.toBeInstanceOf(AuthSupersededError);
    await expect(adminUpdatePromise).resolves.toBeUndefined();
    expect(getState().connect).toHaveBeenCalledTimes(2);
    expect(getState().userId).toBe("admin-1");
  });

  it("disconnects and resets room/match state when refreshAccessToken switches userId", async () => {
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        accessToken: "bob-jwt",
        user: {
          id: "bob",
          username: "Bob",
          role: "GUEST",
        },
      }),
    } as Response);

    const { socket, getState, setState } = setupAuthStore();
    setState({
      userId: "alice",
      username: "Alice",
      accessToken: "alice-jwt",
      isAuthenticated: true,
      room: {
        id: "room-a",
        code: "ROOMA",
      } as SocketState["room"],
      match: {
        id: "match-a",
      } as SocketState["match"],
      lastSeenSeqNo: 7,
    });

    const token = await getState().refreshAccessToken();

    expect(token).toBe("bob-jwt");
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(getState().userId).toBe("bob");
    expect(getState().accessToken).toBe("bob-jwt");
    expect(getState().isAuthenticated).toBe(false);
    expect(getState().room).toBeNull();
    expect(getState().match).toBeNull();
    expect(getState().lastSeenSeqNo).toBe(0);
  });

  it("treats TimeoutError during refreshAuthToken body read as transient without clearing auth or disconnecting", async () => {
    vi.useFakeTimers();
    try {
      apiFetchMock.mockImplementationOnce(
        (_input: unknown, init?: RequestInit) =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: vi.fn().mockImplementation(
              () =>
                new Promise((_resolve, reject) => {
                  init?.signal?.addEventListener(
                    "abort",
                    () =>
                      reject(
                        Object.assign(new Error("aborted"), {
                          name: "AbortError",
                        }),
                      ),
                    { once: true },
                  );
                }),
            ),
          } as unknown as Response),
      );

      const { socket, getState, setState } = setupAuthStore();
      setState({
        userId: "alice",
        username: "Alice",
        accessToken: "alice-jwt",
        userRole: "GUEST",
        isAuthenticated: true,
      });

      const refreshPromise = getState().refreshAccessToken();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(refreshPromise).resolves.toBeNull();

      expect(getState().userId).toBe("alice");
      expect(getState().accessToken).toBe("alice-jwt");
      expect(getState().isAuthenticated).toBe(true);
      expect(socket.disconnect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("disconnects and clears Alice's room and match state on non-timeout refresh failure before updateAuth(Bob)", async () => {
    apiFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: vi.fn().mockResolvedValueOnce({ message: "Unauthorized" }),
    } as unknown as Response);
    waitForAuthAckMock.mockResolvedValueOnce(undefined);

    const { socket, getState, setState } = setupAuthStore();
    setState({
      userId: "alice",
      username: "Alice",
      accessToken: "alice-jwt",
      isAuthenticated: true,
      room: { id: "room-a", code: "ROOMA" } as SocketState["room"],
      match: { id: "match-a" } as SocketState["match"],
      lastSeenSeqNo: 9,
    });

    await expect(getState().refreshAccessToken()).resolves.toBeNull();
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(getState().room).toBeNull();
    expect(getState().match).toBeNull();
    expect(getState().lastSeenSeqNo).toBe(0);

    await getState().updateAuth({
      accessToken: "bob-jwt",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    expect(getState().userId).toBe("bob");
    expect(getState().room).toBeNull();
    expect(getState().match).toBeNull();
  });

  it("keeps current session, socket, room, and match on transient HTTP 503 and network errors during refresh", async () => {
    const { socket, getState, setState } = setupAuthStore();
    setState({
      userId: "alice",
      username: "Alice",
      accessToken: "alice-jwt",
      userRole: "GUEST",
      isAuthenticated: true,
      room: { id: "room-a", code: "ROOMA" } as SocketState["room"],
      match: { id: "match-a" } as SocketState["match"],
      lastSeenSeqNo: 7,
    });

    apiFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: vi.fn().mockResolvedValueOnce({ message: "Service Unavailable" }),
    } as unknown as Response);
    await expect(getState().refreshAccessToken()).resolves.toBeNull();

    apiFetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(getState().refreshAccessToken()).resolves.toBeNull();

    expect(getState().userId).toBe("alice");
    expect(getState().accessToken).toBe("alice-jwt");
    expect(getState().isAuthenticated).toBe(true);
    expect(getState().room?.id).toBe("room-a");
    expect(getState().match?.id).toBe("match-a");
    expect(getState().lastSeenSeqNo).toBe(7);
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it("authenticates and calls connect() when socket is null", async () => {
    const { getState, setState } = setupAuthStore();
    const connectMock = vi.fn().mockResolvedValue(undefined);
    setState({ socket: null, connect: connectMock });

    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        accessToken: "access-jwt-null-socket",
        user: {
          id: "user-null",
          username: "Hero",
          role: "GUEST",
        },
      }),
    } as unknown as Response);

    await expect(getState().authenticate("Hero")).resolves.toBeUndefined();
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(getState().userId).toBe("user-null");
    expect(getState().accessToken).toBe("access-jwt-null-socket");
  });
});
