import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import {
  ClientEvent,
  ErrorCode,
  MatchStatus,
  RoomStatus,
  ServerEvent,
} from "@arena/shared";
import { createConnectionSlice } from "./slices/connection.slice";
import { AuthSupersededError, createAuthSlice } from "./slices/auth.slice";
import { createRoomSlice } from "./slices/room.slice";
import { createMatchSlice } from "./slices/match.slice";
import { createCardSlice } from "./slices/card.slice";
import type { SocketState } from "./socket-store.types";
import { AUTH_TIMEOUT_MS, RoomTerminatedError } from "./socket-store.helpers";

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

const loginAsGuestMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/auth")>()),
  loginAsGuest: loginAsGuestMock,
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

    // A second late ROOM_JOINED for the same terminated room must not rehydrate it.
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

  it("ignores late ROOM_JOINED and trailing SNAPSHOT after direct ROOM_TERMINATED during reconnect while still holding the old room, yet allows joining another room", async () => {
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
        id: "room-live-1",
        code: "LIVE01",
        status: RoomStatus.WAITING,
        hostId: "alice",
        roomType: "CUSTOM",
        maxPlayers: 100,
        currentMatchId: null,
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    // Reconnect AUTHENTICATED while store still holds room-live-1.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();
    expect(store.getState().room?.id).toBe("room-live-1");

    // Server terminates room-live-1 while Pass 2 of syncReconnection is still
    // awaiting presence/roster -> listener applies termination directly.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-live-1",
      reason: "EXPIRED",
      message: "Room expired during reconnect",
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().roomTerminationMessage).toBe(
      "Room expired during reconnect",
    );

    // Late ROOM_JOINED for room-live-1 arrives from Pass 2 -> must NOT
    // rehydrate the terminated room or clear the termination notice.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-live-1",
      code: "LIVE01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "IN_GAME",
      maxPlayers: 100,
      currentMatchId: "match-live-1",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().roomTerminationMessage).toBe(
      "Room expired during reconnect",
    );

    // Trailing SNAPSHOT for match-live-1 must also be suppressed.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-live-1",
      status: "ROUND_ACTIVE",
      seqNo: 3,
      players: [],
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);

    // Joining a different healthy room clears the old termination notice.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-live-2",
      code: "LIVE02",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-live-2");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().roomTerminationMessage).toBeNull();

    // Another late ROOM_JOINED for room-live-1 must not clobber room-live-2.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-live-1",
      code: "LIVE01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-live-2");
    expect(store.getState().roomTerminated).toBe(false);

    // Switching user clears terminated room IDs for the new session.
    store.setState({ userId: "bob", username: "Bob", isAuthenticated: false });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-live-1",
      code: "LIVE01",
      hostId: "bob",
      roomType: "CUSTOM",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-live-1");

    // Disconnecting also clears terminated room IDs on the socket session.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-live-1",
      reason: "EXPIRED",
      message: "Closed again",
    });
    expect(store.getState().room).toBeNull();
    socket.trigger("disconnect");
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-live-1",
      code: "LIVE01",
      hostId: "bob",
      roomType: "CUSTOM",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-live-1");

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

  it("rejects createRoom() and preserves termination state when ROOM_TERMINATED arrives before ROOM_CREATED", async () => {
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

    const createPromise = store.getState().createRoom({
      roomType: "PRIVATE",
      timeLimit: 15,
      maxPlayers: 10,
      category: "ALL",
    });

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-create-1",
      reason: "EXPIRED",
      message: "Room terminated before create ACK",
    });
    socket.trigger(ServerEvent.ROOM_CREATED, {
      roomId: "room-create-1",
      code: "CRT001",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: "WAITING",
      maxPlayers: 10,
      currentMatchId: null,
      players: [],
    });

    await expect(createPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RoomTerminatedError &&
        err.message === "Room terminated before create ACK" &&
        err.roomId === "room-create-1" &&
        err.roomCode === "CRT001",
    );
    expect(store.getState().room).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().roomTerminationMessage).toBe(
      "Room terminated before create ACK",
    );
    expect(store.getState().terminatedRoomId).toBe("room-create-1");
    expect(store.getState().terminatedRoomCode).toBe("CRT001");

    // Creating a healthy room B afterwards must succeed despite room A's stale
    // termination flag, and the flag must be cleared before the promise settles.
    const createB = store.getState().createRoom({
      roomType: "PRIVATE",
      timeLimit: 15,
      maxPlayers: 10,
      category: "ALL",
    });
    socket.trigger(ServerEvent.ROOM_CREATED, {
      roomId: "room-create-2",
      code: "CRT002",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: "WAITING",
      maxPlayers: 10,
      currentMatchId: null,
      players: [],
    });

    await expect(createB).resolves.toBe("CRT002");
    expect(store.getState().room?.id).toBe("room-create-2");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().roomTerminationMessage).toBeNull();
    expect(store.getState().terminatedRoomId).toBeNull();
    expect(store.getState().terminatedRoomCode).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("rejects joinRoom() and preserves termination state when ROOM_TERMINATED arrives before ROOM_JOINED, while clearing stale termination on a healthy join", async () => {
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

    const terminatedJoin = store.getState().joinRoom("JNT001");
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-join-1",
      reason: "EXPIRED",
      message: "Room terminated before join ACK",
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-join-1",
      code: "JNT001",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: "WAITING",
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    await expect(terminatedJoin).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RoomTerminatedError &&
        err.message === "Room terminated before join ACK" &&
        err.roomId === "room-join-1" &&
        err.roomCode === "JNT001",
    );
    expect(store.getState().room).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().roomTerminationMessage).toBe(
      "Room terminated before join ACK",
    );
    expect(store.getState().terminatedRoomId).toBe("room-join-1");
    expect(store.getState().terminatedRoomCode).toBe("JNT001");

    // Subsequent join to a healthy room hydrates and clears the previous termination notice.
    const healthyJoin = store.getState().joinRoom("OK0001");
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-ok-1",
      code: "OK0001",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: "WAITING",
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    await expect(healthyJoin).resolves.toBeUndefined();
    expect(store.getState().room?.id).toBe("room-ok-1");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().roomTerminationMessage).toBeNull();
    expect(store.getState().terminatedRoomId).toBeNull();
    expect(store.getState().terminatedRoomCode).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("rejects connect() with AuthSupersededError when authGeneration changed and accessToken is empty after ACK rejects", async () => {
    let authGen = 1;
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
      getAuthGeneration: () => authGen,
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

    authGen = 2;
    store.setState({ accessToken: null, isAuthenticated: false });
    const rejection =
      expect(connectPromise).rejects.toBeInstanceOf(AuthSupersededError);
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);

    await rejection;
    expect(store.getState().socket).toBe(socket);
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it("rejects connect() with AuthSupersededError when authGeneration changed and accessToken is empty after ACK resolves", async () => {
    let authGen = 1;
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
      getAuthGeneration: () => authGen,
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

    authGen = 2;
    store.setState({ accessToken: null, isAuthenticated: false });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    // Simulate AUTHENTICATED being cleared before the post-ACK check (e.g. concurrent reset).
    store.setState({ accessToken: null, isAuthenticated: false });

    await expect(connectPromise).rejects.toBeInstanceOf(AuthSupersededError);
    expect(store.getState().socket).toBe(socket);
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it("lets a newer authenticate() finish login on the same socket after the in-flight connect() is superseded with no token", async () => {
    let resolveLogin!: (value: {
      accessToken: string;
      user: { id: string; username: string; role: string };
    }) => void;
    loginAsGuestMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLogin = resolve;
        }),
    );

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

    // A newer guest login bumps authGeneration while the old ACK is pending,
    // then the token is cleared (e.g. failed refresh in the new generation).
    const authPromise = store.getState().authenticate("Bob");
    store.setState({ accessToken: null });

    const connectRejection =
      expect(connectPromise).rejects.toBeInstanceOf(AuthSupersededError);
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);
    await connectRejection;
    expect(store.getState().socket).toBe(socket);
    expect(socket.disconnect).not.toHaveBeenCalled();

    resolveLogin({
      accessToken: "bob-token",
      user: { id: "bob", username: "Bob", role: "GUEST" },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "bob-token",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });

    await expect(authPromise).resolves.toBeUndefined();
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().userId).toBe("bob");
    expect(store.getState().socket).toBe(socket);
    expect(socket.disconnect).not.toHaveBeenCalled();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("re-authenticates with the newer token when updateAuth() awaits the shared in-flight connect() and the old ACK times out", async () => {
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
    void store
      .getState()
      .connect()
      .catch(() => undefined);
    await Promise.resolve();

    // Socket not yet connected -> updateAuth() joins the shared connect() promise.
    socket.connected = false;
    const updatePromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);
    expect(socket.emit).toHaveBeenLastCalledWith(ClientEvent.AUTHENTICATE, {
      token: "bob-token",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });

    await expect(updatePromise).resolves.toBeUndefined();
    expect(store.getState().isAuthenticated).toBe(true);
    expect(socket.disconnect).not.toHaveBeenCalled();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("surfaces a real error (not AuthSupersededError) from updateAuth() when its own generation is current but connect() lost the token", async () => {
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
    void store
      .getState()
      .connect()
      .catch(() => undefined);
    await Promise.resolve();

    socket.connected = false;
    const updatePromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    // Failed refresh within updateAuth's (still current) generation clears the token.
    store.setState({ accessToken: null });

    const rejection = expect(updatePromise).rejects.toThrow(
      "Authentication required",
    );
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);
    await rejection;
    await expect(updatePromise).rejects.not.toBeInstanceOf(AuthSupersededError);
  });

  it("ignores stale ROOM_CREATED, MATCH_STARTING, MATCH_STARTED, TOPIC_VOTING_STARTED, and MATCHMAKING events after user switch", async () => {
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

    // Switch local store to Bob while Alice's in-flight events are still arriving
    // before Bob's AUTHENTICATED completes.
    const bobUpdate = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });

    socket.trigger(ServerEvent.ROOM_CREATED, {
      roomId: "room-alice-late",
      code: "ALC001",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      players: [],
    });
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 1000,
      elapsedSeconds: 5,
      estimatedWaitSeconds: 15,
      playersInQueue: 3,
    });
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-alice-mm",
      roomCode: "ALCMM1",
      matchId: "match-alice-mm",
    });
    socket.trigger(ServerEvent.MATCH_STARTING, {
      roomId: "room-alice-late",
      matchId: "match-alice-1",
      countdown: 5,
    });
    socket.trigger(ServerEvent.MATCH_STARTED, {
      roomId: "room-alice-late",
      matchId: "match-alice-1",
      status: MatchStatus.COUNTDOWN,
      countdownMs: 3000,
    });
    socket.trigger(ServerEvent.TOPIC_VOTING_STARTED, {
      matchId: "match-alice-1",
      candidateTopics: ["SCIENCE", "HISTORY"],
      endsAt: Date.now() + 10000,
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().topicVoting).toBeNull();
    expect(store.getState().matchmaking.isQueued).toBe(false);
    expect(store.getState().matchmaking.matchedRoomCode).toBeNull();

    // Once Bob authenticates, Bob's own events hydrate normally.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await expect(bobUpdate).resolves.toBeUndefined();

    socket.trigger(ServerEvent.ROOM_CREATED, {
      roomId: "room-bob-1",
      code: "BOB001",
      hostId: "bob",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-bob-1");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("ignores late MATCH_STARTING for a terminated room and suppresses trailing TOPIC_VOTING_STARTED and SNAPSHOT for its match", async () => {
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
        id: "room-term-starting",
        code: "TRM001",
        status: RoomStatus.WAITING,
        hostId: "alice",
        roomType: "CUSTOM",
        maxPlayers: 100,
        currentMatchId: null,
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // Room terminates while currentMatchId was still null -> room is cleared.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-term-starting",
      reason: "EXPIRED",
      message: "Room terminated",
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);

    // MATCH_STARTING arrives first for the terminated room -> blocked by
    // isTerminatedRoom and remembers match-term-starting for trailing events.
    socket.trigger(ServerEvent.MATCH_STARTING, {
      roomId: "room-term-starting",
      matchId: "match-term-starting",
      countdown: 5,
    });
    socket.trigger(ServerEvent.TOPIC_VOTING_STARTED, {
      matchId: "match-term-starting",
      candidateTopics: ["SCIENCE", "HISTORY"],
      endsAt: Date.now() + 10000,
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-starting",
      status: MatchStatus.TOPIC_VOTING,
      seqNo: 1,
      players: [],
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().topicVoting).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("ignores late MATCH_STARTED arriving first after ROOM_TERMINATED without prior MATCH_STARTING", async () => {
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
        id: "room-term-started",
        code: "TRM002",
        status: RoomStatus.WAITING,
        hostId: "alice",
        roomType: "CUSTOM",
        maxPlayers: 100,
        currentMatchId: null,
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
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
      roomId: "room-term-started",
      reason: "EXPIRED",
      message: "Room terminated",
    });
    expect(store.getState().room).toBeNull();

    // Send MATCH_STARTED directly (no MATCH_STARTING beforehand) so it must be
    // blocked specifically by the terminated-room guard.
    socket.trigger(ServerEvent.MATCH_STARTED, {
      roomId: "room-term-started",
      matchId: "match-term-started",
      status: MatchStatus.COUNTDOWN,
      countdownMs: 3000,
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-started",
      status: MatchStatus.COUNTDOWN,
      seqNo: 1,
      players: [],
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("ignores MATCHMAKING_MATCHED arriving first after buffered ROOM_TERMINATED and clears matchmaking queue state", async () => {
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

    // Player is actively queued in matchmaking while room is still null.
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 1000,
      elapsedSeconds: 8,
      estimatedWaitSeconds: 15,
      playersInQueue: 4,
    });
    expect(store.getState().matchmaking.isQueued).toBe(true);

    // Admin terminates the matched room after socket joined room channel and
    // before MATCHMAKING_MATCHED arrives -> buffered in pendingTerminatedRooms.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-term-mm",
      reason: "EXPIRED",
      message: "Room terminated before matched event",
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().matchmaking.isQueued).toBe(true);

    // MATCHMAKING_MATCHED arrives directly (no MATCH_STARTING beforehand) ->
    // blocked by isTerminatedRoom, does NOT hydrate match or matchedRoomCode,
    // and exits queue state so the matchmaking modal does not hang.
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-term-mm",
      roomCode: "TRM003",
      matchId: "match-term-mm",
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().matchmaking).toEqual({
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: 0,
      playersInQueue: 4,
      matchedRoomCode: null,
      matchedRoomId: null,
      matchedMatchId: null,
    });

    // Trailing SNAPSHOT for match-term-mm is also suppressed.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-mm",
      status: MatchStatus.TOPIC_VOTING,
      seqNo: 1,
      players: [],
    });
    expect(store.getState().match).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("retains terminated match protection across multiple terminated rooms without blocking a healthy room", async () => {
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
        id: "room-term-a",
        code: "TRMA01",
        status: RoomStatus.WAITING,
        hostId: "alice",
        roomType: "CUSTOM",
        maxPlayers: 100,
        currentMatchId: null,
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // Room A terminates before its match ID is seen.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-term-a",
      reason: "EXPIRED",
      message: "Room A terminated",
    });
    expect(store.getState().room).toBeNull();

    // Player joins Room B with an active match, then Room B also terminates.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-term-b",
      code: "TRMB01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 100,
      currentMatchId: "match-term-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-term-b");

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-term-b",
      reason: "EXPIRED",
      message: "Room B terminated",
    });
    expect(store.getState().room).toBeNull();

    // Late MATCH_STARTING for Room A records match-term-a without evicting match-term-b.
    socket.trigger(ServerEvent.MATCH_STARTING, {
      roomId: "room-term-a",
      matchId: "match-term-a",
      countdown: 5,
    });

    // Trailing SNAPSHOT and TOPIC_VOTING_STARTED for BOTH match-term-b and match-term-a stay blocked.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-b",
      status: MatchStatus.ROUND_ACTIVE,
      seqNo: 2,
      players: [],
    });
    socket.trigger(ServerEvent.TOPIC_VOTING_STARTED, {
      matchId: "match-term-b",
      candidateTopics: ["SCIENCE", "HISTORY"],
      endsAt: Date.now() + 10000,
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-a",
      status: MatchStatus.COUNTDOWN,
      seqNo: 1,
      players: [],
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().topicVoting).toBeNull();

    // Joining a healthy Room C still hydrates Room C and Match C normally,
    // while late SNAPSHOT for match-term-b remains blocked from clobbering Room C.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-healthy-c",
      code: "HLTC01",
      hostId: "alice",
      roomType: "CUSTOM",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 100,
      currentMatchId: "match-healthy-c",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-healthy-c",
      status: MatchStatus.ROUND_ACTIVE,
      seqNo: 1,
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-healthy-c");
    expect(store.getState().match?.id).toBe("match-healthy-c");
    expect(store.getState().roomTerminated).toBe(false);

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-b",
      status: MatchStatus.ROUND_ACTIVE,
      seqNo: 3,
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-healthy-c");
    expect(store.getState().match?.id).toBe("match-healthy-c");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });
});
