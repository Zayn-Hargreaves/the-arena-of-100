import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import {
  ClientEvent,
  ErrorCode,
  MatchStatus,
  PlayerStatus,
  RoomStatus,
  ServerEvent,
} from "@arena/shared";
import { createConnectionSlice } from "./slices/connection.slice";
import { AuthSupersededError, createAuthSlice } from "./slices/auth.slice";
import { createRoomSlice } from "./slices/room.slice";
import { createMatchSlice } from "./slices/match.slice";
import { createCardSlice } from "./slices/card.slice";
import type { SocketState } from "./socket-store.types";
import {
  AUTH_TIMEOUT_MS,
  CONNECT_TIMEOUT_MS,
  JOIN_ROOM_TIMEOUT_MS,
  RoomTerminatedError,
  waitForAuthAck,
} from "./socket-store.helpers";
import {
  beginJoinRoomRequest,
  clearJoinRoomTrackingState,
  consumePendingJoinMatchmakingEpoch,
  consumeSupersededJoinRequest,
  consumedSecondChanceBySubmissionId,
  enqueuePendingTopicVoteCommand,
  finishJoinRoomRequest,
  markJoinMatchmakingEpoch,
  pendingCardCommands,
  pendingTopicVoteCommandsByMatch,
  recordPendingSecondChanceConsumption,
  resetSocketStateMaps,
  trackPendingCardCommand,
} from "./socket-store.state-maps";

type Listener = (...args: unknown[]) => void;

const ioState = vi.hoisted(() => ({
  nextSocket: null as ReturnType<typeof createFakeSocket> | null,
}));

function createFakeSocket() {
  const listeners = new Map<string, Set<Listener>>();
  const socket = {
    connected: true,
    active: undefined as boolean | undefined,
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
  ...(await importOriginal<typeof import("../lib/api/auth")>()),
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

  it("disconnects Alice's socket and opens a new socket for Bob while Alice's pending waitForAuthAck times out", async () => {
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

    const aliceSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    expect(aliceSocket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "alice-token",
    });

    // Bob supersedes Alice while Alice's real waitForAuthAck is still pending.
    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "ADMIN",
    });
    await Promise.resolve();

    expect(aliceSocket.removeAllListeners).toHaveBeenCalled();
    expect(aliceSocket.disconnect).toHaveBeenCalled();
    expect(bobSocket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "bob-token",
    });

    // Bob's AUTHENTICATED event arrives on Bob's new socket and succeeds.
    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await bobAuthPromise;

    expect(store.getState().socket).toBe(bobSocket);
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().userId).toBe("bob");

    // Advance past Alice's real AUTH_TIMEOUT_MS waitForAuthAck timer.
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
    await connectPromise;

    expect(bobSocket.disconnect).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(bobSocket);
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
        roomType: "PRIVATE",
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

    const aliceSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    await Promise.resolve();

    expect(aliceSocket.removeAllListeners).toHaveBeenCalled();
    expect(aliceSocket.disconnect).toHaveBeenCalled();
    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().lastSeenSeqNo).toBe(0);

    // Stale events for Alice arrive on Alice's disconnected socket.
    aliceSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    aliceSocket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-alice",
      code: "ALICE1",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: "WAITING",
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    aliceSocket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-alice",
      status: "ROUND_ACTIVE",
      seqNo: 5,
      players: [],
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().lastSeenSeqNo).toBe(0);
    expect(store.getState().userId).toBe("bob");

    // Bob's AUTHENTICATED arrives on Bob's new socket and completes normally.
    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await bobAuthPromise;
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
    await connectPromise;

    expect(store.getState().socket).toBe(bobSocket);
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

  it("rejects updateAuth() when INVALID_TOKEN clears Bob's new socket after disconnecting Alice's socket", async () => {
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

    const aliceSocket = ioState.nextSocket!;
    const aliceConnectPromise = store.getState().connect();
    await Promise.resolve();

    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    await Promise.resolve();

    expect(aliceSocket.removeAllListeners).toHaveBeenCalled();
    expect(aliceSocket.disconnect).toHaveBeenCalled();

    bobSocket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Invalid token",
    });

    await expect(bobAuthPromise).rejects.toThrow("Invalid token");
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
    await expect(aliceConnectPromise).resolves.toBeUndefined();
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

    const aliceSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    await Promise.resolve();

    expect(aliceSocket.removeAllListeners).toHaveBeenCalled();
    expect(aliceSocket.disconnect).toHaveBeenCalled();
    expect(store.getState().matchmaking).toEqual({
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

    aliceSocket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-alice",
      reason: "EXPIRED",
      message: "Room closed",
    });
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().roomTerminationMessage).toBeNull();

    let bobAuthSettled = false;
    void bobAuthPromise.then(
      () => {
        bobAuthSettled = true;
      },
      () => {
        bobAuthSettled = true;
      },
    );

    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await Promise.resolve();
    expect(bobAuthSettled).toBe(false);
    expect(store.getState().isAuthenticated).toBe(false);

    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await bobAuthPromise;
    expect(bobAuthSettled).toBe(true);
    expect(store.getState().isAuthenticated).toBe(true);
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
    await connectPromise;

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

    const aliceSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    await Promise.resolve();

    expect(aliceSocket.removeAllListeners).toHaveBeenCalled();
    expect(aliceSocket.disconnect).toHaveBeenCalled();

    // Bob's AUTHENTICATED completes first on Bob's new socket.
    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    // Alice's stale AUTHENTICATED arrives afterwards (out of order).
    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    // Bob's restore and lifecycle events must still be processed.
    bobSocket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-bob",
      code: "BOB123",
      hostId: "bob",
      roomType: "PRIVATE",
      roomStatus: "IN_GAME",
      maxPlayers: 100,
      currentMatchId: "match-bob",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    bobSocket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-bob",
      status: "ROUND_ACTIVE",
      seqNo: 3,
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-bob");
    expect(store.getState().match?.id).toBe("match-bob");

    bobSocket.trigger(ServerEvent.ROOM_TERMINATED, {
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

  it("ignores stale null refresh result after updateAuth() authenticates the new session", async () => {
    let resolveOldRefresh!: (token: string | null) => void;
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
      refreshAccessToken: () =>
        new Promise<string | null>((resolve) => {
          resolveOldRefresh = resolve;
        }),
    }));

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    // New session authenticates on the same socket, bumping authGeneration.
    const authPromise = store.getState().updateAuth({
      accessToken: "new-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await authPromise;
    expect(store.getState().isAuthenticated).toBe(true);

    // Old refresh now settles with null and must not record error or disconnect Bob's socket.
    resolveOldRefresh(null);
    await expect(connectPromise).resolves.toBeUndefined();

    expect(store.getState().socket).toBe(socket);
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(socket.disconnect).not.toHaveBeenCalled();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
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

    const aliceSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    // Alice's AUTHENTICATED arrived BEFORE switching to Bob.
    aliceSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // Switch to Bob: Alice's socket is disconnected and Bob opens a new socket.
    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    const bobAuthPromise = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    await Promise.resolve();

    expect(aliceSocket.removeAllListeners).toHaveBeenCalled();
    expect(aliceSocket.disconnect).toHaveBeenCalled();

    // Alice's in-flight restore events arrive on Alice's disconnected socket.
    aliceSocket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-alice",
      code: "ALICE1",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: "IN_GAME",
      maxPlayers: 100,
      currentMatchId: "match-alice",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    aliceSocket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-alice",
      status: "TOPIC_VOTING",
      seqNo: 5,
      myVotedTopic: "HISTORY",
      players: [],
    });

    // Bob's AUTHENTICATED arrives on Bob's new socket; Bob has no active room.
    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
        roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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

  it("ignores stale null refresh result after updateAuth() authenticates the new session", async () => {
    let resolveOldRefresh!: (token: string | null) => void;
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
      refreshAccessToken: () =>
        new Promise<string | null>((resolve) => {
          resolveOldRefresh = resolve;
        }),
    }));

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();

    // New session authenticates on the same socket, bumping authGeneration.
    const authPromise = store.getState().updateAuth({
      accessToken: "new-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await authPromise;
    expect(store.getState().isAuthenticated).toBe(true);

    // Old refresh now settles with null and must not record error or disconnect Bob's socket.
    resolveOldRefresh(null);
    await expect(connectPromise).resolves.toBeUndefined();

    expect(store.getState().socket).toBe(socket);
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().error).toBeNull();
    expect(socket.disconnect).not.toHaveBeenCalled();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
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

    // A newer guest login for the same user bumps authGeneration while the old
    // ACK is pending, then the token is cleared (e.g. failed refresh).
    const authPromise = store.getState().authenticate("Alice");
    store.setState({ accessToken: null });

    const connectRejection =
      expect(connectPromise).rejects.toBeInstanceOf(AuthSupersededError);
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);
    await connectRejection;
    expect(store.getState().socket).toBe(socket);
    expect(socket.disconnect).not.toHaveBeenCalled();

    resolveLogin({
      accessToken: "alice-token-2",
      user: { id: "alice", username: "Alice", role: "GUEST" },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "alice-token-2",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });

    await expect(authPromise).resolves.toBeUndefined();
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().userId).toBe("alice");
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

    // Socket not yet connected -> same-user updateAuth() joins the shared connect() promise.
    socket.connected = false;
    const updatePromise = store.getState().updateAuth({
      accessToken: "alice-token-2",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });

    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);
    expect(socket.emit).toHaveBeenLastCalledWith(ClientEvent.AUTHENTICATE, {
      token: "alice-token-2",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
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
      accessToken: "alice-token-2",
      userId: "alice",
      username: "Alice",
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

    const aliceSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    aliceSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // Switch to Bob: Alice's socket is disconnected and Bob opens a new socket.
    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    const bobUpdate = store.getState().updateAuth({
      accessToken: "bob-token",
      userId: "bob",
      username: "Bob",
      userRole: "GUEST",
    });
    await Promise.resolve();

    expect(aliceSocket.removeAllListeners).toHaveBeenCalled();
    expect(aliceSocket.disconnect).toHaveBeenCalled();

    aliceSocket.trigger(ServerEvent.ROOM_CREATED, {
      roomId: "room-alice-late",
      code: "ALC001",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      players: [],
    });
    aliceSocket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 1000,
      elapsedSeconds: 5,
      estimatedWaitSeconds: 15,
      playersInQueue: 3,
    });
    aliceSocket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-alice-mm",
      roomCode: "ALCMM1",
      matchId: "match-alice-mm",
    });
    aliceSocket.trigger(ServerEvent.MATCH_STARTING, {
      roomId: "room-alice-late",
      matchId: "match-alice-1",
      countdown: 5,
    });
    aliceSocket.trigger(ServerEvent.MATCH_STARTED, {
      roomId: "room-alice-late",
      matchId: "match-alice-1",
      status: MatchStatus.COUNTDOWN,
      countdownMs: 3000,
    });
    aliceSocket.trigger(ServerEvent.TOPIC_VOTING_STARTED, {
      matchId: "match-alice-1",
      candidateTopics: ["SCIENCE", "HISTORY"],
      endsAt: Date.now() + 10000,
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().topicVoting).toBeNull();
    expect(store.getState().matchmaking.isQueued).toBe(false);
    expect(store.getState().matchmaking.matchedRoomCode).toBeNull();

    // Once Bob authenticates on Bob's new socket, Bob's own events hydrate normally.
    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await expect(bobUpdate).resolves.toBeUndefined();

    bobSocket.trigger(ServerEvent.ROOM_CREATED, {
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
        roomType: "PRIVATE",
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
        roomType: "PRIVATE",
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
      queueAttemptId: null,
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
        roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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
      roomType: "PRIVATE",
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

  it("records data.matchId from ROOM_TERMINATED on both direct and buffered paths so trailing TOPIC_VOTING_STARTED and SNAPSHOT stay blocked", async () => {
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
        id: "room-direct-mid",
        code: "DIR001",
        status: RoomStatus.STARTING,
        hostId: "alice",
        roomType: "PRIVATE",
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

    // Direct ROOM_TERMINATED carries matchId while room.currentMatchId and match are still null.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-direct-mid",
      matchId: "match-direct-mid",
      reason: "ADMIN_TERMINATED",
      message: "Direct terminated",
      terminatedAt: 1000,
    });
    expect(store.getState().terminatedMatchId).toBe("match-direct-mid");

    socket.trigger(ServerEvent.TOPIC_VOTING_STARTED, {
      matchId: "match-direct-mid",
      candidateTopics: ["SCIENCE", "HISTORY"],
      endsAt: Date.now() + 10000,
      durationMs: 10000,
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-direct-mid",
      status: MatchStatus.TOPIC_VOTING,
      currentRoundNo: 0,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 1,
    });
    expect(store.getState().match).toBeNull();
    expect(store.getState().topicVoting).toBeNull();

    // Buffered ROOM_TERMINATED while room is null also records data.matchId immediately.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-buf-mid",
      matchId: "match-buf-mid",
      reason: "ADMIN_TERMINATED",
      message: "Buffered terminated",
      terminatedAt: 2000,
    });

    socket.trigger(ServerEvent.TOPIC_VOTING_STARTED, {
      matchId: "match-buf-mid",
      candidateTopics: ["SPORTS", "GEOGRAPHY"],
      endsAt: Date.now() + 10000,
      durationMs: 10000,
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-buf-mid",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 2,
    });
    expect(store.getState().match).toBeNull();
    expect(store.getState().topicVoting).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears zombie match and matched matchmaking state when ROOM_TERMINATED arrives after MATCHMAKING_MATCHED before ROOM_JOINED", async () => {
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

    // MATCHMAKING_MATCHED sets match and matchmaking.matchedRoomId while room is still null.
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-mm-race",
      roomCode: "MMR001",
      matchId: "match-mm-race",
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match?.id).toBe("match-mm-race");
    expect(store.getState().matchmaking.matchedRoomCode).toBe("MMR001");

    // ROOM_TERMINATED arrives before ROOM_JOINED completes.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-mm-race",
      matchId: "match-mm-race",
      reason: "ADMIN_TERMINATED",
      message: "Matched room closed",
      terminatedAt: 3000,
    });

    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().terminatedRoomId).toBe("room-mm-race");
    expect(store.getState().terminatedRoomCode).toBe("MMR001");
    expect(store.getState().terminatedMatchId).toBe("match-mm-race");
    expect(store.getState().matchmaking.matchedRoomCode).toBeNull();
    expect(store.getState().matchmaking.matchedRoomId).toBeNull();
    expect(store.getState().matchmaking.matchedMatchId).toBeNull();

    // Trailing ROUND_STARTED, EVENT_BATCH, and ROOM_JOINED for the terminated room/match are suppressed.
    socket.trigger(ServerEvent.ROUND_STARTED, {
      matchId: "match-mm-race",
      roundNo: 1,
      question: { id: "q1", content: "Q?", options: ["A", "B"] },
      startedAt: 3100,
      endsAt: 18100,
    });
    socket.trigger(ServerEvent.EVENT_BATCH, {
      matchId: "match-mm-race",
      events: [],
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-mm-race",
      code: "MMR001",
      hostId: "alice",
      roomType: "PUBLIC",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 100,
      currentMatchId: "match-mm-race",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("promotes buffered terminated roomId to terminatedRoomIds when MATCHMAKING_MATCHED or MATCH_STARTING intercepts it", async () => {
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

    // Buffered ROOM_TERMINATED while room === null.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-promoted",
      matchId: null,
      reason: "EXPIRED",
      message: "Expired",
      terminatedAt: 1000,
    });
    // MATCH_STARTING intercepts the buffered roomId and promotes it into terminatedRoomIds.
    socket.trigger(ServerEvent.MATCH_STARTING, {
      roomId: "room-promoted",
      matchId: "match-promoted-1",
      countdown: 5,
    });

    // Healthy join to room-healthy clears pendingTerminatedRooms.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-healthy",
      code: "OK0002",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-healthy");

    // Late ROOM_JOINED or MATCH_STARTED for room-promoted must still be blocked.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-promoted",
      code: "PRM001",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 100,
      currentMatchId: "match-promoted-2",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    socket.trigger(ServerEvent.MATCH_STARTED, {
      roomId: "room-promoted",
      matchId: "match-promoted-2",
      status: MatchStatus.COUNTDOWN,
      countdownMs: 3000,
    });

    expect(store.getState().room?.id).toBe("room-healthy");
    expect(store.getState().match).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("promotes buffered terminated roomId with non-null matchId on MATCH_STARTING and MATCH_STARTED before healthy join clears buffer", async () => {
    resetSocketStateMaps();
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

    // Case A: MATCH_STARTING intercepts buffered termination carrying non-null matchId.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-promoted-m1",
      matchId: "match-promoted-m1",
      reason: "EXPIRED",
      message: "Expired",
      terminatedAt: 1000,
    });
    socket.trigger(ServerEvent.MATCH_STARTING, {
      roomId: "room-promoted-m1",
      matchId: "match-promoted-m1",
      countdown: 5,
    });

    // Case B: MATCH_STARTED intercepts buffered termination carrying non-null matchId.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-promoted-m2",
      matchId: "match-promoted-m2",
      reason: "EXPIRED",
      message: "Expired",
      terminatedAt: 1001,
    });
    socket.trigger(ServerEvent.MATCH_STARTED, {
      roomId: "room-promoted-m2",
      matchId: "match-promoted-m2",
      status: MatchStatus.COUNTDOWN,
      countdownMs: 3000,
    });

    // Healthy join to room-healthy clears pendingTerminatedRooms.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-healthy-m",
      code: "OK0003",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 100,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-healthy-m");

    // Late ROOM_JOINED for both promoted rooms must still be blocked.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-promoted-m1",
      code: "PRM101",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 100,
      currentMatchId: "match-promoted-m1",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-promoted-m2",
      code: "PRM102",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 100,
      currentMatchId: "match-promoted-m2",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-healthy-m");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears pending topic vote state on ROOM_TERMINATED and clears pending card state on socket disconnect", async () => {
    resetSocketStateMaps();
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
        id: "room-maps",
        code: "MAP001",
        status: RoomStatus.IN_GAME,
        hostId: "alice",
        roomType: "PRIVATE",
        maxPlayers: 100,
        currentMatchId: "match-maps",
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

    enqueuePendingTopicVoteCommand(
      { commandId: "cmd-vote-1", matchId: "match-maps", topic: "SCIENCE" },
      null,
    );
    expect(pendingTopicVoteCommandsByMatch.size).toBe(1);

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-maps",
      matchId: "match-maps",
      reason: "ADMIN_TERMINATED",
      message: "Closed",
      terminatedAt: 1000,
    });
    expect(pendingTopicVoteCommandsByMatch.size).toBe(0);

    trackPendingCardCommand({
      type: "PLAY",
      commandId: "cmd-card-1",
      matchId: "match-maps-2",
      cardId: "SHIELD" as never,
      offerSeqNo: 1,
      addedToPlayed: true,
    });
    recordPendingSecondChanceConsumption("sub-1", {
      matchId: "match-maps-2",
      cardState: store.getState().cardState,
    });
    expect(pendingCardCommands.size).toBe(1);
    expect(consumedSecondChanceBySubmissionId.size).toBe(1);

    socket.trigger("disconnect");
    expect(pendingCardCommands.size).toBe(0);
    expect(consumedSecondChanceBySubmissionId.size).toBe(0);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("blocks late SNAPSHOT for terminatedMatchId even after a transient disconnect, while accepting a new match SNAPSHOT", async () => {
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
        id: "room-term-1",
        code: "TRM101",
        status: RoomStatus.IN_GAME,
        hostId: "alice",
        roomType: "PRIVATE",
        maxPlayers: 100,
        currentMatchId: "match-term-1",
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
      roomId: "room-term-1",
      matchId: "match-term-1",
      reason: "ADMIN_TERMINATED",
      message: "Match 1 terminated",
      terminatedAt: 1000,
    });
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().terminatedMatchId).toBe("match-term-1");

    // Transient disconnect clears closure Sets, then reconnect re-authenticates.
    socket.trigger("disconnect");
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });

    // Late SNAPSHOT for match-term-1 must still be rejected and termination signal preserved.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-1",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 4,
    });
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().terminatedMatchId).toBe("match-term-1");

    // Snapshot for a new healthy match still hydrates and clears old termination state.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-healthy-2",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 1,
    });
    expect(store.getState().match?.id).toBe("match-healthy-2");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().terminatedMatchId).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not poison matchmaking target match B in terminatedMatchIds when room A terminates", async () => {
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
        id: "room-a",
        code: "ROOMA1",
        status: RoomStatus.WAITING,
        hostId: "alice",
        roomType: "PRIVATE",
        maxPlayers: 100,
        currentMatchId: null,
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      match: {
        id: "match-b",
        status: MatchStatus.TOPIC_VOTING,
        currentRoundNo: 0,
        players: [],
        currentQuestion: null,
        roundEndTime: null,
      },
      matchmaking: {
        isQueued: false,
        queuedAt: null,
        elapsedSeconds: 0,
        estimatedWaitSeconds: 0,
        playersInQueue: 0,
        matchedRoomCode: "ROOMB1",
        matchedRoomId: "room-b",
        matchedMatchId: "match-b",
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

    // Room A terminates; match-b belongs to matchedRoomId "room-b" and must NOT be blacklisted.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-a",
      matchId: null,
      reason: "EXPIRED",
      message: "Room A expired",
      terminatedAt: 1000,
    });
    expect(store.getState().terminatedRoomId).toBe("room-a");
    expect(store.getState().terminatedMatchId).toBeNull();
    expect(store.getState().matchmaking.matchedRoomId).toBe("room-b");

    // Match B events still hydrate normally.
    socket.trigger(ServerEvent.TOPIC_VOTING_STARTED, {
      matchId: "match-b",
      candidateTopics: ["SCIENCE", "HISTORY"],
      endsAt: Date.now() + 10000,
      durationMs: 10000,
    });
    expect(store.getState().topicVoting?.matchId).toBe("match-b");

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 2,
    });
    expect(store.getState().match?.id).toBe("match-b");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("flushes buffered ROOM_TERMINATED with matching matchId when SNAPSHOT arrives on direct load (room === null)", async () => {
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
      room: null,
      match: null,
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // ROOM_TERMINATED arrives before SNAPSHOT while room and match are both null.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-direct-load",
      matchId: "match-direct-load",
      reason: "ADMIN_TERMINATED",
      message: "Direct load room terminated",
      terminatedAt: 1000,
    });
    expect(store.getState().roomTerminated).toBe(false);

    // SNAPSHOT for the terminated match flushes the buffered termination so GamePage redirects.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-direct-load",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 3,
    });
    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().terminatedRoomId).toBe("room-direct-load");
    expect(store.getState().terminatedMatchId).toBe("match-direct-load");
    expect(store.getState().roomTerminationMessage).toBe(
      "Direct load room terminated",
    );

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not clobber active match B or B's pending commands when ROOM_TERMINATED(A) -> SNAPSHOT(B) -> SNAPSHOT(A) occurs", async () => {
    resetSocketStateMaps();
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
      room: null,
      match: null,
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // 1. ROOM_TERMINATED(A) is buffered while room/match are null.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-a",
      matchId: "match-a",
      reason: "ADMIN_TERMINATED",
      message: "Room A terminated",
      terminatedAt: 1000,
    });

    // 2. SNAPSHOT(B) hydrates healthy match B, and B enqueues pending commands.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 2,
    });
    expect(store.getState().match?.id).toBe("match-b");

    enqueuePendingTopicVoteCommand(
      { commandId: "cmd-vote-b", matchId: "match-b", topic: "SCIENCE" },
      null,
    );
    trackPendingCardCommand({
      type: "PLAY",
      commandId: "cmd-card-b",
      matchId: "match-b",
      cardId: "SHIELD" as never,
      offerSeqNo: 1,
      addedToPlayed: true,
    });

    // 3. Late SNAPSHOT(A) arrives; must be ignored without clearing match B or B's pending commands.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-a",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 1,
    });

    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().roomTerminated).toBe(false);
    expect(pendingTopicVoteCommandsByMatch.get("match-b")).toHaveLength(1);
    expect(pendingCardCommands.has("cmd-card-b")).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("drops a superseded joinRoom(A) ROOM_JOINED arriving after joinRoom(B) already hydrated B", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;
    expect(reqA).toBeTruthy();
    expect(reqB).toBeTruthy();

    // B resolves first.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();
    expect(store.getState().room?.code).toBe("ROOMB");

    // Late ROOM_JOINED for superseded A arrives afterwards and must NOT overwrite B.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");
    expect(store.getState().room?.code).toBe("ROOMB");
    expect(store.getState().room?.id).toBe("room-b");
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.LEAVE_ROOM, {
      roomId: "room-a",
    });
    const compensationCalls = socket.emit.mock.calls.filter(
      ([event, payload]) =>
        event === ClientEvent.JOIN_ROOM &&
        (payload as { roomCode?: string; requestId?: string })?.roomCode ===
          "ROOMB" &&
        (payload as { requestId?: string })?.requestId !== reqB,
    );
    expect(compensationCalls).toHaveLength(1);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("compensates C when C -> join A -> join B -> superseded ACK A -> ERROR B occurs", async () => {
    resetSocketStateMaps();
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

    // Start in room C.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-c",
      code: "ROOMC",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.code).toBe("ROOMC");

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

    // Superseded ACK for A arrives while B is still pending: socket left C on server.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.LEAVE_ROOM, {
      roomId: "room-a",
    });

    // B then fails: client must emit compensating JOIN_ROOM back to C.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_NOT_FOUND,
      message: "Room B not found",
      failedEvent: ClientEvent.JOIN_ROOM,
      requestId: reqB,
      roomCode: "ROOMB",
    });
    await expect(joinB).rejects.toThrow("Room B not found");

    const compensationCalls = socket.emit.mock.calls.filter(
      ([event, payload]) =>
        event === ClientEvent.JOIN_ROOM &&
        (payload as { roomCode?: string })?.roomCode === "ROOMC",
    );
    expect(compensationCalls).toHaveLength(1);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears stale room C when C -> join A -> join B -> superseded ACK A -> timeout B occurs while disconnected", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-c",
        code: "ROOMC",
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });

      const joinA = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      const joinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      // Socket drops before B times out so compensation cannot be sent.
      socket.connected = false;
      const joinBAssertion = expect(joinB).rejects.toThrow(
        "Join room timed out",
      );
      await vi.advanceTimersByTimeAsync(JOIN_ROOM_TIMEOUT_MS);
      await joinBAssertion;

      expect(store.getState().room).toBeNull();
      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops late SNAPSHOT(A) arriving after expected cross-room SNAPSHOT(B) before ROOM_JOINED(B)", async () => {
    resetSocketStateMaps();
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

    // Hydrate room A and match A.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-a",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    // User explicitly requests snapshot for match B (cross-room).
    store.getState().requestSnapshot("match-b", 0);

    // Expected cross-room SNAPSHOT(B) arrives before ROOM_JOINED(B): sets room=null, match.roomId="room-b".
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 2,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 15,
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().match?.roomId).toBe("room-b");
    expect(store.getState().lastSeenSeqNo).toBe(15);

    // Late SNAPSHOT(A) arrives before ROOM_JOINED(B) and must NOT overwrite match B or lastSeenSeqNo.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-a",
      roomId: "room-a",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 3,
    });
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().match?.roomId).toBe("room-b");
    expect(store.getState().lastSeenSeqNo).toBe(15);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears requestedSnapshotMatchId on EVENT_BATCH and ROOM_JOINED so late SNAPSHOT(A) cannot wipe room B", async () => {
    resetSocketStateMaps();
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

    // Request snapshot for match A, completed via EVENT_BATCH(A).
    store.getState().requestSnapshot("match-a", 1);
    socket.trigger(ServerEvent.EVENT_BATCH, {
      matchId: "match-a",
      events: [],
    });

    // User switches to room B.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-b");

    // Late SNAPSHOT(A) arrives and must be deferred, preserving room B.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-a",
      roomId: "room-a",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 4,
    });
    expect(store.getState().room?.id).toBe("room-b");
    expect(store.getState().match).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("ignores stale ERROR A after joinRoom(A) -> joinRoom(B) -> ACK B without clearing room B or cursor", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 12,
    });

    // Late ERROR for superseded A must leave room B, match B, and cursor intact.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_NOT_FOUND,
      message: "Room A not found",
      failedEvent: ClientEvent.JOIN_ROOM,
      requestId: reqA,
      roomCode: "ROOMA",
    });
    await expect(joinA).rejects.toThrow("Room A not found");

    expect(store.getState().room?.id).toBe("room-b");
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().lastSeenSeqNo).toBe(12);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears pendingSnapshotRequest when ROOM_JOINED switches match so late SNAPSHOT(A) is ignored", async () => {
    resetSocketStateMaps();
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
        id: "room-a",
        code: "ROOMA",
        status: RoomStatus.IN_GAME,
        hostId: "alice",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: "match-a",
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      match: {
        id: "match-a",
        roomId: "room-a",
        status: MatchStatus.ROUND_ACTIVE,
        currentRoundNo: 1,
        players: [],
        currentQuestion: null,
        roundEndTime: null,
      },
      lastSeenSeqNo: 5,
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    // Sets pendingSnapshotRequest = { matchId: "match-a", lastSeenSeqNo: 5 }.
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // User enters room B / match B.
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCall = socket.emit.mock.calls.find(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqB = (joinCall?.[1] as { requestId?: string })?.requestId;
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();

    // Late SNAPSHOT(A) arrives and must be deferred.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-a",
      roomId: "room-a",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 2,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 9,
    });
    expect(store.getState().room?.id).toBe("room-b");
    expect(store.getState().match).toBeNull();

    // Late server-initiated restore ROOM_JOINED(A) without requestId must also be ignored.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-a",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-b");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("preserves pending cross-room requestSnapshot(B) across late SNAPSHOT(A) and restores room B on ROOM_JOINED(B) without requestId", async () => {
    resetSocketStateMaps();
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

    // User explicitly joins room A (sets hasCompletedExplicitRoomEntry = true).
    const joinA = store.getState().joinRoom("ROOMA");
    const joinCall = socket.emit.mock.calls.find(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCall?.[1] as { requestId?: string })?.requestId;
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-a",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).resolves.toBeUndefined();

    // Request snapshot for match B (no pendingSnapshotRequest or matchmaking metadata).
    store.getState().requestSnapshot("match-b", 0);

    // Late SNAPSHOT(A) and same-room ROOM_JOINED(A) must NOT clear requestSnapshot(match-b).
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-a",
      roomId: "room-a",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 3,
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-a",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    // SNAPSHOT(B) must still hydrate match B and cursor B (setting room=null, match.roomId="room-b").
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 2,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 18,
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().match?.roomId).toBe("room-b");
    expect(store.getState().lastSeenSeqNo).toBe(18);

    // Follow-up ROOM_JOINED(B) without requestId must be accepted and restore room B.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-b");
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.REQUEST_SNAPSHOT, {
      matchId: "match-b",
      lastSeenSeqNo: 0,
    });

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("accepts ROOM_JOINED(B) without requestId during pending requestSnapshot(B) while in explicit room A", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinCall = socket.emit.mock.calls.find(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCall?.[1] as { requestId?: string })?.requestId;
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-a",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).resolves.toBeUndefined();

    store.getState().requestSnapshot("match-b", 0);

    // ROOM_JOINED(B) without requestId arrives before SNAPSHOT(B).
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      hostId: "bob",
      roomType: "PUBLIC",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 50,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "SPECTATOR",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-b");
    expect(store.getState().room?.joinMode).toBe("SPECTATOR");

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 3,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 21,
    });
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().room?.joinMode).toBe("SPECTATOR");
    expect(store.getState().lastSeenSeqNo).toBe(21);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("compensates C when C -> join A -> create B -> superseded ACK A -> create B fails", async () => {
    resetSocketStateMaps();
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

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-c",
      code: "ROOMC",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    const joinA = store.getState().joinRoom("ROOMA");
    const joinCall = socket.emit.mock.calls.find(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCall?.[1] as { requestId?: string })?.requestId;
    const createB = store.getState().createRoom({
      roomType: "PRIVATE",
      maxPlayers: 10,
      timeLimit: 15,
      category: "ALL",
    });

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");

    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INTERNAL_ERROR,
      message: "Create failed",
      failedEvent: ClientEvent.CREATE_ROOM,
    });
    await expect(createB).rejects.toThrow("Create failed");

    const compensationCalls = socket.emit.mock.calls.filter(
      ([event, payload]) =>
        event === ClientEvent.JOIN_ROOM &&
        (payload as { roomCode?: string })?.roomCode === "ROOMC",
    );
    expect(compensationCalls).toHaveLength(1);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears unconfirmed room state after compensation timeout grace window when no ACK/ERROR ever arrives", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const joinA = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      const joinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
      const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinB).resolves.toBeUndefined();

      // Superseded ACK A triggers compensating JOIN_ROOM back to B.
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      // After first 8s timeout, room B stays temporarily addressable for late replies.
      await vi.advanceTimersByTimeAsync(JOIN_ROOM_TIMEOUT_MS);
      expect(store.getState().room?.id).toBe("room-b");

      // After grace period with still no reply, unconfirmed room B is cleared.
      await vi.advanceTimersByTimeAsync(JOIN_ROOM_TIMEOUT_MS);
      expect(store.getState().room).toBeNull();

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains recovery obligation across 8s -> 16s when join C is pending so failing C re-emits compensation for B", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const joinA = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      const joinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
      const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinB).resolves.toBeUndefined();

      // Superseded ACK A triggers compensating JOIN_ROOM back to B (t = 0s).
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      const compReqB = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMB" &&
            (payload as { requestId?: string })?.requestId !== reqB,
        )?.[1] as { requestId?: string }
      )?.requestId;
      expect(compReqB).toBeTruthy();

      // t = 8s: compReqB times out and enters grace period.
      await vi.advanceTimersByTimeAsync(8_000);
      expect(store.getState().room?.id).toBe("room-b");

      // t = 12s: user starts joinRoom(C) while grace timer is running.
      await vi.advanceTimersByTimeAsync(4_000);
      const joinC = store.getState().joinRoom("ROOMC");
      const reqC = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMC",
        )?.[1] as { requestId?: string }
      )?.requestId;

      // t = 16s: grace timer fires while C is still pending; must NOT consume compReqB.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(store.getState().room?.id).toBe("room-b");

      // t = 17s: joinRoom(C) fails -> grace timer preserved the recovery
      // obligation, so a fresh compensation JOIN_ROOM (compReqB2) is emitted.
      await vi.advanceTimersByTimeAsync(1_000);
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_NOT_FOUND,
        message: "Room C not found",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: reqC,
        roomCode: "ROOMC",
      });
      await expect(joinC).rejects.toThrow("Room C not found");
      expect(store.getState().room?.id).toBe("room-b");

      const compReqB2 = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMB" &&
            (payload as { requestId?: string })?.requestId !== reqB &&
            (payload as { requestId?: string })?.requestId !== compReqB,
        )?.[1] as { requestId?: string }
      )?.requestId;
      expect(compReqB2).toBeTruthy();

      // t = 18s: late ERROR for superseded compReqB arrives while compReqB2 is
      // active; room B stays until compReqB2 settles.
      await vi.advanceTimersByTimeAsync(1_000);
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_FULL,
        message: "Room B full",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: compReqB,
        roomCode: "ROOMB",
      });
      expect(store.getState().room?.id).toBe("room-b");

      // When compReqB2 fails with ROOM_FULL, stale room B is cleared.
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_FULL,
        message: "Room B full",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: compReqB2,
        roomCode: "ROOMB",
      });
      expect(store.getState().room).toBeNull();

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves pending queueAttemptId B when terminated MATCHMAKING_MATCHED(A) arrives before MATCHMAKING_STATUS(B)", async () => {
    resetSocketStateMaps();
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

    // Attempt A starts and its room terminates before B starts.
    store.getState().joinMatchmaking("ALL");
    const attemptA = store.getState().matchmaking.queueAttemptId;
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-old-a",
      matchId: "match-old-a",
      reason: "EXPIRED",
      message: "Room A expired",
      terminatedAt: 1000,
    });

    // User initiates attempt B; isQueued is still false while waiting for MATCHMAKING_STATUS(B).
    store.getState().joinMatchmaking("SCIENCE");
    const attemptB = store.getState().matchmaking.queueAttemptId;
    expect(attemptB).not.toBe(attemptA);
    expect(store.getState().matchmaking.isQueued).toBe(false);

    // Late terminated MATCHMAKING_MATCHED(A) must preserve pending attempt B.
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-old-a",
      roomCode: "OLDA01",
      matchId: "match-old-a",
      queueAttemptId: attemptA,
    });
    // Also test when queueAttemptId is omitted on the terminated match payload.
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-old-a",
      roomCode: "OLDA01",
      matchId: "match-old-a",
    });
    expect(store.getState().matchmaking.queueAttemptId).toBe(attemptB);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("keeps pending requestSnapshot(C) when room is null (match B) and late ROOM_JOINED(B) arrives before SNAPSHOT(C)", async () => {
    resetSocketStateMaps();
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

    // SNAPSHOT(B) hydrates match B with room = null and match.roomId = "room-b".
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 5,
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match?.roomId).toBe("room-b");

    // User switches intent to match C.
    store.getState().requestSnapshot("match-c", 0);

    // Late ROOM_JOINED(B) arrives; must NOT clear pending requestSnapshot(C).
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    // SNAPSHOT(C) must hydrate match C, and follow-up ROOM_JOINED(C) restores room C.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-c",
      roomId: "room-c",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 2,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 11,
    });
    expect(store.getState().match?.id).toBe("match-c");
    expect(store.getState().lastSeenSeqNo).toBe(11);

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-c",
      code: "ROOMC",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-c",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-c");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("expires an unanswered compensating JOIN_ROOM after JOIN_ROOM_TIMEOUT_MS so a later superseded ROOM_JOINED retries recovery", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const joinA1 = store.getState().joinRoom("ROOMA");
      const joinA2 = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      const joinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA1 = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
      const reqA2 = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;
      const reqB = (joinCalls[2]?.[1] as { requestId?: string })?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinB).resolves.toBeUndefined();

      // First superseded ROOM_JOINED(A1) triggers compensating JOIN_ROOM(B).
      const joinA1Rejection = expect(joinA1).rejects.toThrow(
        "Failed to join room",
      );
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA1,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await joinA1Rejection;

      const getCompCalls = () =>
        socket.emit.mock.calls.filter(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string; requestId?: string })?.roomCode ===
              "ROOMB" &&
            (payload as { requestId?: string })?.requestId !== reqB,
        );
      expect(getCompCalls()).toHaveLength(1);
      const compReq1 = (getCompCalls()[0]?.[1] as { requestId?: string })
        ?.requestId;

      // Leave compReq1 unanswered and advance past JOIN_ROOM_TIMEOUT_MS.
      const joinA2Timeout = expect(joinA2).rejects.toThrow(
        "Join room timed out",
      );
      await vi.advanceTimersByTimeAsync(JOIN_ROOM_TIMEOUT_MS);
      await joinA2Timeout;

      // A subsequent superseded ROOM_JOINED(A2) must emit a fresh compensating
      // JOIN_ROOM(B) instead of staying wedged behind compReq1.
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA2,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      const compCalls = getCompCalls();
      expect(compCalls).toHaveLength(2);
      const compReq2 = (compCalls[1]?.[1] as { requestId?: string })?.requestId;
      expect(compReq2).toBeTruthy();
      expect(compReq2).not.toBe(compReq1);

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears room state if compensating JOIN_ROOM fails after an out-of-order superseded ROOM_JOINED", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");

    const compCall = socket.emit.mock.calls.filter(
      ([event, payload]) =>
        event === ClientEvent.JOIN_ROOM &&
        (payload as { roomCode?: string; requestId?: string })?.roomCode ===
          "ROOMB" &&
        (payload as { requestId?: string })?.requestId !== reqB,
    )[0];
    const compReqId = (compCall?.[1] as { requestId?: string })?.requestId;
    expect(compReqId).toBeTruthy();

    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_FULL,
      message: "Room B is full",
      failedEvent: ClientEvent.JOIN_ROOM,
      requestId: compReqId,
      roomCode: "ROOMB",
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().error).toBe("Room B is full");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not compensate or leave when a superseded ROOM_JOINED was joinedAs SPECTATOR", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-a",
      countdownEndsAt: null,
      joinedAs: "SPECTATOR",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");

    expect(socket.emit).not.toHaveBeenCalledWith(
      ClientEvent.LEAVE_ROOM,
      expect.anything(),
    );
    expect(
      socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      ),
    ).toHaveLength(2);
    expect(store.getState().room?.id).toBe("room-b");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("leaves a late superseded room without re-joining currentRoom while createRoom() is in flight", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();

    const createPromise = store.getState().createRoom({
      roomType: "PRIVATE",
      timeLimit: 15,
      maxPlayers: 10,
      category: "GENERAL",
    });

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.LEAVE_ROOM, {
      roomId: "room-a",
    });
    expect(
      socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      ),
    ).toHaveLength(2);

    socket.trigger(ServerEvent.ROOM_CREATED, {
      roomId: "room-c",
      code: "ROOMC",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      players: [],
    });
    await expect(createPromise).resolves.toBe("ROOMC");
    expect(store.getState().room?.id).toBe("room-c");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("drops BOTH late superseded joinRoom(A) ROOM_JOINED events after A, A, B -> B, A, A", async () => {
    resetSocketStateMaps();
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

    const joinA1 = store.getState().joinRoom("ROOMA");
    const joinA2 = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA1 = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqA2 = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[2]?.[1] as { requestId?: string })?.requestId;
    expect(reqA1).toBeTruthy();
    expect(reqA2).toBeTruthy();
    expect(reqB).toBeTruthy();

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();
    expect(store.getState().room?.code).toBe("ROOMB");

    // First late ROOM_JOINED(A) must be dropped.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA1,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    // Second late ROOM_JOINED(A) must ALSO be dropped.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA2,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    await expect(joinA1).rejects.toThrow("Failed to join room");
    await expect(joinA2).rejects.toThrow("Failed to join room");
    expect(store.getState().room?.code).toBe("ROOMB");
    expect(store.getState().room?.id).toBe("room-b");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("rejects only joinRoom(A) on ERROR(A) and still resolves joinRoom(B) on ROOM_JOINED(B)", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");

    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    expect(joinCalls).toHaveLength(2);
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;
    expect(reqA).toBeTruthy();
    expect(reqB).toBeTruthy();
    expect(reqA).not.toBe(reqB);

    // ERROR for A must reject only A, NOT B.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_NOT_FOUND,
      message: "Room A not found",
      failedEvent: ClientEvent.JOIN_ROOM,
      requestId: reqA,
      roomCode: "ROOMA",
    });
    await expect(joinA).rejects.toThrow("Room A not found");

    // Unrelated error from another event must also NOT reject B.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INTERNAL_ERROR,
      message: "Create room failed",
      failedEvent: ClientEvent.CREATE_ROOM,
    });
    // Error lacking failedEvent/requestId/roomCode (e.g. WsValidationError on another event)
    // must NOT reject an in-flight joinRoom(B).
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_PAYLOAD,
      message: "Errors.INVALID_PAYLOAD",
      details: "topic: required",
    });

    // B receives ROOM_JOINED and resolves cleanly.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();
    expect(store.getState().room?.code).toBe("ROOMB");
    expect(store.getState().room?.id).toBe("room-b");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("drops superseded ROOM_JOINED(A1) and accepts ROOM_JOINED(A2) in A1 -> B -> A2 sequence using requestId", async () => {
    resetSocketStateMaps();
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

    const joinA1 = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinA2 = store.getState().joinRoom("ROOMA");

    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    expect(joinCalls).toHaveLength(3);
    const reqA1 = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;
    const reqA2 = (joinCalls[2]?.[1] as { requestId?: string })?.requestId;
    expect(reqA1).toBeTruthy();
    expect(reqB).toBeTruthy();
    expect(reqA2).toBeTruthy();
    expect(reqA1).not.toBe(reqA2);

    // Late A1 arrives first — must be dropped and NOT hydrate room-a-old or resolve A2.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a-old",
      code: "ROOMA",
      requestId: reqA1,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room).toBeNull();

    // Fresh A2 arrives — must hydrate room-a-new and resolve joinA2.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a-new",
      code: "ROOMA",
      requestId: reqA2,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA2).resolves.toBeUndefined();
    expect(store.getState().room?.id).toBe("room-a-new");

    // Late A1 is dropped by the connection listener, so joinA1's ACK sees an
    // unhydrated room and rejects with "Failed to join room". Because A2 is
    // still active for ROOMA, LEAVE_ROOM must NOT be emitted.
    await expect(joinA1).rejects.toThrow("Failed to join room");
    expect(socket.emit).not.toHaveBeenCalledWith(
      ClientEvent.LEAVE_ROOM,
      expect.anything(),
    );

    // Cleanly reject superseded B without triggering an unhandled rejection.
    const joinBAssertion = expect(joinB).rejects.toThrow("superseded B");
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_NOT_FOUND,
      message: "superseded B",
      failedEvent: ClientEvent.JOIN_ROOM,
      requestId: reqB,
      roomCode: "ROOMB",
    });
    await joinBAssertion;

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("preserves active matchmaking queue B when a late terminated MATCHMAKING_MATCHED for attempt A arrives", async () => {
    resetSocketStateMaps();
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

    // Attempt A's room is terminated.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-mm-a",
      matchId: "match-mm-a",
      reason: "EXPIRED",
      message: "Room A expired",
      terminatedAt: 1000,
    });

    // User starts a new matchmaking queue B.
    store.getState().joinMatchmaking("ALL");
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 5000,
      elapsedSeconds: 3,
      estimatedWaitSeconds: 20,
      playersInQueue: 7,
    });
    expect(store.getState().matchmaking.isQueued).toBe(true);

    // Late MATCHMAKING_MATCHED for terminated attempt A arrives; queue B must stay intact.
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-mm-a",
      roomCode: "MMA001",
      matchId: "match-mm-a",
    });

    expect(store.getState().matchmaking).toEqual({
      isQueued: true,
      queuedAt: 5000,
      elapsedSeconds: 3,
      estimatedWaitSeconds: 20,
      playersInQueue: 7,
      matchedRoomCode: null,
      matchedRoomId: null,
      matchedMatchId: null,
      queueAttemptId: expect.any(String),
    });

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears isQueued when ROOM_TERMINATED(A) arrives after joinMatchmaking() and before MATCHMAKING_STATUS of the same attempt A", async () => {
    resetSocketStateMaps();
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

    // User initiates attempt A.
    store.getState().joinMatchmaking("ALL");
    const queueAttemptId = store.getState().matchmaking.queueAttemptId;
    expect(queueAttemptId).toBeTruthy();

    // ROOM_TERMINATED(A) arrives before MATCHMAKING_STATUS(isQueued: true) of the same attempt A.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-same-a",
      matchId: "match-same-a",
      reason: "EXPIRED",
      message: "Room A expired",
      terminatedAt: 1000,
    });
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 1000,
      elapsedSeconds: 1,
      estimatedWaitSeconds: 15,
      playersInQueue: 4,
      queueAttemptId,
    });
    expect(store.getState().matchmaking.isQueued).toBe(true);

    // MATCHMAKING_MATCHED(A) for the same attempt A must clear isQueued so the modal does not hang.
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-same-a",
      roomCode: "SMA001",
      matchId: "match-same-a",
      queueAttemptId,
    });

    expect(store.getState().matchmaking.isQueued).toBe(false);
    expect(store.getState().matchmaking.queuedAt).toBeNull();
    expect(store.getState().matchmaking.elapsedSeconds).toBe(0);
    expect(store.getState().matchmaking.estimatedWaitSeconds).toBe(0);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not record or wipe active match A when MATCHMAKING_MATCHED(B) -> SNAPSHOT(A) -> ROOM_TERMINATED(B) occurs", async () => {
    resetSocketStateMaps();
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

    // 1. MATCHMAKING_MATCHED(B) sets matchmaking metadata to B (room stays null).
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-b",
      roomCode: "ROOMB9",
      matchId: "match-b",
    });

    // 2. SNAPSHOT(A) hydrates active match A while matchmaking metadata still points to B.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-a",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 1,
    });
    expect(store.getState().match?.id).toBe("match-a");
    expect(store.getState().matchmaking.matchedRoomId).toBe("room-b");

    // 3. ROOM_TERMINATED(B) arrives; must clear B's matchmaking target and blacklist B,
    // without wiping or blacklisting active match A.
    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-b",
      matchId: null,
      reason: "EXPIRED",
      message: "Room B expired",
      terminatedAt: 2000,
    });

    expect(store.getState().match?.id).toBe("match-a");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().matchmaking.matchedRoomId).toBeNull();
    expect(store.getState().matchmaking.matchedRoomCode).toBeNull();
    expect(store.getState().matchmaking.matchedMatchId).toBeNull();

    // Subsequent SNAPSHOT(A) still applies, while SNAPSHOT(B) stays blocked.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-a",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 2,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 3,
    });
    expect(store.getState().match?.id).toBe("match-a");
    expect(store.getState().match?.currentRoundNo).toBe(2);

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 1,
    });
    expect(store.getState().match?.id).toBe("match-a");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("terminates active match M using SNAPSHOT.roomId even when MATCHMAKING_MATCHED and ROOM_TERMINATED omit matchId", async () => {
    resetSocketStateMaps();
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

    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-r",
      roomCode: "ROOMR1",
      matchId: null,
    });
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-m",
      roomId: "room-r",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 1,
    });
    expect(store.getState().match?.roomId).toBe("room-r");

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-r",
      matchId: null,
      reason: "EXPIRED",
      message: "Room R expired",
      terminatedAt: 2000,
    });

    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().terminatedRoomId).toBe("room-r");
    expect(store.getState().terminatedMatchId).toBe("match-m");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("drops stale MATCHMAKING_STATUS and MATCHMAKING_MATCHED from a prior queueAttemptId while accepting the active attempt", async () => {
    resetSocketStateMaps();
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

    // Attempt 1
    store.getState().joinMatchmaking("SCIENCE");
    const firstAttemptId = store.getState().matchmaking.queueAttemptId;
    expect(firstAttemptId).toBeTruthy();

    // User cancels and re-queues as attempt 2
    store.getState().leaveMatchmaking();
    expect(store.getState().matchmaking.queueAttemptId).toBeNull();
    store.getState().joinMatchmaking("HISTORY");
    const secondAttemptId = store.getState().matchmaking.queueAttemptId;
    expect(secondAttemptId).toBeTruthy();
    expect(secondAttemptId).not.toBe(firstAttemptId);

    // Late status and matched events from attempt 1 must be ignored.
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 1000,
      elapsedSeconds: 5,
      estimatedWaitSeconds: 20,
      playersInQueue: 9,
      queueAttemptId: firstAttemptId,
    });
    expect(store.getState().matchmaking.isQueued).toBe(false);
    expect(store.getState().matchmaking.queueAttemptId).toBe(secondAttemptId);

    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-old",
      roomCode: "OLD111",
      matchId: "match-old",
      queueAttemptId: firstAttemptId,
    });
    expect(store.getState().matchmaking.matchedRoomId).toBeNull();
    expect(store.getState().match).toBeNull();

    // Active attempt 2 events apply normally.
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 2000,
      elapsedSeconds: 1,
      estimatedWaitSeconds: 24,
      playersInQueue: 4,
      queueAttemptId: secondAttemptId,
    });
    expect(store.getState().matchmaking.isQueued).toBe(true);
    expect(store.getState().matchmaking.playersInQueue).toBe(4);

    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-new",
      roomCode: "NEW222",
      matchId: "match-new",
      queueAttemptId: secondAttemptId,
    });
    expect(store.getState().matchmaking.matchedRoomId).toBe("room-new");
    expect(store.getState().matchmaking.matchedMatchId).toBe("match-new");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it.each([
    { code: ErrorCode.UNAUTHORIZED, message: "Session expired" },
    { code: ErrorCode.INVALID_TOKEN, message: "Invalid token" },
  ])(
    "rejects joinRoom immediately on uncorrelated $code error",
    async ({ code, message }) => {
      resetSocketStateMaps();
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

      const joinPromise = store.getState().joinRoom("ROOMA");
      socket.trigger(ServerEvent.ERROR, { code, message });
      await expect(joinPromise).rejects.toThrow(message);

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    },
  );

  it("drops late superseded requestIds beyond 16 switches while keeping latest active request accepted", () => {
    resetSocketStateMaps();
    beginJoinRoomRequest("ROOM0", "req-0");
    for (let i = 1; i <= 20; i += 1) {
      beginJoinRoomRequest(`ROOM${i}`, `req-${i}`);
    }

    // Oldest superseded request (>16 switches ago) must still be dropped.
    expect(consumeSupersededJoinRequest("req-0")).toBe(true);
    // Most recent active request must NOT be treated as superseded.
    expect(consumeSupersededJoinRequest("req-20")).toBe(false);
  });

  it("ignores stale finishJoinRoomRequest after clearJoinRoomTrackingState so new session tracking stays intact", () => {
    resetSocketStateMaps();
    beginJoinRoomRequest("ROOMA", "alice-req");
    // Simulate user switch / disconnect clearing tracking maps.
    clearJoinRoomTrackingState();
    // New session starts joining the same room code.
    beginJoinRoomRequest("ROOMA", "bob-req");
    // Alice's stale timeout/reject finishes late — must NOT clear Bob's entry.
    finishJoinRoomRequest("alice-req");
    // Bob switches to ROOMB, which must supersede Bob's ROOMA request.
    beginJoinRoomRequest("ROOMB", "bob-req-b");
    expect(consumeSupersededJoinRequest("bob-req")).toBe(true);
  });

  it("supersedes an in-flight joinRoom when leaveRoom is called so late ROOM_JOINED does not re-hydrate it", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinCall = socket.emit.mock.calls.find(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCall?.[1] as { requestId?: string })?.requestId;

    // User leaves before ROOM_JOINED(A) arrives.
    store.getState().leaveRoom("room-a");

    // Late ROOM_JOINED(A) must be dropped and must NOT re-hydrate room-a.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    await expect(joinA).rejects.toThrow("Failed to join room");
    expect(store.getState().room).toBeNull();
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.LEAVE_ROOM, {
      roomId: "room-a",
    });
    expect(
      socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      ),
    ).toHaveLength(1);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("ignores unrelated JOIN_ROOM errors while createRoom is awaiting ROOM_CREATED", async () => {
    resetSocketStateMaps();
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
      category: "GENERAL",
    });

    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_NOT_FOUND,
      message: "Late join error",
      failedEvent: ClientEvent.JOIN_ROOM,
      requestId: "stale-join-req",
      roomCode: "OLD123",
    });

    socket.trigger(ServerEvent.ROOM_CREATED, {
      roomId: "room-created-1",
      code: "NEW123",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      players: [],
    });

    await expect(createPromise).resolves.toBe("NEW123");
    expect(store.getState().room?.id).toBe("room-created-1");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("never drops server-initiated ROOM_JOINED without requestId even when prior join requests were superseded", () => {
    resetSocketStateMaps();
    beginJoinRoomRequest("ROOMA", "req-a1");
    beginJoinRoomRequest("ROOMB", "req-b");
    expect(consumeSupersededJoinRequest(undefined)).toBe(false);
    expect(consumeSupersededJoinRequest("req-a1")).toBe(true);
  });

  it("clears join tracking and pending matchmaking epoch when connect() replaces an unauthenticated live socket", async () => {
    resetSocketStateMaps();
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    const oldSocket = createFakeSocket();
    oldSocket.connected = true;
    store.setState({
      socket: oldSocket as never,
      accessToken: "alice-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isConnected: true,
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    beginJoinRoomRequest("ROOMA", "stale-req-a");
    beginJoinRoomRequest("ROOMB", "stale-req-b");
    markJoinMatchmakingEpoch();

    const newSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    newSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    expect(oldSocket.removeAllListeners).toHaveBeenCalled();
    expect(oldSocket.disconnect).toHaveBeenCalled();
    expect(consumeSupersededJoinRequest("stale-req-a")).toBe(true);
    expect(consumePendingJoinMatchmakingEpoch()).toBe(false);

    // Server-initiated restore ROOM_JOINED (no requestId) must hydrate room A.
    newSocket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(store.getState().room?.id).toBe("room-a");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("treats evicted activeJoinRequests entries (>128) as stale and never lets a late ROOM_JOINED overwrite a newer room", async () => {
    resetSocketStateMaps();
    for (let i = 0; i < 129; i += 1) {
      beginJoinRoomRequest("ROOMA", `same-${i}`);
    }
    beginJoinRoomRequest("ROOMB", "req-b");

    // Oldest entry (same-0) was evicted from the allowlist and must be treated
    // as stale, along with superseded same-128, while req-b stays valid.
    expect(consumeSupersededJoinRequest("same-0")).toBe(true);
    expect(consumeSupersededJoinRequest("same-128")).toBe(true);
    expect(consumeSupersededJoinRequest("req-b")).toBe(false);

    // End-to-end consumer proof: after 129 in-flight joinRoom("ROOMA") calls
    // followed by joinRoom("ROOMB"), a late ROOM_JOINED for the evicted first
    // ROOMA request must NOT replace ROOMB.
    resetSocketStateMaps();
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

    const roomAJoins: Promise<void>[] = [];
    for (let i = 0; i < 129; i += 1) {
      roomAJoins.push(store.getState().joinRoom("ROOMA"));
    }
    const joinB = store.getState().joinRoom("ROOMB");

    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const firstReqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[129]?.[1] as { requestId?: string })?.requestId;
    expect(firstReqA).toBeTruthy();
    expect(reqB).toBeTruthy();

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();
    expect(store.getState().room?.id).toBe("room-b");

    // Late ROOM_JOINED for evicted firstReqA must be treated as stale: leave
    // room-a, compensate room-b, and keep room-b hydrated.
    const firstJoinARejection = expect(roomAJoins[0]).rejects.toThrow(
      "Failed to join room",
    );
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: firstReqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await firstJoinARejection;
    expect(store.getState().room?.id).toBe("room-b");
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.LEAVE_ROOM, {
      roomId: "room-a",
    });

    // Cleanly reject the remaining pending ROOMA joins so no timers linger.
    const remainingAssertions = roomAJoins.slice(1).map((p, idx) => {
      const reqId = (joinCalls[idx + 1]?.[1] as { requestId?: string })
        ?.requestId;
      const assertion = expect(p).rejects.toThrow("cancelled");
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_NOT_FOUND,
        message: "cancelled",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: reqId,
        roomCode: "ROOMA",
      });
      return assertion;
    });
    await Promise.all(remainingAssertions);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("isolates ERROR by requestId for overlapping joinRoom calls on the same roomCode and ignores other-room errors without requestId", async () => {
    resetSocketStateMaps();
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

    const joinA1 = store.getState().joinRoom("ROOMA");
    const joinA2 = store.getState().joinRoom("ROOMA");

    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA1 = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqA2 = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;
    expect(reqA1).toBeTruthy();
    expect(reqA2).toBeTruthy();
    expect(reqA1).not.toBe(reqA2);

    // ERROR for another room without requestId must not reject A1 or A2.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_NOT_FOUND,
      message: "Other room not found",
      failedEvent: ClientEvent.JOIN_ROOM,
      roomCode: "OTHER",
    });

    // ERROR matching reqA1 must reject only A1, NOT A2.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.ROOM_FULL,
      message: "A1 failed",
      failedEvent: ClientEvent.JOIN_ROOM,
      requestId: reqA1,
      roomCode: "ROOMA",
    });
    await expect(joinA1).rejects.toThrow("A1 failed");

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA2,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA2).resolves.toBeUndefined();
    expect(store.getState().room?.id).toBe("room-a");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("preserves live match state on compensating ROOM_JOINED with unchanged room, match, and joinMode and requests delta snapshot", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();

    // Hydrate an active match in room-b with a real cursor and question.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 3,
      players: [
        { id: "alice", name: "Alice", status: PlayerStatus.ACTIVE, score: 30 },
      ],
      currentQuestion: {
        id: "q3",
        content: "2 + 2?",
        options: ["3", "4"],
      },
      roundEndTime: 999999,
      lastEventSeqNo: 12,
    });
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().lastSeenSeqNo).toBe(12);

    // Late superseded ROOM_JOINED(A) triggers compensating JOIN_ROOM(B).
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");

    const compCall = socket.emit.mock.calls.filter(
      ([event, payload]) =>
        event === ClientEvent.JOIN_ROOM &&
        (payload as { roomCode?: string; requestId?: string })?.roomCode ===
          "ROOMB" &&
        (payload as { requestId?: string })?.requestId !== reqB,
    )[0];
    const compReqId = (compCall?.[1] as { requestId?: string })?.requestId;
    expect(compReqId).toBeTruthy();

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: compReqId,
      hostId: "bob",
      hostVersion: 2,
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [{ playerId: "bob", playerName: "Bob", isOnline: true }],
    });

    // Live match state survives while room metadata refreshes + delta snapshot fires.
    expect(store.getState().room?.hostId).toBe("bob");
    expect(store.getState().room?.hostVersion).toBe(2);
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().match?.currentQuestion?.id).toBe("q3");
    expect(store.getState().lastSeenSeqNo).toBe(12);
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.REQUEST_SNAPSHOT, {
      matchId: "match-b",
      lastSeenSeqNo: 12,
    });

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("re-hydrates from cursor 0 when compensating ROOM_JOINED changes joinedAs or currentMatchId", async () => {
    resetSocketStateMaps();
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

    const joinA = store.getState().joinRoom("ROOMA");
    const joinB = store.getState().joinRoom("ROOMB");
    const joinCalls = socket.emit.mock.calls.filter(
      ([event]) => event === ClientEvent.JOIN_ROOM,
    );
    const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
    const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: reqB,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinB).resolves.toBeUndefined();

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 5,
    });

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      requestId: reqA,
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    await expect(joinA).rejects.toThrow("Failed to join room");

    const compCall = socket.emit.mock.calls.filter(
      ([event, payload]) =>
        event === ClientEvent.JOIN_ROOM &&
        (payload as { roomCode?: string; requestId?: string })?.roomCode ===
          "ROOMB" &&
        (payload as { requestId?: string })?.requestId !== reqB,
    )[0];
    const compReqId = (compCall?.[1] as { requestId?: string })?.requestId;

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      requestId: compReqId,
      hostId: "bob",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "SPECTATOR",
      players: [],
    });

    expect(store.getState().room?.joinMode).toBe("SPECTATOR");
    expect(store.getState().match).toBeNull();
    expect(store.getState().lastSeenSeqNo).toBe(0);
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.REQUEST_SNAPSHOT, {
      matchId: "match-b",
      lastSeenSeqNo: 0,
    });

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears room and dangling match state when compensating JOIN_ROOM fails with ROOM_FULL after JOIN_ROOM_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const joinA = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      const joinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
      const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.IN_GAME,
        maxPlayers: 10,
        currentMatchId: "match-b",
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinB).resolves.toBeUndefined();

      socket.trigger(ServerEvent.SNAPSHOT, {
        matchId: "match-b",
        roomId: "room-b",
        status: MatchStatus.ROUND_ACTIVE,
        currentRoundNo: 2,
        players: [],
        currentQuestion: null,
        roundEndTime: null,
        lastEventSeqNo: 6,
      });

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      const compCall = socket.emit.mock.calls.filter(
        ([event, payload]) =>
          event === ClientEvent.JOIN_ROOM &&
          (payload as { roomCode?: string; requestId?: string })?.roomCode ===
            "ROOMB" &&
          (payload as { requestId?: string })?.requestId !== reqB,
      )[0];
      const compReqId = (compCall?.[1] as { requestId?: string })?.requestId;
      expect(compReqId).toBeTruthy();

      await vi.advanceTimersByTimeAsync(JOIN_ROOM_TIMEOUT_MS);

      // Late ROOM_FULL error arriving after timeout must still clear room + match.
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_FULL,
        message: "Room B is full",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: compReqId,
        roomCode: "ROOMB",
      });

      expect(store.getState().room).toBeNull();
      expect(store.getState().match).toBeNull();
      expect(store.getState().lastSeenSeqNo).toBe(0);
      expect(store.getState().error).toBe("Room B is full");

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops late SNAPSHOT matching buffered ROOM_TERMINATED roomId when matchId was null", async () => {
    resetSocketStateMaps();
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
      roomId: "room-term-only",
      matchId: null,
      reason: "EXPIRED",
      message: "Room closed",
      terminatedAt: 1000,
    });

    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-term-only",
      roomId: "room-term-only",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 3,
    });

    expect(store.getState().match).toBeNull();
    expect(store.getState().roomTerminated).toBe(true);
    expect(store.getState().terminatedRoomId).toBe("room-term-only");
    expect(store.getState().terminatedMatchId).toBe("match-term-only");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("clears matchedRoomId when ROOM_TERMINATED arrives for that room while another room is active", async () => {
    resetSocketStateMaps();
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

    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-mm",
      roomCode: "MM0001",
      matchId: "match-mm",
    });
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-active",
      code: "ACTV01",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    socket.trigger(ServerEvent.ROOM_TERMINATED, {
      roomId: "room-mm",
      matchId: "match-mm",
      reason: "EXPIRED",
      message: "Matched room closed",
      terminatedAt: 2000,
    });

    expect(store.getState().room?.id).toBe("room-active");
    expect(store.getState().roomTerminated).toBe(false);
    expect(store.getState().matchmaking.matchedRoomId).toBeNull();
    expect(store.getState().matchmaking.matchedRoomCode).toBeNull();
    expect(store.getState().matchmaking.matchedMatchId).toBeNull();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not wipe active room B when leaveRoom(roomA) runs for a stale room", async () => {
    resetSocketStateMaps();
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

    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    store.getState().leaveRoom("room-a");

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.LEAVE_ROOM, {
      roomId: "room-a",
    });
    expect(store.getState().room?.id).toBe("room-b");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("drops late cancelled queueAttemptId events and unattributed idle MATCHMAKING_STATUS while a newer attempt is active", async () => {
    resetSocketStateMaps();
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

    store.getState().joinMatchmaking("SCIENCE");
    const attempt1 = store.getState().matchmaking.queueAttemptId;
    store.getState().leaveMatchmaking();
    expect(store.getState().matchmaking.queueAttemptId).toBeNull();

    // Late status and matched events for cancelled attempt1 must be ignored.
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: true,
      queuedAt: 1000,
      elapsedSeconds: 2,
      estimatedWaitSeconds: 20,
      playersInQueue: 5,
      queueAttemptId: attempt1,
    });
    socket.trigger(ServerEvent.MATCHMAKING_MATCHED, {
      roomId: "room-cancelled",
      roomCode: "CNCL01",
      matchId: "match-cancelled",
      queueAttemptId: attempt1,
    });
    expect(store.getState().matchmaking.isQueued).toBe(false);
    expect(store.getState().matchmaking.matchedRoomId).toBeNull();

    // Start attempt2; late unattributed idle status from LEAVE_MATCHMAKING must not wipe attempt2.
    store.getState().joinMatchmaking("HISTORY");
    const attempt2 = store.getState().matchmaking.queueAttemptId;
    socket.trigger(ServerEvent.MATCHMAKING_STATUS, {
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: 30,
      playersInQueue: 1,
      queueAttemptId: null,
    });
    expect(store.getState().matchmaking.queueAttemptId).toBe(attempt2);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("applies late compensating ROOM_JOINED after JOIN_ROOM_TIMEOUT_MS when no newer transition exists so joinMode matches server", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const joinA = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      const joinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
      const reqB = (joinCalls[1]?.[1] as { requestId?: string })?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.IN_GAME,
        maxPlayers: 10,
        currentMatchId: "match-b",
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinB).resolves.toBeUndefined();

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      const compCall = socket.emit.mock.calls.filter(
        ([event, payload]) =>
          event === ClientEvent.JOIN_ROOM &&
          (payload as { roomCode?: string; requestId?: string })?.roomCode ===
            "ROOMB" &&
          (payload as { requestId?: string })?.requestId !== reqB,
      )[0];
      const compReqId = (compCall?.[1] as { requestId?: string })?.requestId;
      expect(compReqId).toBeTruthy();

      await vi.advanceTimersByTimeAsync(JOIN_ROOM_TIMEOUT_MS);

      // Late server ACK arrives after timeout switching joinedAs to SPECTATOR.
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: compReqId,
        hostId: "bob",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.IN_GAME,
        maxPlayers: 10,
        currentMatchId: "match-b",
        countdownEndsAt: null,
        joinedAs: "SPECTATOR",
        players: [],
      });

      expect(store.getState().room?.joinMode).toBe("SPECTATOR");
      expect(store.getState().room?.hostId).toBe("bob");
      expect(socket.emit).toHaveBeenCalledWith(ClientEvent.REQUEST_SNAPSHOT, {
        matchId: "match-b",
        lastSeenSeqNo: 0,
      });

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending compensation timers and ignores late compensation errors once a fresh ROOM_JOINED confirms the same room", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const joinA = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      const initialJoinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA = (initialJoinCalls[0]?.[1] as { requestId?: string })
        ?.requestId;
      const reqB = (initialJoinCalls[1]?.[1] as { requestId?: string })
        ?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.IN_GAME,
        maxPlayers: 10,
        currentMatchId: "match-b",
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinB).resolves.toBeUndefined();

      // Late superseded ROOM_JOINED(A) triggers compensation JOIN_ROOM(B).
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      const compCall = socket.emit.mock.calls.filter(
        ([event, payload]) =>
          event === ClientEvent.JOIN_ROOM &&
          (payload as { roomCode?: string; requestId?: string })?.roomCode ===
            "ROOMB" &&
          (payload as { requestId?: string })?.requestId !== reqB,
      )[0];
      const compReqId = (compCall?.[1] as { requestId?: string })?.requestId;
      expect(compReqId).toBeTruthy();

      // Fresh joinRoom("ROOMB") succeeds before the compensation timer fires.
      const retryB = store.getState().joinRoom("ROOMB");
      const allJoinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const retryReqId = (allJoinCalls.at(-1)?.[1] as { requestId?: string })
        ?.requestId;
      expect(retryReqId).toBeTruthy();
      expect(retryReqId).not.toBe(compReqId);

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: retryReqId,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.IN_GAME,
        maxPlayers: 10,
        currentMatchId: "match-b",
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });
      await expect(retryB).resolves.toBeUndefined();
      expect(store.getState().room?.id).toBe("room-b");

      // Advance past compensation timeout + grace timer (16s -> 17s).
      await vi.advanceTimersByTimeAsync(2 * JOIN_ROOM_TIMEOUT_MS + 1000);
      expect(store.getState().room?.id).toBe("room-b");

      // Late error for the cancelled compensation must not wipe confirmed room B.
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_FULL,
        message: "Room is full",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: compReqId,
        roomCode: "ROOMB",
      });
      expect(store.getState().room?.id).toBe("room-b");

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles cross-room SNAPSHOT(B) arriving before ROOM_JOINED(B) for both requested and deferred flows", async () => {
    resetSocketStateMaps();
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

    // Start in room-a.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-a",
      code: "ROOMA",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.WAITING,
      maxPlayers: 10,
      currentMatchId: null,
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });

    // Unrequested cross-room SNAPSHOT(room-b) is deferred without corrupting room-a.
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-b",
      roomId: "room-b",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 1,
      players: [],
      currentQuestion: null,
      roundEndTime: null,
      lastEventSeqNo: 2,
    });
    expect(store.getState().room?.id).toBe("room-a");
    expect(store.getState().match).toBeNull();

    // When ROOM_JOINED(room-b) arrives afterwards, client re-requests snapshot for match-b.
    socket.trigger(ServerEvent.ROOM_JOINED, {
      roomId: "room-b",
      code: "ROOMB",
      hostId: "alice",
      roomType: "PRIVATE",
      roomStatus: RoomStatus.IN_GAME,
      maxPlayers: 10,
      currentMatchId: "match-b",
      countdownEndsAt: null,
      joinedAs: "PLAYER",
      players: [],
    });
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.REQUEST_SNAPSHOT, {
      matchId: "match-b",
      lastSeenSeqNo: 0,
    });

    // Now test explicitly requested cross-room SNAPSHOT(match-c) while still in room-b.
    store.getState().requestSnapshot("match-c", 0);
    socket.trigger(ServerEvent.SNAPSHOT, {
      matchId: "match-c",
      roomId: "room-c",
      status: MatchStatus.ROUND_ACTIVE,
      currentRoundNo: 2,
      players: [],
      currentQuestion: {
        id: "qc",
        content: "C?",
        options: ["1", "2"],
      },
      roundEndTime: null,
      lastEventSeqNo: 4,
    });
    expect(store.getState().room).toBeNull();
    expect(store.getState().match?.id).toBe("match-c");
    expect(store.getState().match?.roomId).toBe("room-c");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("opens a new socket and authenticates Bob when refreshAccessToken switches Alice -> Bob during reconnect", async () => {
    resetSocketStateMaps();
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

    const aliceSocket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    await Promise.resolve();
    aliceSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await expect(connectPromise).resolves.toBeUndefined();

    // Clear cached token so reconnect triggers refreshAccessToken().
    const bobSocket = createFakeSocket();
    ioState.nextSocket = bobSocket;
    store.setState({ accessToken: null });
    vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
      async () => {
        store.getState().disconnect();
        store.setState({
          accessToken: "bob-token",
          userId: "bob",
          username: "Bob",
          userRole: "GUEST",
          isAuthenticated: false,
        });
        return "bob-token";
      },
    );

    // First "connect" marks initial connection; second "connect" is the reconnect.
    aliceSocket.trigger("connect");
    aliceSocket.trigger("connect");
    await vi.waitFor(() =>
      expect(bobSocket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
        token: "bob-token",
      }),
    );

    expect(aliceSocket.disconnect).toHaveBeenCalled();
    expect(bobSocket).not.toBe(aliceSocket);

    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await vi.waitFor(() => expect(store.getState().isAuthenticated).toBe(true));
    expect(store.getState().userId).toBe("bob");
    expect(store.getState().socket).toBe(bobSocket);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("reconnects with a new socket for Bob when resolveConnectToken refreshes Alice -> Bob during connect()", async () => {
    resetSocketStateMaps();
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    store.setState({
      accessToken: null,
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    const aliceSocket = ioState.nextSocket!;
    const bobSocket = createFakeSocket();
    vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
      async () => {
        ioState.nextSocket = bobSocket;
        store.getState().disconnect();
        store.setState({
          accessToken: "bob-token",
          userId: "bob",
          username: "Bob",
          userRole: "GUEST",
          isAuthenticated: false,
        });
        return "bob-token";
      },
    );

    const connectPromise = store.getState().connect();
    await vi.waitFor(() =>
      expect(bobSocket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
        token: "bob-token",
      }),
    );
    expect(aliceSocket.disconnect).toHaveBeenCalled();
    bobSocket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "bob",
      username: "Bob",
    });
    await expect(connectPromise).resolves.toBeUndefined();
    expect(store.getState().isAuthenticated).toBe(true);
    expect(store.getState().userId).toBe("bob");
    expect(store.getState().socket).toBe(bobSocket);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("rejects connect() with Authentication required when refresh returns null and calls disconnect()", async () => {
    resetSocketStateMaps();
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    store.setState({
      accessToken: null,
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
      async () => {
        store.getState().disconnect("auth_failure");
        store.setState({
          accessToken: null,
          isAuthenticated: false,
          userId: null,
          username: null,
          userRole: null,
        });
        return null;
      },
    );

    await expect(store.getState().connect()).rejects.toThrow(
      "Authentication required",
    );
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().error).toBe("Authentication required");
  });

  it("does not set Authentication required error when connect() is explicitly disconnected during a transient null refresh", async () => {
    resetSocketStateMaps();
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    store.setState({
      accessToken: null,
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    let resolveRefresh!: (value: string | null) => void;
    vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    const connectPromise = store.getState().connect();
    await Promise.resolve();
    store.getState().disconnect();
    resolveRefresh(null);

    await expect(connectPromise).resolves.toBeUndefined();
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().error).toBeNull();
  });

  it("ignores stale null/rejected reconnect refresh when updateAuth() bumped authGeneration", async () => {
    resetSocketStateMaps();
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

    // Case 1: stale null after updateAuth() bumped authGeneration
    let resolveStaleNull!: (value: string | null) => void;
    store.setState({ accessToken: null });
    vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveStaleNull = resolve;
        }),
    );

    socket.trigger("connect"); // initial connect marker
    socket.trigger("connect"); // reconnect triggers refreshAccessToken

    const update1 = store.getState().updateAuth({
      accessToken: "alice-token-2",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await update1;

    socket.disconnect.mockClear();
    socket.removeAllListeners.mockClear();
    resolveStaleNull(null);
    await Promise.resolve();
    await Promise.resolve();

    expect(socket.removeAllListeners).not.toHaveBeenCalled();
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(socket);
    expect(store.getState().isConnected).toBe(true);
    expect(store.getState().isAuthenticated).toBe(true);

    // Case 2: stale rejection after updateAuth() bumped authGeneration
    let rejectStale!: (reason?: unknown) => void;
    store.setState({ accessToken: null });
    vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
      () =>
        new Promise<string | null>((_, reject) => {
          rejectStale = reject;
        }),
    );

    socket.trigger("connect");
    const update2 = store.getState().updateAuth({
      accessToken: "alice-token-3",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await update2;

    socket.disconnect.mockClear();
    socket.removeAllListeners.mockClear();
    rejectStale(new Error("stale refresh failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(socket.removeAllListeners).not.toHaveBeenCalled();
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(socket);
    expect(store.getState().isConnected).toBe(true);
    expect(store.getState().isAuthenticated).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("keeps the socket alive when reconnect refresh returns null (transient failure)", async () => {
    resetSocketStateMaps();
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

    store.setState({ accessToken: null });
    const refreshSpy = vi
      .spyOn(store.getState(), "refreshAccessToken")
      .mockResolvedValueOnce(null);

    socket.trigger("connect"); // initial connect marker
    socket.trigger("connect"); // reconnect triggers refreshAccessToken

    await vi.waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();

    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(socket.removeAllListeners).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(socket);
    expect(store.getState().isConnected).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("retries refreshAccessToken with bounded backoff on transient reconnect failure while socket stays connected", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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
      });

      const socket = ioState.nextSocket!;
      socket.connected = true;

      const connectPromise = store.getState().connect();
      await Promise.resolve();
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
      });
      await connectPromise;

      store.setState({ accessToken: null, isAuthenticated: false });
      const refreshSpy = vi
        .spyOn(store.getState(), "refreshAccessToken")
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("alice-token-recovered");
      socket.emit.mockClear();

      socket.trigger("connect"); // initial connect marker
      socket.trigger("connect"); // reconnect triggers attempt 0 -> returns null
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(socket.emit).not.toHaveBeenCalledWith(
        ClientEvent.AUTHENTICATE,
        expect.anything(),
      );

      // After 1000ms backoff, retry succeeds and emits AUTHENTICATE.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refreshSpy).toHaveBeenCalledTimes(2);
      expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
        token: "alice-token-recovered",
      });

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tears down the socket and sets auth error after exhausting MAX_REAUTH_REFRESH_RETRIES", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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
      });

      const socket = ioState.nextSocket!;
      socket.connected = true;

      const connectPromise = store.getState().connect();
      await Promise.resolve();
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
      });
      await connectPromise;

      store.setState({ accessToken: null, isAuthenticated: false });
      const refreshSpy = vi
        .spyOn(store.getState(), "refreshAccessToken")
        .mockResolvedValue(null);

      socket.trigger("connect"); // initial
      socket.trigger("connect"); // reconnect attempt 0
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_000); // attempt 1
      await vi.advanceTimersByTimeAsync(2_000); // attempt 2
      await vi.advanceTimersByTimeAsync(4_000); // attempt 3 -> exhausted

      expect(refreshSpy).toHaveBeenCalledTimes(4);
      expect(socket.disconnect).toHaveBeenCalled();
      expect(store.getState().socket).toBeNull();
      expect(store.getState().isConnected).toBe(false);
      expect(store.getState().error).toBe("Authentication required");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not re-mark room B for compensation when grace timer fires after ROOM_JOINED(B) confirmed B", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const connectPromise = store.getState().connect();
      const socket = ioState.nextSocket!;
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
      });
      await connectPromise;

      const joinA = store.getState().joinRoom("ROOMA");
      const reqA = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMA",
        )?.[1] as { requestId?: string }
      )?.requestId;

      const joinB = store.getState().joinRoom("ROOMB");
      const reqB = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMB",
        )?.[1] as { requestId?: string }
      )?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [{ playerId: "alice", playerName: "Alice", isOnline: true }],
      });
      await joinB;

      // Late superseded ROOM_JOINED(A) triggers compensation JOIN_ROOM(B).
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [{ playerId: "alice", playerName: "Alice", isOnline: true }],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      const compReqB = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMB" &&
            (payload as { requestId?: string })?.requestId !== reqB,
        )?.[1] as { requestId?: string }
      )?.requestId;
      expect(compReqB).toBeTruthy();

      // t = 8s: compReqB times out and schedules grace timer for t = 16s.
      await vi.advanceTimersByTimeAsync(8_000);

      // t = 9s: late ROOM_JOINED confirms B and clears the timeout marker.
      await vi.advanceTimersByTimeAsync(1_000);
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: compReqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [{ playerId: "alice", playerName: "Alice", isOnline: true }],
      });

      // t = 10s: user starts joinRoom(C).
      await vi.advanceTimersByTimeAsync(1_000);
      const joinC = store.getState().joinRoom("ROOMC");
      const reqC = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMC",
        )?.[1] as { requestId?: string }
      )?.requestId;

      // t = 16s: stale grace timer fires while C is pending; must NOT re-mark B.
      await vi.advanceTimersByTimeAsync(6_000);

      // t = 17s: joinRoom(C) fails; no extra compensation JOIN_ROOM for B may fire.
      await vi.advanceTimersByTimeAsync(1_000);
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_NOT_FOUND,
        message: "Room C not found",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: reqC,
        roomCode: "ROOMC",
      });
      await expect(joinC).rejects.toThrow("Room C not found");

      const compCallsForB = socket.emit.mock.calls.filter(
        ([event, payload]) =>
          event === ClientEvent.JOIN_ROOM &&
          (payload as { roomCode?: string })?.roomCode === "ROOMB" &&
          (payload as { requestId?: string })?.requestId !== reqB,
      );
      expect(compCallsForB).toHaveLength(1);
      expect(store.getState().room?.id).toBe("room-b");

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves recovery obligation when joinRoom(C) supersedes an active compensation JOIN_ROOM for B", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      const connectPromise = store.getState().connect();
      const socket = ioState.nextSocket!;
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
      });
      await connectPromise;

      const joinA = store.getState().joinRoom("ROOMA");
      const reqA = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMA",
        )?.[1] as { requestId?: string }
      )?.requestId;

      const joinB = store.getState().joinRoom("ROOMB");
      const reqB = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMB",
        )?.[1] as { requestId?: string }
      )?.requestId;

      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-b",
        code: "ROOMB",
        requestId: reqB,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [{ playerId: "alice", playerName: "Alice", isOnline: true }],
      });
      await joinB;

      // Late superseded ROOM_JOINED for A emits compensation JOIN_ROOM for B.
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [{ playerId: "alice", playerName: "Alice", isOnline: true }],
      });
      await expect(joinA).rejects.toThrow("Failed to join room");

      const compCallsBeforeC = socket.emit.mock.calls.filter(
        ([event, payload]) =>
          event === ClientEvent.JOIN_ROOM &&
          (payload as { roomCode?: string })?.roomCode === "ROOMB" &&
          (payload as { requestId?: string })?.requestId !== reqB,
      );
      expect(compCallsBeforeC).toHaveLength(1);

      // Starting joinRoom(C) supersedes compReqB before it settles; obligation must be retained.
      const joinC = store.getState().joinRoom("ROOMC");
      const reqC = (
        socket.emit.mock.calls.find(
          ([event, payload]) =>
            event === ClientEvent.JOIN_ROOM &&
            (payload as { roomCode?: string })?.roomCode === "ROOMC",
        )?.[1] as { requestId?: string }
      )?.requestId;

      // When joinRoom(C) fails, a new compensation JOIN_ROOM for B must be emitted.
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.ROOM_NOT_FOUND,
        message: "Room C not found",
        failedEvent: ClientEvent.JOIN_ROOM,
        requestId: reqC,
        roomCode: "ROOMC",
      });
      await expect(joinC).rejects.toThrow("Room C not found");

      const compCallsAfterC = socket.emit.mock.calls.filter(
        ([event, payload]) =>
          event === ClientEvent.JOIN_ROOM &&
          (payload as { roomCode?: string })?.roomCode === "ROOMB" &&
          (payload as { requestId?: string })?.requestId !== reqB,
      );
      expect(compCallsAfterC).toHaveLength(2);

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves active match B when leaveRoom(room-a) runs while room is null", async () => {
    resetSocketStateMaps();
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

    store.setState({
      room: null,
      match: {
        id: "match-b",
        roomId: "room-b",
        status: MatchStatus.ROUND_ACTIVE,
        currentRoundNo: 2,
        players: [],
        currentQuestion: null,
        roundEndTime: null,
      },
      lastSeenSeqNo: 12,
    });

    store.getState().leaveRoom("room-a");

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.LEAVE_ROOM, {
      roomId: "room-a",
    });
    expect(store.getState().match?.id).toBe("match-b");
    expect(store.getState().lastSeenSeqNo).toBe(12);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not apply buffered ROOM_TERMINATED(A) over active match B when a superseded ROOM_JOINED(A) arrives late", async () => {
    vi.useFakeTimers();
    try {
      resetSocketStateMaps();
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

      // Start join A, then supersede it with join B so reqA is no longer active.
      const joinA = store.getState().joinRoom("ROOMA");
      const joinB = store.getState().joinRoom("ROOMB");
      void joinA.catch(() => undefined);
      void joinB.catch(() => undefined);
      const joinCalls = socket.emit.mock.calls.filter(
        ([event]) => event === ClientEvent.JOIN_ROOM,
      );
      const reqA = (joinCalls[0]?.[1] as { requestId?: string })?.requestId;
      expect(reqA).toBeTruthy();

      // Buffer ROOM_TERMINATED(A) while room and match are null.
      socket.trigger(ServerEvent.ROOM_TERMINATED, {
        roomId: "room-a",
        matchId: "match-a",
        reason: "ADMIN",
        message: "Room A terminated",
      });

      // SNAPSHOT(B) hydrates active match B while room stays null.
      socket.trigger(ServerEvent.SNAPSHOT, {
        matchId: "match-b",
        roomId: "room-b",
        status: MatchStatus.ROUND_ACTIVE,
        currentRoundNo: 1,
        players: [],
        currentQuestion: null,
        roundEndTime: null,
        lastEventSeqNo: 3,
      });
      expect(store.getState().room).toBeNull();
      expect(store.getState().match?.id).toBe("match-b");

      // Late superseded ROOM_JOINED(A) must not wipe match B.
      socket.trigger(ServerEvent.ROOM_JOINED, {
        roomId: "room-a",
        code: "ROOMA",
        requestId: reqA,
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.FINISHED,
        maxPlayers: 10,
        currentMatchId: "match-a",
        countdownEndsAt: null,
        joinedAs: "PLAYER",
        players: [],
      });

      expect(store.getState().match?.id).toBe("match-b");
      expect(store.getState().roomTerminated).toBe(false);

      // Late ROOM_CREATED for already-recorded terminated room A must still be ignored.
      socket.trigger(ServerEvent.ROOM_CREATED, {
        roomId: "room-a",
        code: "ROOMA",
        hostId: "alice",
        roomType: "PRIVATE",
        roomStatus: RoomStatus.WAITING,
        maxPlayers: 10,
        currentMatchId: null,
        joinedAs: "PLAYER",
        players: [],
      });
      expect(store.getState().room).toBeNull();
      expect(store.getState().match?.id).toBe("match-b");

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
      await vi.advanceTimersByTimeAsync(JOIN_ROOM_TIMEOUT_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForAuthAck bounds initial disconnected wait with CONNECT_TIMEOUT_MS and switches to AUTH_TIMEOUT_MS on connect", async () => {
    vi.useFakeTimers();
    try {
      // Case 1: connect never fires -> rejects after CONNECT_TIMEOUT_MS (not AUTH_TIMEOUT_MS)
      const neverConnectSocket = createFakeSocket();
      neverConnectSocket.connected = false;
      const neverConnectPromise = waitForAuthAck(
        neverConnectSocket as unknown as import("socket.io-client").Socket,
        "alice",
      );
      const neverConnectRejection = expect(neverConnectPromise).rejects.toThrow(
        "Connection timed out",
      );

      await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 100);
      await Promise.resolve();
      expect(neverConnectSocket.off).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
      await neverConnectRejection;
      expect(neverConnectSocket.off).toHaveBeenCalledWith(
        "connect",
        expect.any(Function),
      );

      // Case 2: connect fires at CONNECT_TIMEOUT_MS - AUTH_TIMEOUT_MS / 2 ->
      // clears connect timer, stays pending past CONNECT_TIMEOUT_MS, and only
      // rejects with "Authentication timed out" after AUTH_TIMEOUT_MS from connect.
      const delayedConnectSocket = createFakeSocket();
      delayedConnectSocket.connected = false;
      let delayedSettled = false;
      const delayedPromise = waitForAuthAck(
        delayedConnectSocket as unknown as import("socket.io-client").Socket,
        "alice",
      );
      delayedPromise.then(
        () => {
          delayedSettled = true;
        },
        () => {
          delayedSettled = true;
        },
      );
      const delayedRejection = expect(delayedPromise).rejects.toThrow(
        "Authentication timed out",
      );

      await vi.advanceTimersByTimeAsync(
        CONNECT_TIMEOUT_MS - AUTH_TIMEOUT_MS / 2,
      );
      delayedConnectSocket.trigger("connect");
      // Cross CONNECT_TIMEOUT_MS boundary without reaching AUTH_TIMEOUT_MS since connect.
      await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS / 2 + 100);
      await Promise.resolve();
      expect(delayedSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS / 2);
      await delayedRejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForAuthAck rejects immediately and clears timers on abort, disconnect, and reconnect_failed while disconnected", async () => {
    vi.useFakeTimers();
    try {
      // AbortSignal cancellation
      const abortedSocket = createFakeSocket();
      abortedSocket.connected = false;
      const controller = new AbortController();
      const abortPromise = waitForAuthAck(
        abortedSocket as unknown as import("socket.io-client").Socket,
        "alice",
        controller.signal,
      );
      controller.abort();
      await expect(abortPromise).rejects.toThrow("Authentication cancelled");
      expect(vi.getTimerCount()).toBe(0);

      // Disconnect event
      const disconnectSocket = createFakeSocket();
      disconnectSocket.connected = false;
      const disconnectPromise = waitForAuthAck(
        disconnectSocket as unknown as import("socket.io-client").Socket,
        "alice",
      );
      disconnectSocket.trigger("disconnect");
      await expect(disconnectPromise).rejects.toThrow(
        "Disconnected before authentication completed",
      );
      expect(vi.getTimerCount()).toBe(0);

      // Manager reconnect_failed event
      const managerListeners = new Map<string, Set<Listener>>();
      const reconnectSocket = {
        ...createFakeSocket(),
        connected: false,
        io: {
          on: vi.fn((event: string, fn: Listener) => {
            if (!managerListeners.has(event)) {
              managerListeners.set(event, new Set());
            }
            managerListeners.get(event)!.add(fn);
          }),
          off: vi.fn((event: string, fn: Listener) => {
            managerListeners.get(event)?.delete(fn);
          }),
        },
      };
      const reconnectPromise = waitForAuthAck(
        reconnectSocket as unknown as import("socket.io-client").Socket,
        "alice",
      );
      managerListeners.get("reconnect_failed")?.forEach((fn) => fn());
      await expect(reconnectPromise).rejects.toThrow("Reconnection failed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes once instead of logging out when reauthenticateOnReconnect hits INVALID_TOKEN with a stale cached accessToken", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    const refreshSpy = vi
      .spyOn(store.getState(), "refreshAccessToken")
      .mockImplementation(async () => {
        store.setState({ accessToken: "fresh-token" });
        return "fresh-token";
      });

    store.setState({
      accessToken: "stale-token",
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
    socket.trigger("connect");
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await connectPromise;
    socket.emit.mockClear();

    // Simulate reconnect while expired token is still cached in memory.
    socket.trigger("connect");
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "stale-token",
    });

    // Server rejects stale token -> must refresh once and re-emit, not disconnect.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired",
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "fresh-token",
    });

    // If the freshly minted token is STILL rejected, now tear down and logout.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Still invalid",
    });
    expect(socket.disconnect).toHaveBeenCalled();
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("waitForAuthAck clears timer/listeners on abort and rejects on disconnect/reconnect_failed while connected", async () => {
    vi.useFakeTimers();
    try {
      const abortSocket = createFakeSocket();
      abortSocket.connected = true;
      const controller = new AbortController();
      const abortPromise = waitForAuthAck(
        abortSocket as unknown as import("socket.io-client").Socket,
        "alice",
        controller.signal,
      );
      expect(vi.getTimerCount()).toBe(1);
      controller.abort();
      await expect(abortPromise).rejects.toThrow("Authentication cancelled");
      expect(vi.getTimerCount()).toBe(0);
      expect(abortSocket.off).toHaveBeenCalledWith(
        ServerEvent.AUTHENTICATED,
        expect.any(Function),
      );
      expect(abortSocket.off).toHaveBeenCalledWith(
        ServerEvent.ERROR,
        expect.any(Function),
      );

      const disconnectSocket = createFakeSocket();
      disconnectSocket.connected = true;
      const disconnectPromise = waitForAuthAck(
        disconnectSocket as unknown as import("socket.io-client").Socket,
        "alice",
      );
      disconnectSocket.trigger("disconnect");
      await expect(disconnectPromise).rejects.toThrow(
        "Disconnected before authentication completed",
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps in-flight connect() alive when reconnect hits INVALID_TOKEN and refreshes stale cached token once", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    const refreshSpy = vi
      .spyOn(store.getState(), "refreshAccessToken")
      .mockImplementation(async () => {
        store.setState({ accessToken: "fresh-token" });
        return "fresh-token";
      });

    store.setState({
      accessToken: "stale-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    const socket = ioState.nextSocket!;
    let connectSettled = false;
    const connectPromise = store
      .getState()
      .connect()
      .finally(() => {
        connectSettled = true;
      });
    await Promise.resolve();
    socket.trigger("connect");
    // Simulate a transient disconnect + reconnect before initial AUTHENTICATED arrives
    socket.trigger("disconnect", "transport close");
    socket.trigger("connect");
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired",
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(connectSettled).toBe(false);
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(socket);
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "fresh-token",
    });

    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await connectPromise;
    expect(store.getState().isAuthenticated).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("pauses AUTH_TIMEOUT_MS while stale token refresh is in flight and restarts it when emitting the refreshed token", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    let resolveRefresh!: (token: string | null) => void;
    const refreshPromise = new Promise<string | null>((resolve) => {
      resolveRefresh = resolve;
    });
    vi.spyOn(store.getState(), "refreshAccessToken").mockReturnValue(
      refreshPromise,
    );

    store.setState({
      accessToken: "stale-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    const socket = ioState.nextSocket!;
    let connectSettled = false;
    const connectPromise = store
      .getState()
      .connect()
      .finally(() => {
        connectSettled = true;
      });
    await Promise.resolve();
    socket.trigger("connect");

    // Advance near the end of the initial AUTH_TIMEOUT_MS window.
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS - 100);
    socket.trigger("disconnect", "transport close");
    socket.trigger("connect");
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired",
    });

    // While refresh is still in flight, crossing AUTH_TIMEOUT_MS must NOT tear down the socket.
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 500);
    expect(connectSettled).toBe(false);
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(socket);

    // Refresh completes -> emits fresh token and restarts a fresh AUTH_TIMEOUT_MS window.
    store.setState({ accessToken: "fresh-token" });
    resolveRefresh("fresh-token");
    await Promise.resolve();
    await Promise.resolve();
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "fresh-token",
    });

    // Still alive just before the new AUTH_TIMEOUT_MS window elapses.
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS - 100);
    expect(connectSettled).toBe(false);

    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await connectPromise;
    expect(store.getState().isAuthenticated).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("rejects connect() with Authentication timed out after AUTH_TIMEOUT_MS if refreshed token receives no AUTHENTICATED", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    let resolveRefresh!: (token: string | null) => void;
    vi.spyOn(store.getState(), "refreshAccessToken").mockReturnValue(
      new Promise<string | null>((resolve) => {
        resolveRefresh = resolve;
      }),
    );

    store.setState({
      accessToken: "stale-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    const socket = ioState.nextSocket!;
    const connectPromise = store.getState().connect();
    const connectRejection = expect(connectPromise).rejects.toThrow(
      "Authentication timed out",
    );
    await Promise.resolve();
    socket.trigger("connect");

    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS - 100);
    socket.trigger("disconnect", "transport close");
    socket.trigger("connect");
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired",
    });

    // Refresh completes -> emits fresh token and restarts AUTH_TIMEOUT_MS.
    store.setState({ accessToken: "fresh-token" });
    resolveRefresh("fresh-token");
    await Promise.resolve();
    await Promise.resolve();
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "fresh-token",
    });

    // No AUTHENTICATED arrives -> must time out after AUTH_TIMEOUT_MS.
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);
    await connectRejection;
    expect(socket.disconnect).toHaveBeenCalled();
    expect(store.getState().socket).toBeNull();
  });

  it("waitForAuthAck normalizes same-realm AbortError to 'Authentication cancelled' and preserves explicit Error messages", async () => {
    const abortSocket = createFakeSocket();
    abortSocket.connected = true;
    const defaultAbort = new AbortController();
    const defaultPromise = waitForAuthAck(
      abortSocket as unknown as import("socket.io-client").Socket,
      "alice",
      defaultAbort.signal,
    );
    const sameRealmAbortError = new Error("This operation was aborted");
    sameRealmAbortError.name = "AbortError";
    defaultAbort.abort(sameRealmAbortError);
    await expect(defaultPromise).rejects.toThrow("Authentication cancelled");

    const customAbortSocket = createFakeSocket();
    customAbortSocket.connected = true;
    const customAbort = new AbortController();
    const customPromise = waitForAuthAck(
      customAbortSocket as unknown as import("socket.io-client").Socket,
      "alice",
      customAbort.signal,
    );
    customAbort.abort(new Error("Custom abort reason"));
    await expect(customPromise).rejects.toThrow("Custom abort reason");
  });

  it("ignores a second INVALID_TOKEN from the old token while stale token refresh is still in flight", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    let resolveRefresh!: (token: string | null) => void;
    const refreshPromise = new Promise<string | null>((resolve) => {
      resolveRefresh = resolve;
    });
    const refreshSpy = vi
      .spyOn(store.getState(), "refreshAccessToken")
      .mockReturnValue(refreshPromise);

    store.setState({
      accessToken: "stale-token",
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
    socket.trigger("connect");
    socket.trigger("connect");

    // Two INVALID_TOKEN replies for the stale token while refresh is still pending
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired (1)",
    });
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired (2)",
    });

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(store.getState().socket).toBe(socket);

    store.setState({ accessToken: "fresh-token" });
    resolveRefresh("fresh-token");
    await Promise.resolve();
    await Promise.resolve();

    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "fresh-token",
    });

    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await connectPromise;
    expect(store.getState().isAuthenticated).toBe(true);

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not ignore INVALID_TOKEN for a newer updateAuth() generation reusing the same socket during an old stale-token refresh", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    let resolveRefresh!: (token: string | null) => void;
    const refreshPromise = new Promise<string | null>((resolve) => {
      resolveRefresh = resolve;
    });
    vi.spyOn(store.getState(), "refreshAccessToken").mockReturnValue(
      refreshPromise,
    );

    store.setState({
      accessToken: "stale-token",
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
    socket.trigger("connect");
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await connectPromise;
    socket.emit.mockClear();

    // Reconnect with stale token starts refresh in gen N.
    socket.trigger("connect");
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired",
    });

    // Same-user updateAuth() bumps authGeneration to N+1 and reuses the same socket.
    const updatePromise = store.getState().updateAuth({
      accessToken: "new-bad-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });

    // Late resolution of old refresh must not keep stale guard active or emit stale token.
    resolveRefresh("late-old-token");
    await Promise.resolve();
    await Promise.resolve();

    // Reject the new updateAuth token -> handleSocketError must tear down and clear auth state.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "New token rejected",
    });

    await expect(updatePromise).rejects.toThrow("New token rejected");
    expect(socket.emit).not.toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "late-old-token",
    });
    expect(socket.disconnect).toHaveBeenCalled();
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().error).toBe("New token rejected");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not ignore INVALID_TOKEN for a newer updateAuth() generation while an old stale-token refresh is still pending", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    let resolveRefresh!: (token: string | null) => void;
    const refreshPromise = new Promise<string | null>((resolve) => {
      resolveRefresh = resolve;
    });
    vi.spyOn(store.getState(), "refreshAccessToken").mockReturnValue(
      refreshPromise,
    );

    store.setState({
      accessToken: "stale-token",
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
    socket.trigger("connect");
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await connectPromise;
    socket.emit.mockClear();

    // Reconnect with stale token starts refresh in gen N (still pending).
    socket.trigger("connect");
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "Token expired",
    });

    // Same-user updateAuth() bumps authGeneration to N+1 and reuses the same socket.
    const updatePromise = store.getState().updateAuth({
      accessToken: "new-bad-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });

    // Reject the new token BEFORE the old refresh settles -> must tear down immediately.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "New token rejected",
    });

    await expect(updatePromise).rejects.toThrow("New token rejected");
    expect(socket.disconnect).toHaveBeenCalled();
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().error).toBe("New token rejected");

    // Late resolution of old refresh must not emit the stale token.
    resolveRefresh("late-old-token");
    await Promise.resolve();
    await Promise.resolve();

    expect(socket.emit).not.toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "late-old-token",
    });

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("does not intercept INVALID_TOKEN for a newer updateAuth() generation reusing the same socket before the old token fails", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));

    const refreshSpy = vi
      .spyOn(store.getState(), "refreshAccessToken")
      .mockResolvedValue("unexpected-cookie-token");

    store.setState({
      accessToken: "stale-token",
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
    socket.trigger("connect");
    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
    });
    await connectPromise;
    socket.emit.mockClear();

    // Reconnect emits stale token in gen N (sets usedStateTokenForReauth),
    // but no INVALID_TOKEN reply has arrived yet.
    socket.trigger("connect");
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "stale-token",
    });

    // Same-user updateAuth() bumps authGeneration to N+1 and reuses the socket.
    const updatePromise = store.getState().updateAuth({
      accessToken: "new-bad-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });

    // Reject the new token -> must tear down immediately, NOT trigger cookie refresh.
    socket.trigger(ServerEvent.ERROR, {
      code: ErrorCode.INVALID_TOKEN,
      message: "New token rejected",
    });

    await expect(updatePromise).rejects.toThrow("New token rejected");
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(socket.disconnect).toHaveBeenCalled();
    expect(store.getState().socket).toBeNull();
    expect(store.getState().isAuthenticated).toBe(false);
    expect(store.getState().error).toBe("New token rejected");

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });

  it("waitForAuthAck arms CONNECT_TIMEOUT_MS on transient disconnect even while paused and restarts timeout when reconnecting with a cached token", async () => {
    vi.useFakeTimers();
    try {
      const sock = createFakeSocket();
      sock.connected = true;
      sock.active = true;
      let ctrl: { pause: () => void; restart: () => void } | undefined;
      const promise = waitForAuthAck(
        sock as unknown as import("socket.io-client").Socket,
        "alice",
        undefined,
        {
          registerTimeoutControl: (c) => {
            ctrl = c;
          },
        },
      );
      const rejection = expect(promise).rejects.toThrow("Connection timed out");

      ctrl!.pause();
      // Transient transport disconnect while paused must still be bounded.
      sock.connected = false;
      sock.trigger("disconnect", "transport close");

      await vi.advanceTimersByTimeAsync(45_000);
      await rejection;

      // Also verify restart() unpauses waitForAuthAck in reauthenticateOnReconnect's cached-token branch
      const store = create<SocketState>((...a) => ({
        ...createConnectionSlice(...a),
        ...createAuthSlice(...a),
        ...createRoomSlice(...a),
        ...createMatchSlice(...a),
        ...createCardSlice(...a),
      }));
      vi.spyOn(store.getState(), "refreshAccessToken").mockReturnValue(
        new Promise<string | null>(() => undefined),
      );
      store.setState({
        accessToken: "stale-token",
        userId: "alice",
        username: "Alice",
        userRole: "GUEST",
        isAuthenticated: false,
        heartbeatInterval: null,
        error: null,
      });
      const socket = ioState.nextSocket!;
      const connectPromise = store.getState().connect();
      const connectRejection = expect(connectPromise).rejects.toThrow(
        "Authentication timed out",
      );
      await Promise.resolve();
      socket.connected = true;
      socket.trigger("connect");
      // First connect emits AUTHENTICATE, then simulate reconnect with stale token -> INVALID_TOKEN pauses timeout.
      socket.trigger("connect");
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Stale token",
      });
      // Cache gets populated before the hanging refresh settles, then reconnect runs cached-token branch.
      store.setState({ accessToken: "cached-fresh-token" });
      socket.trigger("connect");
      await vi.advanceTimersByTimeAsync(5_000);
      await connectRejection;
      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForAuthAck clears connect timer when socket reconnects while paused without arming auth timeout", async () => {
    vi.useFakeTimers();
    try {
      const sock = createFakeSocket();
      sock.connected = true;
      sock.active = true;
      let ctrl: { pause: () => void; restart: () => void } | undefined;
      let settled = false;
      const promise = waitForAuthAck(
        sock as unknown as import("socket.io-client").Socket,
        "alice",
        undefined,
        {
          registerTimeoutControl: (c) => {
            ctrl = c;
          },
        },
      ).finally(() => {
        settled = true;
      });

      ctrl!.pause();
      sock.connected = false;
      sock.trigger("disconnect", "transport close");

      // Reconnect before CONNECT_TIMEOUT_MS while refresh is still paused.
      await vi.advanceTimersByTimeAsync(5_000);
      sock.connected = true;
      sock.trigger("connect");

      // Neither CONNECT_TIMEOUT_MS nor AUTH_TIMEOUT_MS should fire while paused & connected.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);

      sock.trigger(ServerEvent.AUTHENTICATED, { userId: "alice" });
      await expect(promise).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates a fallback waitForAuthAck when reconnect token refresh completes after connect() already deleted authTimeoutControls", async () => {
    vi.useFakeTimers();
    try {
      const store = create<SocketState>((...a) => ({
        ...createConnectionSlice(...a),
        ...createAuthSlice(...a),
        ...createRoomSlice(...a),
        ...createMatchSlice(...a),
        ...createCardSlice(...a),
      }));
      vi.spyOn(store.getState(), "refreshAccessToken").mockResolvedValue(
        "refreshed-after-connect",
      );
      store.setState({
        accessToken: "initial-token",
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
      socket.connected = true;
      socket.trigger("connect");
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
        role: "GUEST",
      });
      await connectPromise;

      // Simulate later reconnect where connect()'s finally already deleted authTimeoutControls.
      store.setState({ isAuthenticated: false });
      socket.trigger("connect");
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Expired token",
      });
      await Promise.resolve();
      await Promise.resolve();

      // Refreshed token was sent, and without an ACK the fallback waitForAuthAck times out at AUTH_TIMEOUT_MS.
      expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
        token: "refreshed-after-connect",
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.getState().isAuthenticated).toBe(false);
      expect(store.getState().socket).toBeNull();
      expect(store.getState().error).toBe("Authentication timed out");

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale token errors on fallback waitForAuthAck during recovery refresh and keeps timeout after emitting refreshed token", async () => {
    vi.useFakeTimers();
    try {
      const store = create<SocketState>((...a) => ({
        ...createConnectionSlice(...a),
        ...createAuthSlice(...a),
        ...createRoomSlice(...a),
        ...createMatchSlice(...a),
        ...createCardSlice(...a),
      }));

      let resolveRecoveryRefresh!: (token: string) => void;
      const refreshSpy = vi
        .spyOn(store.getState(), "refreshAccessToken")
        .mockImplementationOnce(async () => {
          store.setState({ accessToken: "first-refreshed-token" });
          return "first-refreshed-token";
        })
        .mockImplementationOnce(
          () =>
            new Promise<string>((resolve) => {
              resolveRecoveryRefresh = (token) => {
                store.setState({ accessToken: token });
                resolve(token);
              };
            }),
        );

      store.setState({
        accessToken: "initial-token",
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
      socket.connected = true;
      socket.trigger("connect");
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
        role: "GUEST",
      });
      await connectPromise;

      // Reconnect after connect() deleted authTimeoutControls -> registers fallback waitForAuthAck.
      store.setState({ isAuthenticated: false });
      socket.trigger("connect");
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Expired initial token",
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
        token: "first-refreshed-token",
      });

      // Transient disconnect + reconnect while fallback waitForAuthAck is still pending:
      // reauthenticateOnReconnect uses the cached token and arms usedStateTokenForReauth.
      socket.active = true;
      socket.connected = false;
      socket.trigger("disconnect", "transport close");
      socket.connected = true;
      socket.trigger("connect");

      // Server rejects the cached token -> handleSocketError starts recovery refresh
      // and pauses the fallback waiter. A second INVALID_TOKEN arrives while refresh is in flight.
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Expired cached token",
      });
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Duplicate expired token error",
      });
      await Promise.resolve();

      expect(refreshSpy).toHaveBeenCalledTimes(2);
      expect(store.getState().socket).toBe(socket);
      expect(socket.disconnect).toHaveBeenCalledTimes(0);

      // Wait longer than AUTH_TIMEOUT_MS while refresh is paused -> socket must remain open.
      await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 1_000);
      expect(store.getState().socket).toBe(socket);
      expect(socket.disconnect).toHaveBeenCalledTimes(0);

      // Complete recovery refresh -> emits new token and restarts AUTH_TIMEOUT_MS.
      resolveRecoveryRefresh("second-refreshed-token");
      await Promise.resolve();
      await Promise.resolve();
      expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
        token: "second-refreshed-token",
      });

      // Without an ACK, the restarted fallback timeout closes the socket at AUTH_TIMEOUT_MS.
      await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS - 1);
      expect(store.getState().socket).toBe(socket);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.getState().socket).toBeNull();
      expect(store.getState().isAuthenticated).toBe(false);
      expect(store.getState().error).toBe("Authentication timed out");

      const hb = store.getState().heartbeatInterval;
      if (hb) clearInterval(hb);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects connect() with 'Authentication required' when reconnect recovery refresh exhausts retries while paused", async () => {
    vi.useFakeTimers();
    try {
      const store = create<SocketState>((...a) => ({
        ...createConnectionSlice(...a),
        ...createAuthSlice(...a),
        ...createRoomSlice(...a),
        ...createMatchSlice(...a),
        ...createCardSlice(...a),
      }));

      const refreshSpy = vi
        .spyOn(store.getState(), "refreshAccessToken")
        .mockResolvedValue(null);

      store.setState({
        accessToken: "stale-token",
        userId: "alice",
        username: "Alice",
        userRole: "GUEST",
        isAuthenticated: false,
        heartbeatInterval: null,
        error: null,
      });

      const connectPromise = store.getState().connect();
      const connectAssertion = expect(connectPromise).rejects.toThrow(
        "Authentication required",
      );
      await Promise.resolve();
      const socket = ioState.nextSocket!;
      socket.connected = true;
      socket.trigger("connect");

      // Reconnect emits stale token -> INVALID_TOKEN pauses waitForAuthAck and retries refresh.
      socket.trigger("connect");
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Expired stale token",
      });

      await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000 + 100);
      await connectAssertion;

      expect(refreshSpy).toHaveBeenCalledTimes(4);
      expect(store.getState().socket).toBeNull();
      expect(store.getState().error).toBe("Authentication required");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps updateAuth() socket alive across transient reconnect INVALID_TOKEN while stale-token refresh recovers", async () => {
    vi.useFakeTimers();
    try {
      const store = create<SocketState>((...a) => ({
        ...createConnectionSlice(...a),
        ...createAuthSlice(...a),
        ...createRoomSlice(...a),
        ...createMatchSlice(...a),
        ...createCardSlice(...a),
      }));

      // First establish a connected socket in the store.
      store.setState({
        accessToken: "initial-token",
        userId: "alice",
        username: "Alice",
        userRole: "GUEST",
        isAuthenticated: true,
        heartbeatInterval: null,
        error: null,
      });
      const connectPromise = store.getState().connect();
      await Promise.resolve();
      const socket = ioState.nextSocket!;
      socket.connected = true;
      socket.trigger("connect");
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
        role: "GUEST",
      });
      await connectPromise;

      let resolveRefresh!: (token: string | null) => void;
      const refreshSpy = vi
        .spyOn(store.getState(), "refreshAccessToken")
        .mockImplementationOnce(
          () =>
            new Promise<string | null>((resolve) => {
              resolveRefresh = resolve;
            }),
        );

      const updatePromise = store.getState().updateAuth({
        accessToken: "cached-token",
        userId: "alice",
        username: "Alice",
        userRole: "GUEST",
      });

      // Transient reconnect emits cached-token -> INVALID_TOKEN starts recovery refresh.
      socket.trigger("disconnect", "transport close");
      socket.trigger("connect");
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Expired cached token",
      });

      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(socket.disconnect).not.toHaveBeenCalled();

      resolveRefresh("fresh-token");
      await Promise.resolve();
      await Promise.resolve();

      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
        role: "GUEST",
      });
      await updatePromise;

      expect(store.getState().socket).toBe(socket);
      expect(store.getState().isAuthenticated).toBe(true);
      expect(socket.disconnect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not restart the new generation's auth timeout when a superseded stale refresh settles", async () => {
    vi.useFakeTimers();
    try {
      const store = create<SocketState>((...a) => ({
        ...createConnectionSlice(...a),
        ...createAuthSlice(...a),
        ...createRoomSlice(...a),
        ...createMatchSlice(...a),
        ...createCardSlice(...a),
      }));
      store.setState({
        accessToken: "stale-token",
        userId: "alice",
        username: "Alice",
        userRole: "GUEST",
        isAuthenticated: false,
        heartbeatInterval: null,
        error: null,
      });
      const connectPromise = store.getState().connect();
      await Promise.resolve();
      const socket = ioState.nextSocket!;
      socket.connected = true;
      socket.trigger("connect");
      socket.trigger(ServerEvent.AUTHENTICATED, {
        userId: "alice",
        username: "Alice",
        role: "GUEST",
      });
      await connectPromise;

      let resolveRefresh!: (token: string | null) => void;
      vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveRefresh = resolve;
          }),
      );

      // Reconnect emits stale token -> INVALID_TOKEN sets staleTokenRefreshInFlight in gen N.
      socket.trigger("connect");
      socket.trigger(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_TOKEN,
        message: "Expired token",
      });

      // Same-user updateAuth bumps to gen N+1 on the same socket and arms a fresh waitForAuthAck.
      const updatePromise = store.getState().updateAuth({
        accessToken: "new-token",
        userId: "alice",
        username: "Alice",
        userRole: "GUEST",
      });
      const updateRejected = expect(updatePromise).rejects.toThrow(
        "Authentication timed out",
      );

      await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS - 100);

      // Old gen N refresh settles late -> must NOT reset gen N+1's remaining 100ms timeout.
      resolveRefresh("old-gen-fresh-token");
      await Promise.resolve();
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(100);
      await updateRejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["resolve", "reject"] as const)(
    "restarts the paused waiter timeout when a stale refresh %ss after a newer generation failed before replacing the waiter",
    async (settlement) => {
      vi.useFakeTimers();
      try {
        const store = create<SocketState>((...a) => ({
          ...createConnectionSlice(...a),
          ...createAuthSlice(...a),
          ...createRoomSlice(...a),
          ...createMatchSlice(...a),
          ...createCardSlice(...a),
        }));
        store.setState({
          accessToken: "stale-token",
          userId: "alice",
          username: "Alice",
          userRole: "GUEST",
          isAuthenticated: false,
          heartbeatInterval: null,
          error: null,
        });

        const connectPromise = store.getState().connect();
        const connectRejected =
          expect(connectPromise).rejects.toBeInstanceOf(AuthSupersededError);
        await Promise.resolve();
        const socket = ioState.nextSocket!;
        socket.connected = true;

        let resolveRefresh!: (token: string | null) => void;
        let rejectRefresh!: (err: unknown) => void;
        vi.spyOn(store.getState(), "refreshAccessToken").mockImplementationOnce(
          () =>
            new Promise<string | null>((resolve, reject) => {
              resolveRefresh = resolve;
              rejectRefresh = reject;
            }),
        );

        // First connect arms waitForAuthAck; reconnect sets usedStateTokenForReauth ->
        // INVALID_TOKEN pauses waitForAuthAck and starts refresh.
        socket.trigger("connect");
        socket.trigger("connect");
        socket.trigger(ServerEvent.ERROR, {
          code: ErrorCode.INVALID_TOKEN,
          message: "Expired token",
        });

        // A newer authenticate() bumps generation and fails HTTP before replacing the waiter.
        loginAsGuestMock.mockRejectedValueOnce(new Error("HTTP 500"));
        await expect(store.getState().authenticate("Alice")).rejects.toThrow(
          "HTTP 500",
        );

        // Stale refresh settles late -> must restart the still-current paused waiter.
        if (settlement === "resolve") {
          resolveRefresh("old-gen-fresh-token");
        } else {
          rejectRefresh(new Error("refresh boom"));
        }
        await Promise.resolve();
        await Promise.resolve();

        await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS);
        await connectRejected;
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("coordinates ACK wait when updateAuth() runs after connect() connects but before the first AUTHENTICATED", async () => {
    const store = create<SocketState>((...a) => ({
      ...createConnectionSlice(...a),
      ...createAuthSlice(...a),
      ...createRoomSlice(...a),
      ...createMatchSlice(...a),
      ...createCardSlice(...a),
    }));
    store.setState({
      accessToken: "initial-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
      isAuthenticated: false,
      heartbeatInterval: null,
      error: null,
    });

    const connectPromise = store.getState().connect();
    await Promise.resolve();
    const socket = ioState.nextSocket!;
    socket.connected = true;
    socket.trigger("connect");
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "initial-token",
    });
    socket.emit.mockClear();

    // Same-user updateAuth() takes over while connect() is still waiting for the first ACK.
    const updatePromise = store.getState().updateAuth({
      accessToken: "newer-token",
      userId: "alice",
      username: "Alice",
      userRole: "GUEST",
    });
    await Promise.resolve();
    await Promise.resolve();

    // connect() must join updateAuth()'s wait instead of aborting it or disconnecting.
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledTimes(1);
    expect(socket.emit).toHaveBeenCalledWith(ClientEvent.AUTHENTICATE, {
      token: "newer-token",
    });

    socket.trigger(ServerEvent.AUTHENTICATED, {
      userId: "alice",
      username: "Alice",
      role: "GUEST",
    });

    await expect(Promise.all([connectPromise, updatePromise])).resolves.toEqual(
      [undefined, undefined],
    );
    expect(store.getState().isAuthenticated).toBe(true);
    expect(socket.disconnect).not.toHaveBeenCalled();

    const hb = store.getState().heartbeatInterval;
    if (hb) clearInterval(hb);
  });
});
