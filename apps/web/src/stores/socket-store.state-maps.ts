import type { CardId } from "@arena/shared";
import type { CardOfferState, CardState } from "./socket-store.types";

export interface PendingTopicVoteCommand {
  commandId: string;
  matchId: string;
  topic: string;
}

export type PendingCardCommand =
  | {
      type: "PICK";
      commandId: string;
      matchId: string;
      cardId: CardId;
      offerSeqNo: number;
      addedToHand: boolean;
      previousOffer: CardOfferState | null;
    }
  | {
      type: "PLAY";
      commandId: string;
      matchId: string;
      cardId: CardId;
      offerSeqNo: number;
      addedToPlayed: boolean;
    };

export interface PendingSecondChanceConsumption {
  matchId: string;
  cardState: CardState;
}

export const pendingTopicVoteCommandsByMatch = new Map<
  string,
  PendingTopicVoteCommand[]
>();
export const confirmedTopicVoteBaselineByMatch = new Map<
  string,
  string | null
>();
export const pendingCardCommands = new Map<string, PendingCardCommand>();
export const consumedSecondChanceBySubmissionId = new Map<
  string,
  PendingSecondChanceConsumption
>();

const MAX_SUPERSEDED_JOIN_CODES = 16;
const MAX_SUPERSEDED_JOIN_REQUEST_IDS = 128;
const MAX_ACTIVE_JOIN_REQUESTS = 128;
const activeJoinRoomCounts = new Map<string, number>();
const activeJoinRequests = new Map<string, string>();
const supersededJoinRoomCodes = new Map<string, number>();
const supersededJoinRequestIds = new Set<string>();
let matchmakingQueueEpoch = 0;
let hasPendingJoinMatchmakingEpoch = false;

function markSupersededJoinRoomCode(roomCode: string, count: number): void {
  const existing = supersededJoinRoomCodes.get(roomCode) ?? 0;
  const nextCount = Math.max(existing, count);
  if (nextCount <= 0) return;

  if (supersededJoinRoomCodes.has(roomCode)) {
    supersededJoinRoomCodes.delete(roomCode);
  } else if (supersededJoinRoomCodes.size >= MAX_SUPERSEDED_JOIN_CODES) {
    const oldest = supersededJoinRoomCodes.keys().next().value;
    if (oldest !== undefined) {
      supersededJoinRoomCodes.delete(oldest);
    }
  }
  supersededJoinRoomCodes.set(roomCode, nextCount);
}

function markSupersededJoinRequestId(requestId: string): void {
  if (supersededJoinRequestIds.has(requestId)) {
    supersededJoinRequestIds.delete(requestId);
  } else if (supersededJoinRequestIds.size >= MAX_SUPERSEDED_JOIN_REQUEST_IDS) {
    const oldest = supersededJoinRequestIds.values().next().value;
    if (oldest !== undefined) {
      supersededJoinRequestIds.delete(oldest);
    }
  }
  supersededJoinRequestIds.add(requestId);
}

function decrementActiveJoinRoomCount(roomCode: string): void {
  const next = (activeJoinRoomCounts.get(roomCode) ?? 0) - 1;
  if (next <= 0) {
    activeJoinRoomCounts.delete(roomCode);
  } else {
    activeJoinRoomCounts.set(roomCode, next);
  }
}

export function beginJoinRoomRequest(
  roomCode: string,
  requestId?: string,
): void {
  if (!requestId) {
    supersededJoinRoomCodes.delete(roomCode);
  }
  for (const [activeCode, activeCount] of activeJoinRoomCounts.entries()) {
    if (activeCode !== roomCode) {
      markSupersededJoinRoomCode(activeCode, activeCount);
    }
  }
  for (const [activeReqId, activeCode] of activeJoinRequests.entries()) {
    if (activeCode !== roomCode) {
      markSupersededJoinRequestId(activeReqId);
    }
  }
  if (requestId) {
    const existingCode = activeJoinRequests.get(requestId);
    if (existingCode !== undefined) {
      activeJoinRequests.delete(requestId);
      decrementActiveJoinRoomCount(existingCode);
    } else if (activeJoinRequests.size >= MAX_ACTIVE_JOIN_REQUESTS) {
      const oldest = activeJoinRequests.entries().next().value;
      if (oldest !== undefined) {
        const [oldestReqId, oldestCode] = oldest;
        activeJoinRequests.delete(oldestReqId);
        decrementActiveJoinRoomCount(oldestCode);
      }
    }
    activeJoinRequests.set(requestId, roomCode);
  }
  activeJoinRoomCounts.set(
    roomCode,
    (activeJoinRoomCounts.get(roomCode) ?? 0) + 1,
  );
}

export function finishJoinRoomRequest(
  roomCode: string,
  requestId?: string,
  clearSupersededOnReject = false,
): void {
  if (requestId) {
    const wasActive = activeJoinRequests.delete(requestId);
    if (!wasActive) {
      return;
    }
    if (clearSupersededOnReject) {
      const wasSuperseded = supersededJoinRequestIds.delete(requestId);
      if (wasSuperseded) {
        consumeSupersededJoinRoomCode(roomCode);
      }
    }
  }
  decrementActiveJoinRoomCount(roomCode);
  if (!requestId && clearSupersededOnReject) {
    consumeSupersededJoinRoomCode(roomCode);
  }
}

export function supersedeAllActiveJoinRooms(): void {
  for (const [activeCode, activeCount] of activeJoinRoomCounts.entries()) {
    markSupersededJoinRoomCode(activeCode, activeCount);
  }
  for (const activeReqId of activeJoinRequests.keys()) {
    markSupersededJoinRequestId(activeReqId);
  }
}

export function consumeSupersededJoinRoomCode(roomCode: string): boolean {
  const remaining = supersededJoinRoomCodes.get(roomCode);
  if (remaining === undefined || remaining <= 0) {
    return false;
  }
  if (remaining <= 1) {
    supersededJoinRoomCodes.delete(roomCode);
  } else {
    supersededJoinRoomCodes.set(roomCode, remaining - 1);
  }
  return true;
}

export function consumeSupersededJoinRequest(
  roomCode: string,
  requestId?: string,
): boolean {
  if (requestId !== undefined) {
    const wasSuperseded = supersededJoinRequestIds.delete(requestId);
    if (wasSuperseded) {
      consumeSupersededJoinRoomCode(roomCode);
      return true;
    }
    if (!activeJoinRequests.has(requestId)) {
      return consumeSupersededJoinRoomCode(roomCode);
    }
    return false;
  }
  return consumeSupersededJoinRoomCode(roomCode);
}

export function clearJoinRoomTrackingState(): void {
  activeJoinRoomCounts.clear();
  activeJoinRequests.clear();
  supersededJoinRoomCodes.clear();
  supersededJoinRequestIds.clear();
}

export function getMatchmakingQueueEpoch(): number {
  return matchmakingQueueEpoch;
}

export function bumpMatchmakingQueueEpoch(): number {
  matchmakingQueueEpoch += 1;
  return matchmakingQueueEpoch;
}

export function markJoinMatchmakingEpoch(): number {
  matchmakingQueueEpoch += 1;
  hasPendingJoinMatchmakingEpoch = true;
  return matchmakingQueueEpoch;
}

export function consumePendingJoinMatchmakingEpoch(): boolean {
  if (!hasPendingJoinMatchmakingEpoch) return false;
  hasPendingJoinMatchmakingEpoch = false;
  return true;
}

export function clearPendingJoinMatchmakingEpoch(): void {
  hasPendingJoinMatchmakingEpoch = false;
}

export function enqueuePendingTopicVoteCommand(
  cmd: PendingTopicVoteCommand,
  currentBaseline: string | null,
): string | null {
  const matchCmds = pendingTopicVoteCommandsByMatch.get(cmd.matchId) ?? [];

  if (
    !confirmedTopicVoteBaselineByMatch.has(cmd.matchId) ||
    matchCmds.length === 0
  ) {
    confirmedTopicVoteBaselineByMatch.set(cmd.matchId, currentBaseline);
  }

  matchCmds.push(cmd);
  pendingTopicVoteCommandsByMatch.set(cmd.matchId, matchCmds);

  return getEffectiveTopicVote(cmd.matchId);
}

export function trackPendingCardCommand(cmd: PendingCardCommand): void {
  pendingCardCommands.set(cmd.commandId, cmd);
}

export function recordPendingSecondChanceConsumption(
  submissionId: string,
  entry: PendingSecondChanceConsumption,
): void {
  consumedSecondChanceBySubmissionId.set(submissionId, entry);
}

export function resetSocketStateMaps(): void {
  pendingTopicVoteCommandsByMatch.clear();
  confirmedTopicVoteBaselineByMatch.clear();
  pendingCardCommands.clear();
  consumedSecondChanceBySubmissionId.clear();
  activeJoinRoomCounts.clear();
  activeJoinRequests.clear();
  supersededJoinRoomCodes.clear();
  supersededJoinRequestIds.clear();
  matchmakingQueueEpoch = 0;
  hasPendingJoinMatchmakingEpoch = false;
}

export function hasPendingTopicVoteCommands(matchId: string): boolean {
  return (pendingTopicVoteCommandsByMatch.get(matchId)?.length ?? 0) > 0;
}

export function setConfirmedTopicVoteBaseline(
  matchId: string,
  baseline: string | null,
): void {
  confirmedTopicVoteBaselineByMatch.set(matchId, baseline);
}

export function clearTopicVoteState(matchId?: string) {
  if (matchId) {
    pendingTopicVoteCommandsByMatch.delete(matchId);
    confirmedTopicVoteBaselineByMatch.delete(matchId);
  } else {
    pendingTopicVoteCommandsByMatch.clear();
    confirmedTopicVoteBaselineByMatch.clear();
  }
}

export function clearCardCommandState(matchId?: string) {
  if (matchId) {
    for (const [cmdId, cmd] of pendingCardCommands.entries()) {
      if (cmd.matchId === matchId) {
        pendingCardCommands.delete(cmdId);
      }
    }
    for (const [subId, entry] of consumedSecondChanceBySubmissionId.entries()) {
      if (entry.matchId === matchId) {
        consumedSecondChanceBySubmissionId.delete(subId);
      }
    }
  } else {
    pendingCardCommands.clear();
    consumedSecondChanceBySubmissionId.clear();
  }
}

export function getEffectiveTopicVote(matchId: string): string | null {
  const pending = pendingTopicVoteCommandsByMatch.get(matchId);
  return (
    pending?.[pending.length - 1]?.topic ??
    confirmedTopicVoteBaselineByMatch.get(matchId) ??
    null
  );
}

export function resolvePendingCardCommand(
  type: "PICK" | "PLAY",
  matchId: string,
  cardId: CardId,
  commandId?: string,
): void {
  if (commandId && pendingCardCommands.has(commandId)) {
    pendingCardCommands.delete(commandId);
    return;
  }
  for (const [cmdId, cmd] of pendingCardCommands.entries()) {
    if (cmd.type === type && cmd.matchId === matchId && cmd.cardId === cardId) {
      pendingCardCommands.delete(cmdId);
      break;
    }
  }
}
