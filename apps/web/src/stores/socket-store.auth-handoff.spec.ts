import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { ClientEvent, ErrorCode, ServerEvent } from "@arena/shared";
import { createConnectionSlice } from "./slices/connection.slice";
import { AuthSupersededError, createAuthSlice } from "./slices/auth.slice";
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

  it("rejects connect() and updateAuth() when the server emits INVALID_TOKEN before auth ACK", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    const socket = ioState.nextSocket!;
    const updatePromise = store.getState().updateAuth({
      accessToken: "bad-admin-token",
      userId: "admin-1",
      username: "Admin",
      userRole: "ADMIN",
    });
    await Promise.resolve();

    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Invalid token",
    });

    await expect(updatePromise).rejects.toThrow("Invalid token");
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().accessToken).toBeNull();
  });

  it("clears previous user's room/match state on user switch and ignores ROOM_JOINED/SNAPSHOT after stale AUTHENTICATED", async () => {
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
      room: {
        id: "room-alice-prev",
        code: "ALICE0",
        hostId: "alice",
        roomType: "CUSTOM",
        status: "IN_GAME",
        maxPlayers: 100,
        currentMatchId: "match-alice-prev",
        countdownEndsAt: null,
        players: [],
      } as unknown as SocketState["room"],
      match: {
        id: "match-alice-prev",
        roomId: "room-alice-prev",
        status: "ROUND_ACTIVE",
        roundNo: 1,
        players: [],
      } as unknown as SocketState["match"],
      lastSeenSeqNo: 7,
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().lastSeenSeqNo).toBe(0);

    // Stale events for Alice arrive after Bob replaced Alice in store.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-alice",
      code: "ALICE1",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-alice",
      status: "ROUND_ACTIVE",
      seqNo: 5,
      players: [],
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().lastSeenSeqNo).toBe(0);
    expect(store.getState().userId).toBe("bob");

    // Bob's AUTHENTICATED arrives and completes normally.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await Promise.all([connectPromise, bobAuthPromise]);

    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().userId).toBe("bob");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears pendingAnswer and matchmaking queue state when connect() replaces a connected unauthenticated socket", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    const oldSocket = ioState.nextSocket!;
    store.setState({
      accessToken: "alice-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });
    const initialConnect = store.getState().connect();
    await Promise.resolve();
    oldSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await initialConnect;

    store.setState({
      isConnected: true,
      isAuthenticated: true,
      pendingAnswer: {
        matchId: "m1",
        roundNo: 1,
        answer: "A",
        submissionId: "sub-1",
      },
      matchmaking: {
        isQueued: true,
        queuedAt: 123456,
        elapsedSeconds: 12,
        estimatedWaitSeconds: 30,
        playersInQueue: 8,
        matchedRoomCode: null,
        matchedRoomId: null,
        matchedMatchId: null,
      },
    });

    // updateAuth marks isAuthenticated=false while keeping oldSocket connected.
    const updatePromise = store.getState().updateAuth({
      accessToken: "alice-token-2",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });

    // connect() replaces oldSocket (removeAllListeners + disconnect).
    const replacementSocket = createFakeSocket();
    ioState.nextSocket = replacementSocket;
    const reconnectPromise = store.getState().connect();
    await Promise.resolve();

    expect(oldSocket.removeAllListeners).toHaveBeenCalled();
    expect(oldSocket.disconnect).toHaveBeenCalled();
    expect(store.getState().pendingAnswer).toBeNull();
    expect(store.getState().matchmaking.isQueued).toBe(false);
    expect(store.getState().matchmaking.queuedAt).toBeNull();
    expect(store.getState().matchmaking.elapsedSeconds).toBe(0);
    expect(store.getState().matchmaking.estimatedWaitSeconds).toBe(0);
    expect(store.getState().matchmaking.playersInQueue).toBe(0);

    // Finish replacementSocket's auth ACK; oldSocket's removed ACK listener times out.
    replacementSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await reconnectPromise;
    const settled = expect(updatePromise).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
    await settled;

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("rejects updateAuth() when INVALID_TOKEN clears socket during a superseded connect() attempt", async () => {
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
    const aliceConnectPromise = store.getState().connect();
    await Promise.resolve();

    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Invalid token",
    });

    await expect(aliceConnectPromise).rejects.toThrow("Invalid token");
    await expect(bobAuthPromise).rejects.toThrow("Invalid token");
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);
  });

  it("resets matchmaking state on user switch and ignores late ROOM_TERMINATED from the previous user's room", async () => {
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
      matchmaking: {
        isQueued: true,
        queuedAt: 1000,
        elapsedSeconds: 5,
        estimatedWaitSeconds: 20,
        playersInQueue: 4,
        matchedRoomCode: "ALICE1",
        matchedRoomId: "room-alice",
        matchedMatchId: "match-alice",
      },
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    expect(store.getState().matchmaking).toEqual({
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: 0,
      playersInQueue: 0,
      matchedRoomCode: null,
      matchedRoomId: null,
      matchedMatchId: null,
    });

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-alice",
      reason: "EXPIRED",
      message: "Room closed",
    });
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().roomTerminationMessage).toBeNull();

    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await Promise.all([connectPromise, bobAuthPromise]);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not drop Bob's ROOM_JOINED, SNAPSHOT, or ROOM_TERMINATED when Alice's stale AUTHENTICATED arrives after Bob's ACK", async () => {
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

    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    // Bob's AUTHENTICATED completes first on the reused socket.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    // Alice's stale AUTHENTICATED arrives afterwards (out of order).
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    // Bob's restore and lifecycle events must still be processed.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-bob",
      code: "BOB123",
      hostId: "bob",
      roomType: "CUSTOM",
      roomStatus: "IN_GAME",
      maxPlayers: 100,
      currentMatchId: "match-bob",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-bob",
      status: "ROUND_ACTIVE",
      seqNo: 3,
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-bob");
    expect(store.getState().match?.id).toBe("match-bob");

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-bob",
      reason: "EXPIRED",
      message: "Bob room closed",
    });
    expect(store.getState().roomTerminated).toBe(true);

    // Finish connectPromise's pending waitForAuthAck timer for Alice.
    await expect(bobAuthPromise).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
    await expect(connectPromise).resolves.toBeUndefined();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("rejects connect() with AuthSupersededError without disconnecting socket when stale refresh ends while a newer auth flow has no token yet", async () => {
    let resolveRefresh!: (token: string | null) => void;
    let authGen = 1;
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
      refreshAccessToken: () =>
        new Promise<string | null>((resolve) => {
          resolveRefresh = resolve;
        }),
      getAuthGeneration: () => authGen,
    }));

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    // A newer auth flow (e.g. Daily guest login) bumps authGeneration before
    // producing a token, then the old refresh settles with null.
    authGen = 2;
    resolveRefresh(null);

    await expect(connectPromise).rejects.toBeInstanceOf(AuthSupersededError);
    expect(store.getState().socket).toBe(socket);
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it("ignores in-flight ROOM_JOINED and SNAPSHOT from previous user while awaiting Bob's AUTHENTICATED even when Alice's AUTHENTICATED arrived earlier", async () => {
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

    // Alice's AUTHENTICATED arrived BEFORE switching to Bob.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // Switch to Bob on the same socket.
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    // Alice's in-flight restore events arrive before Bob's AUTHENTICATED.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-alice",
      code: "ALICE1",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "IN_GAME",
      maxPlayers: 100,
      currentMatchId: "match-alice",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-alice",
      status: "TOPIC_VOTING",
      seqNo: 5,
      myVotedTopic: "HISTORY",
      players: [],
    });

    // Bob's AUTHENTICATED arrives; Bob has no active room.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await expect(bobAuthPromise).resolves.toBeUndefined();

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().topicVoting).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("buffers ROOM_TERMINATED received during session restore before ROOM_JOINED and suppresses trailing SNAPSHOT", async () => {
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

    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // Room is still null during restore when admin terminates the room.
    expect(store.getState().room).toBeNull();
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-restore-1",
      reason: "EXPIRED",
      message: "Room terminated by admin",
    });
    // Buffered until ROOM_JOINED confirms this room belongs to the restore.
    expect(store.getState().roomTerminated).toBe(false);

    // ROOM_JOINED arrives for the terminated room -> apply termination instead of hydrating.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-restore-1",
      code: "REST01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "IN_GAME",
      maxPlayers: 100,
      currentMatchId: "match-restore-1",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().roomTerminationMessage).toBe(
      "Room terminated by admin",
    );

    // Trailing SNAPSHOTs (e.g. reconnect + requestSnapshot) for that terminated
    // room's match must not rehydrate match state.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-restore-1",
      status: "ROUND_ACTIVE",
      seqNo: 4,
      players: [],
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-restore-1",
      status: "ROUND_ACTIVE",
      seqNo: 5,
      players: [],
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("preserves buffered ROOM_TERMINATED across a same-user re-AUTHENTICATED before ROOM_JOINED", async () => {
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

    // Sequence: AUTHENTICATED(A) -> ROOM_TERMINATED(R) -> AUTHENTICATED(A) -> ROOM_JOINED(R)
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-reauth-1",
      reason: "EXPIRED",
      message: "Room closed before re-auth",
    });

    // Second AUTHENTICATED for the SAME user (e.g. token refresh / overlapping re-auth)
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-reauth-1",
      code: "REAU01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "IN_GAME",
      maxPlayers: 100,
      currentMatchId: "match-reauth-1",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().roomTerminationMessage).toBe(
      "Room closed before re-auth",
    );

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears buffered ROOM_TERMINATED when ROOM_JOINED arrives for a different room", async () => {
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

    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-other",
      reason: "EXPIRED",
      message: "Other room closed",
    });

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-active",
      code: "ACTV01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    expect(store.getState().room?.id).toBe("room-active");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().roomTerminationMessage).toBeNull();

    // Verify the buffered termination for room-other was actually cleared:
    // a subsequent ROOM_JOINED for room-other must hydrate normally.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-other",
      code: "OTHR01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    expect(store.getState().room?.id).toBe("room-other");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().roomTerminationMessage).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });
});
