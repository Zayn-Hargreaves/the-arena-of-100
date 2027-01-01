import type { StateCreator } from "zustand";
import {
  ClientEvent,
  ErrorCode,
  ServerEvent,
  type RoomJoinedPayload,
  type RoomType,
} from "@arena/shared";
import {
  createInitialCardState,
  type MatchmakingState,
  type Room,
  type SocketState,
} from "../socket-store.types";
import {
  CLEARED_ROOM_TERMINATION_STATE,
  JOIN_ROOM_TIMEOUT_MS,
  RoomTerminatedError,
  emitIfConnected,
  nextJoinRequestId,
  recoverOrClearCompensatedRoom,
  requireSocket,
  waitForSocketAck,
} from "../socket-store.helpers";
import {
  beginCreateRoomRequest,
  beginJoinRoomRequest,
  cancelPendingSnapshotRequests,
  clearCardCommandState,
  clearPendingJoinMatchmakingEpoch,
  clearRoomNeedsCompensation,
  clearTopicVoteState,
  finishCreateRoomRequest,
  finishJoinRoomRequest,
  markJoinMatchmakingEpoch,
  markQueueAttemptCancelled,
  markRoomNeedsCompensation,
  supersedeAllActiveJoinRooms,
} from "../socket-store.state-maps";

function getMatchLeavingResetState(): Partial<SocketState> {
  return {
    room: null,
    match: null,
    cardState: createInitialCardState(),
    topicVoting: null,
    lastAnswerResult: null,
    pendingAnswer: null,
    remainingCount: null,
    lastSeenSeqNo: 0,
    isEliminated: false,
    eliminationReason: null,
    ...CLEARED_ROOM_TERMINATION_STATE,
  };
}

/**
 * The connection slice's ROOM_CREATED / ROOM_JOINED listeners are the single
 * source of truth for room entry: they hydrate the room (and clear any previous
 * termination notice) unless a buffered termination blocked it. Those listeners
 * run synchronously during the same emit, before this ACK's continuation, so a
 * room entry only counts as successful if that room is now hydrated.
 */
function assertRoomHydrated(
  state: SocketState,
  roomId: string,
  roomCode: string,
  fallbackMessage: string,
): void {
  if (state.room?.id === roomId) return;
  const matchesTerminatedRoom =
    state.roomTerminated &&
    (state.terminatedRoomId === roomId ||
      state.terminatedRoomCode === roomCode);
  if (matchesTerminatedRoom) {
    throw new RoomTerminatedError(
      state.roomTerminationMessage || fallbackMessage,
      roomId,
      roomCode,
    );
  }
  throw new Error(fallbackMessage);
}

export interface RoomSlice {
  room: Room | null;
  matchmaking: MatchmakingState;

  createRoom: (config: {
    roomType: RoomType;
    timeLimit: number;
    maxPlayers: number;
    category: string;
  }) => Promise<string>;
  joinRoom: (roomCode: string) => Promise<void>;
  leaveRoom: (roomId: string) => void;
  startMatch: (roomId: string) => void;
  joinMatchmaking: (category?: string) => void;
  leaveMatchmaking: () => void;
  clearMatchmakingMatched: () => void;
}

export const createRoomSlice: StateCreator<SocketState, [], [], RoomSlice> = (
  set,
  get,
) => ({
  room: null,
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

  createRoom: async (config) => {
    const socket = requireSocket(get().socket);
    const currentRoom = get().room;
    const supersededCompCodes = supersedeAllActiveJoinRooms();
    if (currentRoom && supersededCompCodes.includes(currentRoom.code)) {
      markRoomNeedsCompensation(currentRoom.id, currentRoom.code);
    }
    const createRequestToken = beginCreateRoomRequest(currentRoom?.id ?? null);

    const ack = waitForSocketAck<
      { roomId: string; code: string },
      { roomId: string; code: string }
    >({
      socket,
      successEvent: ServerEvent.ROOM_CREATED,
      timeoutMs: 8000,
      timeoutMessage: "Create room timed out",
      mapSuccess: (data) => ({ roomId: data.roomId, code: data.code }),
      shouldRejectOnError: (data) =>
        data.failedEvent !== undefined
          ? data.failedEvent === ClientEvent.CREATE_ROOM
          : data.requestId === undefined && data.roomCode === undefined,
      getErrorMessage: (data) => data.message || "Failed to create room",
    });

    try {
      emitIfConnected(socket, ClientEvent.CREATE_ROOM, {
        roomType: config.roomType,
        maxPlayers: config.maxPlayers,
        timeLimit: config.timeLimit,
        category: config.category,
      });

      const { roomId, code } = await ack;
      assertRoomHydrated(get(), roomId, code, "Failed to create room");
      return code;
    } catch (error) {
      finishCreateRoomRequest(createRequestToken);
      if (get().socket === socket) {
        recoverOrClearCompensatedRoom(
          socket,
          get,
          set,
          getMatchLeavingResetState(),
        );
      }
      throw error;
    } finally {
      finishCreateRoomRequest(createRequestToken);
    }
  },

  joinRoom: async (roomCode: string) => {
    const socket = requireSocket(get().socket);
    const requestId = nextJoinRequestId();
    const currentRoom = get().room;
    const supersededCompCodes = beginJoinRoomRequest(roomCode, requestId);
    if (currentRoom && supersededCompCodes.includes(currentRoom.code)) {
      markRoomNeedsCompensation(currentRoom.id, currentRoom.code);
    }

    const ack = waitForSocketAck<string, RoomJoinedPayload>({
      socket,
      successEvent: ServerEvent.ROOM_JOINED,
      timeoutMs: JOIN_ROOM_TIMEOUT_MS,
      timeoutMessage: "Join room timed out",
      matchesSuccess: (data) =>
        data.requestId !== undefined
          ? data.requestId === requestId
          : data.code === roomCode,
      mapSuccess: (data) => data.roomId,
      shouldRejectOnError: (data) =>
        data.failedEvent !== undefined
          ? data.failedEvent === ClientEvent.JOIN_ROOM &&
            (data.requestId !== undefined
              ? data.requestId === requestId
              : data.roomCode !== undefined
                ? data.roomCode === roomCode
                : true)
          : data.requestId !== undefined
            ? data.requestId === requestId
            : data.roomCode !== undefined
              ? data.roomCode === roomCode
              : data.code === ErrorCode.UNAUTHORIZED ||
                data.code === ErrorCode.INVALID_TOKEN,
      getErrorMessage: (data) => data.message || "Failed to join room",
    });

    try {
      emitIfConnected(socket, ClientEvent.JOIN_ROOM, { roomCode, requestId });
      const roomId = await ack;
      assertRoomHydrated(get(), roomId, roomCode, "Failed to join room");
    } catch (error) {
      if (get().socket === socket && finishJoinRoomRequest(requestId)) {
        recoverOrClearCompensatedRoom(
          socket,
          get,
          set,
          getMatchLeavingResetState(),
        );
      }
      throw error;
    } finally {
      finishJoinRoomRequest(requestId);
    }
  },

  leaveRoom: (roomId: string) => {
    const { socket, room, match } = get();
    emitIfConnected(socket, ClientEvent.LEAVE_ROOM, { roomId });
    const activeRoomId = room?.id ?? match?.roomId;
    if (activeRoomId && activeRoomId !== roomId) {
      return;
    }
    supersedeAllActiveJoinRooms();
    clearRoomNeedsCompensation();
    cancelPendingSnapshotRequests();
    clearTopicVoteState();
    clearCardCommandState();
    set(getMatchLeavingResetState());
  },

  startMatch: (roomId: string) => {
    const { socket } = get();
    emitIfConnected(socket, ClientEvent.START_MATCH, { roomId });
  },

  joinMatchmaking: (category?: string) => {
    const socket = get().socket;
    if (!socket?.connected) {
      set({ error: "Socket is not connected" });
      return;
    }
    supersedeAllActiveJoinRooms();
    markJoinMatchmakingEpoch();
    markQueueAttemptCancelled(get().matchmaking.queueAttemptId);
    cancelPendingSnapshotRequests();
    clearTopicVoteState();
    clearCardCommandState();
    const queueAttemptId = nextJoinRequestId();
    set((state) => ({
      ...getMatchLeavingResetState(),
      matchmaking: {
        ...state.matchmaking,
        queueAttemptId,
        matchedRoomCode: null,
        matchedRoomId: null,
        matchedMatchId: null,
      },
    }));
    emitIfConnected(socket, ClientEvent.JOIN_MATCHMAKING, {
      category: category && category !== "ALL" ? category : undefined,
      queueAttemptId,
    });
  },

  leaveMatchmaking: () => {
    markQueueAttemptCancelled(get().matchmaking.queueAttemptId);
    clearPendingJoinMatchmakingEpoch();
    clearTopicVoteState();
    clearCardCommandState();
    const socket = get().socket;
    if (socket?.connected) {
      emitIfConnected(socket, ClientEvent.LEAVE_MATCHMAKING, {});
    }
    set((state) => ({
      cardState: createInitialCardState(),
      matchmaking: {
        ...state.matchmaking,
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
    }));
  },

  clearMatchmakingMatched: () => {
    set((state) => ({
      matchmaking: {
        ...state.matchmaking,
        matchedRoomCode: null,
        matchedRoomId: null,
        matchedMatchId: null,
      },
    }));
  },
});
