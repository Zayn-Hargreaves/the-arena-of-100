import type { StateCreator } from "zustand";
import {
  ClientEvent,
  ErrorCode,
  ServerEvent,
  type EliminationReason,
  type ErrorPayload,
  type SnapshotPayload,
} from "@arena/shared";
import { generateId } from "@/lib/id";
import type {
  LastAnswerResult,
  Match,
  PendingAnswer,
  SocketState,
  TopicVotingState,
} from "../socket-store.types";
import {
  CLEARED_ROOM_TERMINATION_STATE,
  debugLog,
  emitIfConnected,
} from "../socket-store.helpers";
import { applySnapshotState } from "../updaters/match.updaters";
import {
  applyConsumeSecondChance,
  hasSecondChance,
} from "../updaters/card.updaters";
import {
  enqueuePendingTopicVoteCommand,
  getSnapshotRequestCancelEpoch,
  recordPendingSecondChanceConsumption,
  recordRequestedSnapshotMatch,
} from "../socket-store.state-maps";

export interface MatchSlice {
  match: Match | null;
  topicVoting: TopicVotingState | null;
  lastAnswerResult: LastAnswerResult | null;
  pendingAnswer: PendingAnswer | null;
  remainingCount: number | null;
  lastSeenSeqNo: number;
  isEliminated: boolean;
  eliminationReason: EliminationReason | null;
  roomTerminated: boolean;
  roomTerminationMessage: string | null;
  terminatedRoomId: string | null;
  terminatedRoomCode: string | null;
  terminatedMatchId: string | null;

  voteBanTopic: (matchId: string, topic: string) => void;
  submitAnswer: (
    matchId: string,
    roundNo: number,
    answer: string,
  ) => string | null;
  requestSnapshot: (
    matchId: string,
    lastSeenSeqNo: number,
    fallbackSnapshot?: SnapshotPayload,
  ) => void;
}

export const createMatchSlice: StateCreator<SocketState, [], [], MatchSlice> = (
  set,
  get,
) => ({
  match: null,
  topicVoting: null,
  lastAnswerResult: null,
  pendingAnswer: null,
  remainingCount: null,
  lastSeenSeqNo: 0,
  isEliminated: false,
  eliminationReason: null,
  ...CLEARED_ROOM_TERMINATION_STATE,

  voteBanTopic: (matchId: string, topic: string) => {
    const { socket, topicVoting } = get();
    if (!socket?.connected) return;

    const commandId = generateId();

    if (topicVoting?.matchId === matchId) {
      const effectiveTopic = enqueuePendingTopicVoteCommand(
        { commandId, matchId, topic },
        topicVoting.myVotedTopic,
      );

      set({
        topicVoting: {
          ...topicVoting,
          myVotedTopic: effectiveTopic,
        },
      });
    }

    emitIfConnected(socket, ClientEvent.VOTE_BAN_TOPIC, {
      matchId,
      topic,
      commandId,
    });
  },

  submitAnswer: (matchId: string, roundNo: number, answer: string) => {
    const { socket, pendingAnswer, cardState, userId, lastAnswerResult } =
      get();
    if (!socket?.connected) return null;

    const hasExistingSubmission =
      (pendingAnswer?.matchId === matchId &&
        pendingAnswer.roundNo === roundNo) ||
      (lastAnswerResult?.matchId === matchId &&
        lastAnswerResult.roundNo === roundNo);

    const currentUserId = userId;
    const hasSecondChancePermission = hasSecondChance(
      cardState,
      currentUserId,
      roundNo,
    );

    if (hasExistingSubmission && !hasSecondChancePermission) {
      return null;
    }

    const submissionId = generateId();
    if (hasExistingSubmission) {
      recordPendingSecondChanceConsumption(submissionId, {
        matchId,
        cardState: get().cardState,
      });
    }
    set((state) => ({
      ...(hasExistingSubmission
        ? applyConsumeSecondChance(state, currentUserId ?? undefined, roundNo)
        : {}),
      pendingAnswer: { matchId, roundNo, answer, submissionId },
    }));

    emitIfConnected(socket, ClientEvent.SUBMIT_ANSWER, {
      matchId,
      roundNo,
      answer,
      submissionId,
      clientTimestamp: Date.now(),
    });
    return submissionId;
  },

  requestSnapshot: (
    matchId: string,
    lastSeenSeqNo: number,
    fallbackSnapshot?: SnapshotPayload,
    options?: { allowRoomMismatch?: boolean },
  ) => {
    const socket = get().socket;
    if (!socket) return;

    if (socket.connected) {
      recordRequestedSnapshotMatch(matchId);
    }
    emitIfConnected(socket, ClientEvent.REQUEST_SNAPSHOT, {
      matchId,
      lastSeenSeqNo,
    });

    const TIMEOUT_MS = 5000;
    const MAX_RATE_LIMIT_RETRIES = 3;
    const startCancelEpoch = getSnapshotRequestCancelEpoch();
    let resolved = false;
    let retryAttempts = 0;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let retryTimerId: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      resolved = true;
      if (timeoutId) clearTimeout(timeoutId);
      if (retryTimerId) clearTimeout(retryTimerId);
      socket.off(ServerEvent.EVENT_BATCH, handleMatchEvent);
      socket.off(ServerEvent.SNAPSHOT, handleMatchEvent);
      socket.off(ServerEvent.ERROR, handleError);
      socket.off("disconnect", handleDisconnect);
    };

    const armTimeout = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        if (!resolved) {
          debugLog(
            `⏱️ Delta request for match ${matchId} timed out after ${TIMEOUT_MS}ms.`,
          );
          applyFallback();
        }
      }, TIMEOUT_MS);
    };

    const applyFallback = () => {
      if (resolved) return;
      cleanup();

      if (!fallbackSnapshot) return;

      // Ignore fallback from a previous socket generation after reconnect churn.
      if (get().socket !== socket) return;

      const currentMatch = get().match;
      if (currentMatch?.id === matchId) {
        set((state) =>
          applySnapshotState(state, fallbackSnapshot, {
            preserveMyVotedTopic: true,
            allowRoomMismatch: options?.allowRoomMismatch,
          }),
        );
        console.warn(
          `⚠️ Delta request failed or timed out. Hydrated fallback snapshot for match: ${matchId}`,
        );
      }
    };

    const handleMatchEvent = (data: { matchId: string }) => {
      if (get().socket !== socket) return;
      if (data.matchId === matchId) {
        cleanup();
      }
    };

    const handleError = (data: ErrorPayload) => {
      if (get().socket !== socket) return;
      // Only handle errors tied to this snapshot request.
      // Unrelated ERRORs (e.g. SUBMIT_ANSWER or another match's REQUEST_SNAPSHOT)
      // must not clobber match state.
      if (
        data.failedEvent === ClientEvent.REQUEST_SNAPSHOT &&
        (data.matchId === undefined || data.matchId === matchId)
      ) {
        const activeMatchId =
          get().room?.currentMatchId ?? get().match?.id ?? null;
        if (
          !options?.allowRoomMismatch &&
          activeMatchId !== null &&
          activeMatchId !== matchId
        ) {
          cleanup();
          return;
        }
        if (
          data.code === ErrorCode.RATE_LIMITED &&
          retryAttempts < MAX_RATE_LIMIT_RETRIES
        ) {
          const attempt = retryAttempts++;
          const baseDelayMs = 500 * 2 ** attempt;
          const delayMs = Math.round(
            baseDelayMs * (0.75 + Math.random() * 0.5),
          );
          if (retryTimerId) clearTimeout(retryTimerId);
          armTimeout();
          retryTimerId = setTimeout(() => {
            retryTimerId = null;
            if (resolved || get().socket !== socket) {
              return;
            }
            if (!socket.connected) {
              cleanup();
              return;
            }
            const nextActiveMatchId =
              get().room?.currentMatchId ?? get().match?.id ?? null;
            if (
              getSnapshotRequestCancelEpoch() !== startCancelEpoch ||
              (!options?.allowRoomMismatch &&
                nextActiveMatchId !== null &&
                nextActiveMatchId !== matchId)
            ) {
              cleanup();
              return;
            }
            recordRequestedSnapshotMatch(matchId);
            emitIfConnected(socket, ClientEvent.REQUEST_SNAPSHOT, {
              matchId,
              lastSeenSeqNo:
                get().match?.id === matchId
                  ? get().lastSeenSeqNo
                  : lastSeenSeqNo,
            });
            armTimeout();
          }, delayMs);
          return;
        }
        applyFallback();
      }
    };

    const handleDisconnect = () => {
      if (get().socket !== socket) {
        cleanup();
        return;
      }
      applyFallback();
    };

    socket.on(ServerEvent.EVENT_BATCH, handleMatchEvent);
    socket.on(ServerEvent.SNAPSHOT, handleMatchEvent);
    socket.on(ServerEvent.ERROR, handleError);
    socket.on("disconnect", handleDisconnect);

    armTimeout();
  },
});
