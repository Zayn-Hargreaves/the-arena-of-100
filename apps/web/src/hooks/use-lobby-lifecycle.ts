"use client";

import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { RoomStatus } from "@arena/shared";
import { useSocketStore } from "@/stores/socket-store";
import { RoomTerminatedError } from "@/stores/socket-store.helpers";

/**
 * Encapsulates lobby lifecycle wiring for the room page.
 *
 * Replaces page-local lifecycle hacks (countdown interval, auto-join effect,
 * dev mock player fallback) with a single reactive hook that derives
 * presentation state directly from the socket store.
 *
 * NOTE: This hook intentionally does NOT depend on `next-intl`. The
 * human-readable `roomStatusMessage` is built by the caller (LobbyPage) using
 * `useTranslations("lobby.status")` so the hook stays a pure domain adapter.
 */
export function matchesLobbyTermination(params: {
  roomCode: string;
  observedRoomId: string | null;
  observedMatchId?: string | null;
  terminatedRoomCode: string | null | undefined;
  terminatedRoomId: string | null | undefined;
  terminatedMatchId?: string | null | undefined;
}): boolean {
  const terminatedRoomCode = params.terminatedRoomCode ?? null;
  const terminatedRoomId = params.terminatedRoomId ?? null;
  const terminatedMatchId = params.terminatedMatchId ?? null;
  if (terminatedRoomCode !== null) {
    return terminatedRoomCode === params.roomCode;
  }
  if (terminatedRoomId !== null) {
    return (
      params.observedRoomId !== null &&
      terminatedRoomId === params.observedRoomId
    );
  }
  if (terminatedMatchId !== null) {
    const observedMatchId = params.observedMatchId ?? null;
    return observedMatchId !== null && terminatedMatchId === observedMatchId;
  }
  return true;
}

export function useLobbyLifecycle(roomCode: string) {
  const {
    room,
    userId,
    username,
    isConnected,
    roomTerminated,
    terminatedRoomCode,
    terminatedRoomId,
    terminatedMatchId,
    joinRoom,
  } = useSocketStore(
    useShallow((state) => ({
      room: state.room,
      userId: state.userId,
      username: state.username,
      isConnected: state.isConnected,
      roomTerminated: state.roomTerminated,
      terminatedRoomCode: state.terminatedRoomCode,
      terminatedRoomId: state.terminatedRoomId,
      terminatedMatchId: state.terminatedMatchId,
      joinRoom: state.joinRoom,
    })),
  );
  const isInTargetRoom = room?.code === roomCode;

  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [countdownNow, setCountdownNow] = useState(() => Date.now());

  // F8 fix: in-flight guard for the auto-join effect. The
  // previous code's effect re-ran whenever the `room` object
  // changed (which happens on every PLAYER_JOINED / presence
  // tick — i.e. every ~10s of heartbeat). Each re-run started a
  // new `autoJoin` async function. The `cancelled` flag it set in
  // the cleanup only blocked the post-await `setJoining` /
  // `setJoinError` calls, but it did NOT cancel the in-flight
  // `await joinRoom(roomCode)`. The result was a second (and
  // sometimes third) `JOIN_ROOM` emit hitting the server before
  // the first had resolved — racing the server's join policy
  // and, on the `WAITING` rejoin path, tripping the
  // `@@unique([roomId, userId])` constraint.
  //
  // The new `joinInFlightRef` is a synchronous gate: we check
  // it at the start of the effect, and we set/clear it around
  // the `await joinRoom` call. This makes the effect strictly
  // single-flight across the entire `room` lifecycle, so a
  // rapid sequence of presence ticks (or React 18 strict-mode
  // double-invoke in dev) cannot double-emit.
  const inFlightJoinRef = useRef<{
    roomCode: string;
    attemptId: number;
  } | null>(null);
  const joinAttemptIdRef = useRef(0);
  const mountedRef = useRef(true);
  const activeRoomCodeRef = useRef(roomCode);
  activeRoomCodeRef.current = roomCode;
  const prevRoomCodeRef = useRef(roomCode);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevRoomCodeRef.current !== roomCode) {
      prevRoomCodeRef.current = roomCode;
      if (
        inFlightJoinRef.current !== null &&
        inFlightJoinRef.current.roomCode !== roomCode
      ) {
        joinAttemptIdRef.current += 1;
        inFlightJoinRef.current = null;
      }
      setJoinError(null);
      setJoining(false);
    }
  }, [roomCode]);

  // Scope termination suppression to the specific roomCode that was actually
  // observed in-room or explicitly confirmed terminated by the store/error so
  // navigating from a terminated room A to a new room B still emits joinRoom(B)
  // and never inherits A's termination state when joinRoom(B) fails for another
  // reason (e.g. timeout or server error).
  const observedRoomRef = useRef<{
    code: string;
    id: string;
    matchId: string | null;
  } | null>(
    room?.code === roomCode
      ? {
          code: roomCode,
          id: room.id,
          matchId: room.currentMatchId ?? null,
        }
      : null,
  );
  const terminatedRoomCodeRef = useRef<string | null>(null);

  if (room?.code === roomCode) {
    observedRoomRef.current = {
      code: roomCode,
      id: room.id,
      matchId: room.currentMatchId ?? null,
    };
  } else if (observedRoomRef.current?.code !== roomCode) {
    observedRoomRef.current = null;
  }

  const isStoreTerminatedForCurrentRoom =
    roomTerminated && terminatedRoomCode === roomCode;
  const isObservedRoomTerminated =
    roomTerminated &&
    observedRoomRef.current?.code === roomCode &&
    matchesLobbyTermination({
      roomCode,
      observedRoomId: observedRoomRef.current.id,
      observedMatchId: observedRoomRef.current.matchId,
      terminatedRoomCode,
      terminatedRoomId,
      terminatedMatchId,
    });

  if (isStoreTerminatedForCurrentRoom || isObservedRoomTerminated) {
    terminatedRoomCodeRef.current = roomCode;
  } else if (!roomTerminated && terminatedRoomCodeRef.current === roomCode) {
    terminatedRoomCodeRef.current = null;
  }

  const isCurrentRoomTerminated =
    roomTerminated &&
    (terminatedRoomCode === roomCode ||
      terminatedRoomCodeRef.current === roomCode);

  // Auto-join when the socket is ready and we are not already in the room.
  useEffect(() => {
    if (isInTargetRoom) {
      if (inFlightJoinRef.current?.roomCode === roomCode) {
        inFlightJoinRef.current = null;
        joinAttemptIdRef.current += 1;
      }
      setJoinError(null);
      setJoining(false);
      return;
    }
    if (!isConnected || isCurrentRoomTerminated) {
      return;
    }

    // F8 fix: short-circuit if an auto-join is already in
    // flight for this roomCode. This guards against the
    // re-run-during-await race and StrictMode double-invoke
    // without blocking a switch to a different roomCode.
    if (inFlightJoinRef.current?.roomCode === roomCode) {
      return;
    }

    const targetRoomCode = roomCode;
    const attemptId = ++joinAttemptIdRef.current;
    const isStillCurrentAttempt = () =>
      mountedRef.current &&
      activeRoomCodeRef.current === targetRoomCode &&
      joinAttemptIdRef.current === attemptId;

    const autoJoin = async () => {
      // F8 fix: claim the in-flight slot synchronously, before
      // the await. This way, even if the effect re-runs the
      // moment we suspend (or StrictMode replays setup), the
      // second run sees the same roomCode and reuses this attempt.
      inFlightJoinRef.current = { roomCode: targetRoomCode, attemptId };
      setJoining(true);
      setJoinError(null);

      try {
        await joinRoom(targetRoomCode);
      } catch (error) {
        const latestState =
          typeof useSocketStore.getState === "function"
            ? useSocketStore.getState()
            : null;
        const isTerminationErrorForRoom =
          error instanceof RoomTerminatedError &&
          error.roomCode === targetRoomCode;
        const isStoreTerminatedForRoom = Boolean(
          latestState?.roomTerminated &&
          latestState.terminatedRoomCode === targetRoomCode,
        );
        if (
          activeRoomCodeRef.current === targetRoomCode &&
          (isTerminationErrorForRoom || isStoreTerminatedForRoom)
        ) {
          terminatedRoomCodeRef.current = targetRoomCode;
        }
        if (
          isStillCurrentAttempt() &&
          latestState?.room?.code !== targetRoomCode
        ) {
          setJoinError(
            error instanceof Error ? error.message : "lobby.unknownError",
          );
        }
      } finally {
        // F8 fix: always release the slot if this attempt is still current
        // (so a future legitimate re-join can proceed after leaving, without
        // clobbering a newer roomCode's in-flight attempt).
        if (inFlightJoinRef.current?.attemptId === attemptId) {
          inFlightJoinRef.current = null;
        }
        if (isStillCurrentAttempt()) {
          setJoining(false);
        }
      }
    };

    void autoJoin();
  }, [isConnected, isCurrentRoomTerminated, roomCode, isInTargetRoom, joinRoom]);

  // Drive the countdown display from the server-authoritative
  // `countdownEndsAt` timestamp.
  useEffect(() => {
    if (!room?.countdownEndsAt) {
      return;
    }

    setCountdownNow(Date.now());
    const interval = window.setInterval(() => {
      setCountdownNow(Date.now());
    }, 250);

    return () => {
      window.clearInterval(interval);
    };
  }, [room?.countdownEndsAt]);

  const roomHostId = room?.hostId ?? null;
  const isHost = Boolean(userId && roomHostId && userId === roomHostId);
  const isPrivateRoom = room?.roomType === "PRIVATE";
  const roomStatus = room?.status ?? RoomStatus.WAITING;

  const countdownRemainingMs = room?.countdownEndsAt
    ? Math.max(room.countdownEndsAt - countdownNow, 0)
    : 0;
  const countdownRemainingSeconds = Math.ceil(countdownRemainingMs / 1000);

  const isStarting =
    roomStatus === RoomStatus.COUNTDOWN || roomStatus === RoomStatus.STARTING;
  const isInGame = roomStatus === RoomStatus.IN_GAME;

  // Phase 3: dev-only mock fallback removed. The page now reads strictly
  // from the server-authoritative player list. Empty arrays mean "waiting
  // for players", which the UI already handles.
  const playersList = room?.players ?? [];

  // Host can start a private room only when the room is idle and at least
  // two players have joined. `!joining` is intentionally omitted: the start
  // button is independently disabled while `joining` is true via the
  // transient network state, and the server is the source of truth for
  // race conditions (a stale client state will be reconciled on the next
  // ROOM_* event).
  const canHostStart =
    isHost &&
    isPrivateRoom &&
    roomStatus === RoomStatus.WAITING &&
    playersList.length >= 2;

  return {
    room,
    userId,
    username,
    isConnected,
    isRoomTerminated: isCurrentRoomTerminated,
    isHost,
    isPrivateRoom,
    roomStatus,
    countdownRemainingSeconds,
    isStarting,
    isInGame,
    playersList,
    canHostStart,
    joining,
    joinError,
    roomHostId,
  };
}
