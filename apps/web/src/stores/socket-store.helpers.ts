import {
  ClientEvent,
  ErrorCode,
  ServerEvent,
  type AuthenticatedPayload,
  type ErrorPayload,
  type CardEffectEvent,
} from "@arena/shared";
import type { Socket } from "socket.io-client";
import type { SocketState, CardState } from "./socket-store.types";
import {
  beginJoinRoomRequest,
  clearCardCommandState,
  clearTopicVoteState,
  consumeCompensationJoinRequest,
  consumeRoomNeedsCompensation,
  consumeTimedOutCompensationJoinRequest,
  finishJoinRoomRequest,
  hasPendingRoomTransition,
  markCompensationJoinRequestTimedOut,
  markRoomNeedsCompensation,
  trackCompensationJoinRequest,
} from "./socket-store.state-maps";

export const SOCKET_NOT_CONNECTED_MESSAGE = "Socket not connected";
export const JOIN_ROOM_TIMEOUT_MS = 8000;

let joinRequestSeq = 0;

export function nextJoinRequestId(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  joinRequestSeq += 1;
  return `join-${Date.now()}-${joinRequestSeq}`;
}

export class RoomTerminatedError extends Error {
  readonly roomId: string;
  readonly roomCode: string;

  constructor(message: string, roomId: string, roomCode: string) {
    super(message);
    this.name = "RoomTerminatedError";
    this.roomId = roomId;
    this.roomCode = roomCode;
  }
}

export const CLEARED_ROOM_TERMINATION_STATE = {
  roomTerminated: false,
  roomTerminationMessage: null,
  terminatedRoomId: null,
  terminatedRoomCode: null,
  terminatedMatchId: null,
} as const satisfies Pick<
  SocketState,
  | "roomTerminated"
  | "roomTerminationMessage"
  | "terminatedRoomId"
  | "terminatedRoomCode"
  | "terminatedMatchId"
>;

export function requireSocket(socket: Socket | null): Socket {
  if (!socket?.connected) {
    throw new Error(SOCKET_NOT_CONNECTED_MESSAGE);
  }

  return socket;
}

export function getClearedTerminationState(
  state: Pick<
    SocketState,
    | "roomTerminated"
    | "roomTerminationMessage"
    | "terminatedRoomId"
    | "terminatedRoomCode"
    | "terminatedMatchId"
  >,
) {
  if (
    !state.roomTerminated &&
    !state.roomTerminationMessage &&
    !state.terminatedRoomId &&
    !state.terminatedRoomCode &&
    !state.terminatedMatchId
  ) {
    return null;
  }

  return { ...CLEARED_ROOM_TERMINATION_STATE };
}

export function applyClearedTerminationState(
  set: (partial: Partial<SocketState>) => void,
  get: () => SocketState,
) {
  const nextState = getClearedTerminationState(get());
  if (nextState) {
    set(nextState);
  }
}

export function emitIfConnected<TPayload>(
  socket: Socket | null,
  event: ClientEvent,
  payload: TPayload,
) {
  if (!socket?.connected) return;
  socket.emit(event, payload);
}

export function waitForSocketAck<TResult, TSuccess = unknown>(options: {
  socket: Socket;
  successEvent: ServerEvent;
  timeoutMs: number;
  timeoutMessage: string;
  mapSuccess: (data: TSuccess) => TResult;
  matchesSuccess?: (data: TSuccess) => boolean;
  shouldRejectOnError?: (data: ErrorPayload) => boolean;
  getErrorMessage?: (data: ErrorPayload) => string;
}) {
  const {
    socket,
    successEvent,
    timeoutMs,
    timeoutMessage,
    mapSuccess,
    matchesSuccess = () => true,
    shouldRejectOnError = () => true,
    getErrorMessage = (data) => data.message || timeoutMessage,
  } = options;

  return new Promise<TResult>((resolve, reject) => {
    const handleSuccess = (data: TSuccess) => {
      if (!matchesSuccess(data)) return;
      cleanup();
      resolve(mapSuccess(data));
    };

    const handleError = (data: ErrorPayload) => {
      if (!shouldRejectOnError(data)) return;
      cleanup();
      reject(new Error(getErrorMessage(data)));
    };

    const timeoutId = setTimeout(() => {
      cleanup();
      reject(new Error(timeoutMessage));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timeoutId);
      socket.off(successEvent, handleSuccess);
      socket.off(ServerEvent.ERROR, handleError);
    };

    socket.on(successEvent, handleSuccess);
    socket.on(ServerEvent.ERROR, handleError);
  });
}

export function hasSecondChancePermission(
  cardState:
    | Pick<CardState, "activeRoundEffects" | "lastResolvedEffect">
    | null
    | undefined,
  userId: string | null | undefined,
  roundNo: number,
): boolean {
  if (!userId || !cardState) return false;

  const matchesPlayer = (e: CardEffectEvent) =>
    (e.playedByPlayerId === userId || e.targetPlayerIds?.includes(userId)) &&
    e.effect.kind === "SECOND_CHANCE" &&
    (e.targetRoundNo ?? e.roundNo) === roundNo;

  const hasInActive = Boolean(
    cardState.activeRoundEffects?.some(matchesPlayer),
  );
  const hasInLastResolved = Boolean(
    cardState.lastResolvedEffect && matchesPlayer(cardState.lastResolvedEffect),
  );

  return hasInActive || hasInLastResolved;
}

const IS_DEBUG = process.env.NODE_ENV !== "production";

export function debugLog(...args: unknown[]) {
  if (IS_DEBUG) {
    console.log(...args);
  }
}

export const AUTH_TIMEOUT_MS = 5000;
/**
 * Upper bound for waiting on the initial socket `connect` event before
 * arming `AUTH_TIMEOUT_MS`. Covers max drain reconnect backoff
 * (5 retries: 1s+2s+4s+8s+10s = 25s, up to 31.25s with 1.25x jitter) plus
 * handshake headroom so `waitForAuthAck` cannot hang indefinitely.
 */
export const CONNECT_TIMEOUT_MS = 45_000;

export function emitCompensationJoinRoom(
  socket: Socket,
  roomCode: string,
  get: () => SocketState,
  onUnconfirmedTimeout?: () => void,
): void {
  const compensationRequestId = nextJoinRequestId();
  beginJoinRoomRequest(roomCode, compensationRequestId);
  const timeoutId = setTimeout(() => {
    consumeCompensationJoinRequest(compensationRequestId);
    finishJoinRoomRequest(compensationRequestId);
    if (get().socket === socket && get().room?.code === roomCode) {
      markCompensationJoinRequestTimedOut(compensationRequestId, roomCode);
      debugLog(`⏱️ Compensating JOIN_ROOM timed out for room ${roomCode}`);
      if (onUnconfirmedTimeout) {
        const graceTimer = setTimeout(() => {
          const currentRoom = get().room;
          if (get().socket !== socket || currentRoom?.code !== roomCode) {
            return;
          }
          const timedOutCode = consumeTimedOutCompensationJoinRequest(
            compensationRequestId,
          );
          if (timedOutCode !== roomCode) return;
          if (hasPendingRoomTransition(currentRoom.id)) {
            markRoomNeedsCompensation(currentRoom.id, currentRoom.code);
            return;
          }
          onUnconfirmedTimeout();
        }, JOIN_ROOM_TIMEOUT_MS);
        graceTimer.unref?.();
      }
    }
  }, JOIN_ROOM_TIMEOUT_MS);
  trackCompensationJoinRequest(compensationRequestId, roomCode, timeoutId);
  emitIfConnected(socket, ClientEvent.JOIN_ROOM, {
    roomCode,
    requestId: compensationRequestId,
  });
}

export function recoverOrClearCompensatedRoom(
  socket: Socket,
  get: () => SocketState,
  set: (partial: Partial<SocketState>) => void,
  clearState: Partial<SocketState>,
): void {
  if (get().socket !== socket) {
    return;
  }
  const currentRoom = get().room;
  if (!currentRoom || hasPendingRoomTransition(currentRoom.id)) {
    return;
  }
  const compRoomCode = consumeRoomNeedsCompensation(currentRoom.id);
  if (!compRoomCode) {
    return;
  }
  if (socket.connected) {
    emitCompensationJoinRoom(socket, compRoomCode, get, () => {
      clearTopicVoteState();
      clearCardCommandState();
      set(clearState);
    });
    return;
  }
  clearTopicVoteState();
  clearCardCommandState();
  set(clearState);
}

export interface AuthWaitTimeoutControl {
  pause: () => void;
  restart: () => void;
}

export function waitForAuthAck(
  socket: Socket,
  expectedUserId?: string,
  signal?: AbortSignal,
  options?: {
    shouldIgnoreError?: (data: ErrorPayload) => boolean;
    registerTimeoutControl?: (control: AuthWaitTimeoutControl) => void;
  },
): Promise<void> {
  const getAbortMessage = (): string => {
    const reason: unknown = signal?.reason;
    if (reason instanceof Error && reason.name !== "AbortError") {
      return reason.message;
    }
    return "Authentication cancelled";
  };

  if (signal?.aborted) {
    return Promise.reject(new Error(getAbortMessage()));
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let paused = false;
    let connectTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (connectTimeoutId !== null) {
        clearTimeout(connectTimeoutId);
        connectTimeoutId = null;
      }
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      socket.off("connect", armAuthTimeout);
      socket.off("disconnect", onDisconnect);
      socket.io?.off?.("reconnect_failed", onReconnectFailed);
      socket.off(ServerEvent.AUTHENTICATED, onAuthenticated);
      socket.off(ServerEvent.ERROR, onError);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
    };

    const onAbort = () => {
      fail(getAbortMessage());
    };

    const onDisconnect = (reason?: string) => {
      const isTerminalReason =
        reason === "io client disconnect" || reason === "io server disconnect";
      const canReconnect =
        !isTerminalReason &&
        socket.io?.opts?.reconnection !== false &&
        (socket.active === true ||
          reason === "transport close" ||
          reason === "transport error" ||
          reason === "ping timeout");
      if (!canReconnect) {
        fail("Disconnected before authentication completed");
        return;
      }
      // Transient transport disconnect: switch back to the bounded connect
      // timeout so the pending auth wait survives until reconnect + AUTHENTICATED
      // (and never hangs indefinitely while offline even if paused).
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (connectTimeoutId === null) {
        connectTimeoutId = setTimeout(() => {
          fail("Connection timed out");
        }, CONNECT_TIMEOUT_MS);
      }
    };

    const onReconnectFailed = () => {
      fail("Reconnection failed");
    };

    const armAuthTimeout = () => {
      if (settled) return;
      if (connectTimeoutId !== null) {
        clearTimeout(connectTimeoutId);
        connectTimeoutId = null;
      }
      if (paused || timeoutId !== null) return;
      timeoutId = setTimeout(() => {
        fail("Authentication timed out");
      }, AUTH_TIMEOUT_MS);
    };

    const timeoutControl: AuthWaitTimeoutControl = {
      pause: () => {
        if (settled) return;
        paused = true;
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (connectTimeoutId !== null) {
          clearTimeout(connectTimeoutId);
          connectTimeoutId = null;
        }
      },
      restart: () => {
        if (settled) return;
        paused = false;
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (connectTimeoutId !== null) {
          clearTimeout(connectTimeoutId);
          connectTimeoutId = null;
        }
        if (socket.connected) {
          armAuthTimeout();
        } else {
          connectTimeoutId = setTimeout(() => {
            fail("Connection timed out");
          }, CONNECT_TIMEOUT_MS);
        }
      },
    };
    options?.registerTimeoutControl?.(timeoutControl);

    const onAuthenticated = (data: AuthenticatedPayload) => {
      if (settled) return;
      if (expectedUserId && data?.userId !== expectedUserId) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onError = (data: ErrorPayload) => {
      if (settled) return;
      if (
        data.code !== ErrorCode.INVALID_TOKEN &&
        data.code !== ErrorCode.UNAUTHORIZED
      ) {
        return;
      }
      if (options?.shouldIgnoreError?.(data)) {
        return;
      }
      fail(data.message || "Authentication timed out");
    };

    if (socket.connected) {
      armAuthTimeout();
    } else {
      connectTimeoutId = setTimeout(() => {
        fail("Connection timed out");
      }, CONNECT_TIMEOUT_MS);
    }

    socket.on("connect", armAuthTimeout);
    socket.on("disconnect", onDisconnect);
    socket.io?.on?.("reconnect_failed", onReconnectFailed);
    socket.on(ServerEvent.AUTHENTICATED, onAuthenticated);
    socket.on(ServerEvent.ERROR, onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
