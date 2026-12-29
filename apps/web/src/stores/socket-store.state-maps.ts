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

// JOIN_ROOM correlation is keyed strictly by the client-generated `requestId`
// that the server echoes on ROOM_JOINED / ERROR. Server-initiated ROOM_JOINED
// (session restore after AUTHENTICATE) carries no requestId and is therefore
// never treated as superseded.
const MAX_SUPERSEDED_JOIN_REQUEST_IDS = 128;
const MAX_ACTIVE_JOIN_REQUESTS = 128;
const activeJoinRequests = new Map<string, string>();
const supersededJoinRequestIds = new Set<string>();
const compensationJoinRequests = new Map<string, string>();
const activeCreateRoomOriginRoomIds = new Map<number, string | null>();
let createRoomRequestSeq = 0;
let matchmakingQueueEpoch = 0;
let hasPendingJoinMatchmakingEpoch = false;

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

export function beginJoinRoomRequest(
  roomCode: string,
  requestId: string,
): void {
  for (const [activeReqId, activeCode] of activeJoinRequests.entries()) {
    if (activeCode !== roomCode) {
      markSupersededJoinRequestId(activeReqId);
    }
  }
  if (activeJoinRequests.has(requestId)) {
    activeJoinRequests.delete(requestId);
  } else if (activeJoinRequests.size >= MAX_ACTIVE_JOIN_REQUESTS) {
    const oldestReqId = activeJoinRequests.keys().next().value;
    if (oldestReqId !== undefined) {
      activeJoinRequests.delete(oldestReqId);
    }
  }
  activeJoinRequests.set(requestId, roomCode);
}

/**
 * Marks a join request as settled. A superseded request that the server
 * explicitly rejected can never produce a late ROOM_JOINED, so its superseded
 * marker is dropped; on timeout the marker is kept so a late ROOM_JOINED is
 * still ignored.
 */
export function finishJoinRoomRequest(
  requestId: string,
  rejectedByServer = false,
): void {
  const wasActive = activeJoinRequests.delete(requestId);
  if (wasActive && rejectedByServer) {
    supersededJoinRequestIds.delete(requestId);
  }
}

export function supersedeAllActiveJoinRooms(): void {
  for (const activeReqId of activeJoinRequests.keys()) {
    markSupersededJoinRequestId(activeReqId);
  }
}

/**
 * Returns true (and consumes the marker) when a ROOM_JOINED belongs to a join
 * request the user has since abandoned. ROOM_JOINED without a requestId is a
 * server-initiated restore and is never superseded.
 */
export function consumeSupersededJoinRequest(requestId?: string): boolean {
  if (requestId === undefined) return false;
  return supersededJoinRequestIds.delete(requestId);
}

export function beginCreateRoomRequest(originRoomId: string | null): number {
  createRoomRequestSeq += 1;
  const token = createRoomRequestSeq;
  if (activeCreateRoomOriginRoomIds.size >= MAX_ACTIVE_JOIN_REQUESTS) {
    const oldestToken = activeCreateRoomOriginRoomIds.keys().next().value;
    if (oldestToken !== undefined) {
      activeCreateRoomOriginRoomIds.delete(oldestToken);
    }
  }
  activeCreateRoomOriginRoomIds.set(token, originRoomId);
  return token;
}

export function finishCreateRoomRequest(token: number): void {
  activeCreateRoomOriginRoomIds.delete(token);
}

export function hasActiveJoinRequestForRoom(roomCode: string): boolean {
  for (const [reqId, code] of activeJoinRequests.entries()) {
    if (code === roomCode && !supersededJoinRequestIds.has(reqId)) {
      return true;
    }
  }
  return false;
}

export function hasPendingRoomTransition(
  currentRoomId: string | null,
): boolean {
  for (const originRoomId of activeCreateRoomOriginRoomIds.values()) {
    if (originRoomId === currentRoomId) {
      return true;
    }
  }
  for (const reqId of activeJoinRequests.keys()) {
    if (!supersededJoinRequestIds.has(reqId)) {
      return true;
    }
  }
  return false;
}

export function trackCompensationJoinRequest(
  requestId: string,
  roomCode: string,
): void {
  if (compensationJoinRequests.has(requestId)) {
    compensationJoinRequests.delete(requestId);
  } else if (compensationJoinRequests.size >= MAX_ACTIVE_JOIN_REQUESTS) {
    const oldestReqId = compensationJoinRequests.keys().next().value;
    if (oldestReqId !== undefined) {
      compensationJoinRequests.delete(oldestReqId);
    }
  }
  compensationJoinRequests.set(requestId, roomCode);
}

export function consumeCompensationJoinRequest(
  requestId?: string,
): string | null {
  if (requestId === undefined) return null;
  const roomCode = compensationJoinRequests.get(requestId) ?? null;
  if (roomCode !== null) {
    compensationJoinRequests.delete(requestId);
  }
  return roomCode;
}

export function clearJoinRoomTrackingState(): void {
  activeJoinRequests.clear();
  supersededJoinRequestIds.clear();
  compensationJoinRequests.clear();
  activeCreateRoomOriginRoomIds.clear();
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
  clearJoinRoomTrackingState();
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
