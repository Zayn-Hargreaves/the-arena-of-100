import type { CardId } from "@arena/shared";
import type { Socket } from "socket.io-client";
import type { CardOfferState, CardState } from "./socket-store.types";

export interface AuthWaitTimeoutControl {
  pause: () => void;
  restart: () => void;
}

export interface ActiveAuthWait {
  generation: number;
  promise: Promise<void>;
}

export const authWaitAbortControllers = new WeakMap<object, AbortController>();
export const authTimeoutControls = new WeakMap<
  object,
  AuthWaitTimeoutControl
>();
export const activeManagedAuthWaits = new WeakMap<object, ActiveAuthWait>();
export const usedStateTokenForReauth = new WeakMap<object, number>();
export const staleTokenRefreshAttempted = new WeakSet<object>();
export const staleTokenRefreshInFlight = new WeakMap<object, number>();

export function isUsedStateTokenForReauth(
  socket: Socket,
  getAuthGeneration: () => number,
): boolean {
  const startedGen = usedStateTokenForReauth.get(socket);
  if (startedGen === undefined) return false;
  if (startedGen !== getAuthGeneration()) {
    usedStateTokenForReauth.delete(socket);
    return false;
  }
  return true;
}

export function isStaleTokenRefreshInFlight(
  socket: Socket,
  getAuthGeneration: () => number,
): boolean {
  const startedGen = staleTokenRefreshInFlight.get(socket);
  if (startedGen === undefined) return false;
  if (startedGen !== getAuthGeneration()) {
    staleTokenRefreshInFlight.delete(socket);
    return false;
  }
  return true;
}

export function shouldIgnoreAuthWaitError(
  socket: Socket,
  getAuthGeneration: () => number,
): boolean {
  return (
    isStaleTokenRefreshInFlight(socket, getAuthGeneration) ||
    (isUsedStateTokenForReauth(socket, getAuthGeneration) &&
      !staleTokenRefreshAttempted.has(socket))
  );
}

export function clearSocketAuthWaitTracking(socket: Socket): void {
  usedStateTokenForReauth.delete(socket);
  staleTokenRefreshAttempted.delete(socket);
  staleTokenRefreshInFlight.delete(socket);
}

export function abortAuthWaitForSocket(socket: Socket, reason?: Error): void {
  authTimeoutControls.delete(socket);
  activeManagedAuthWaits.delete(socket);
  const controller = authWaitAbortControllers.get(socket);
  if (controller) {
    authWaitAbortControllers.delete(socket);
    controller.abort(reason);
  }
}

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
// that the server echoes on ROOM_JOINED / ERROR. `activeJoinRequests` is an
// allowlist of currently valid, non-superseded, unsettled client requests: any
// ROOM_JOINED carrying a requestId missing from this map (superseded, evicted
// past MAX_ACTIVE_JOIN_REQUESTS, already settled, or from a prior socket) is
// treated as stale. Server-initiated ROOM_JOINED (session restore after
// AUTHENTICATE) carries no requestId and is never treated as stale.
const MAX_ACTIVE_JOIN_REQUESTS = 128;
const MAX_CANCELLED_QUEUE_ATTEMPTS = 32;
const activeJoinRequests = new Map<string, string>();
const compensationJoinRequests = new Map<
  string,
  { roomCode: string; timeoutId: ReturnType<typeof setTimeout> | null }
>();
const timedOutCompensationJoinRequests = new Map<string, string>();
const roomsNeedingCompensation = new Map<string, string>();
const cancelledQueueAttemptIds = new Set<string>();
const activeCreateRoomOriginRoomIds = new Map<number, string | null>();
let createRoomRequestSeq = 0;
let matchmakingQueueEpoch = 0;
let hasPendingJoinMatchmakingEpoch = false;
let requestedSnapshotMatchId: string | null = null;
let snapshotRequestCancelEpoch = 0;

export function beginJoinRoomRequest(
  roomCode: string,
  requestId: string,
): string[] {
  const supersededCompRoomCodes: string[] = [];
  for (const [activeReqId, activeCode] of activeJoinRequests.entries()) {
    if (activeCode !== roomCode) {
      activeJoinRequests.delete(activeReqId);
      const compCode = consumeCompensationJoinRequest(activeReqId);
      if (compCode) supersededCompRoomCodes.push(compCode);
    }
  }
  if (activeJoinRequests.has(requestId)) {
    activeJoinRequests.delete(requestId);
  } else if (activeJoinRequests.size >= MAX_ACTIVE_JOIN_REQUESTS) {
    const oldestReqId = activeJoinRequests.keys().next().value;
    if (oldestReqId !== undefined) {
      activeJoinRequests.delete(oldestReqId);
      const compCode = consumeCompensationJoinRequest(oldestReqId);
      if (compCode) supersededCompRoomCodes.push(compCode);
    }
  }
  activeJoinRequests.set(requestId, roomCode);
  return supersededCompRoomCodes;
}

/**
 * Removes a join request from the active allowlist once settled.
 */
export function finishJoinRoomRequest(requestId: string): boolean {
  return activeJoinRequests.delete(requestId);
}

export function supersedeAllActiveJoinRooms(): string[] {
  const supersededCompRoomCodes: string[] = [];
  for (const activeReqId of activeJoinRequests.keys()) {
    const compCode = consumeCompensationJoinRequest(activeReqId);
    if (compCode) supersededCompRoomCodes.push(compCode);
  }
  activeJoinRequests.clear();
  return supersededCompRoomCodes;
}

/**
 * Consumes a client requestId from the active allowlist and returns true when
 * the ROOM_JOINED is stale (superseded, evicted, already settled, or unknown).
 * ROOM_JOINED without a requestId is a server-initiated restore and is never
 * treated as stale.
 */
export function consumeSupersededJoinRequest(requestId?: string): boolean {
  if (requestId === undefined) return false;
  return !activeJoinRequests.delete(requestId);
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
  for (const code of activeJoinRequests.values()) {
    if (code === roomCode) {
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
  return activeJoinRequests.size > 0;
}

export function trackCompensationJoinRequest(
  requestId: string,
  roomCode: string,
  timeoutId: ReturnType<typeof setTimeout> | null = null,
): void {
  const existing = compensationJoinRequests.get(requestId);
  if (existing) {
    if (existing.timeoutId !== null) clearTimeout(existing.timeoutId);
    compensationJoinRequests.delete(requestId);
  } else if (compensationJoinRequests.size >= MAX_ACTIVE_JOIN_REQUESTS) {
    const oldest = compensationJoinRequests.entries().next().value;
    if (oldest !== undefined) {
      const [oldestReqId, oldestEntry] = oldest;
      if (oldestEntry.timeoutId !== null) clearTimeout(oldestEntry.timeoutId);
      compensationJoinRequests.delete(oldestReqId);
    }
  }
  compensationJoinRequests.set(requestId, { roomCode, timeoutId });
}

export function consumeCompensationJoinRequest(
  requestId?: string,
): string | null {
  if (requestId === undefined) return null;
  const entry = compensationJoinRequests.get(requestId);
  if (!entry) return null;
  if (entry.timeoutId !== null) clearTimeout(entry.timeoutId);
  compensationJoinRequests.delete(requestId);
  return entry.roomCode;
}

export function clearCompensationJoinRequestsForRoom(roomCode: string): void {
  for (const [reqId, entry] of compensationJoinRequests.entries()) {
    if (entry.roomCode === roomCode) {
      if (entry.timeoutId !== null) clearTimeout(entry.timeoutId);
      compensationJoinRequests.delete(reqId);
      activeJoinRequests.delete(reqId);
    }
  }
}

export function markCompensationJoinRequestTimedOut(
  requestId: string,
  roomCode: string,
): void {
  if (timedOutCompensationJoinRequests.has(requestId)) {
    timedOutCompensationJoinRequests.delete(requestId);
  } else if (
    timedOutCompensationJoinRequests.size >= MAX_ACTIVE_JOIN_REQUESTS
  ) {
    const oldestReqId = timedOutCompensationJoinRequests.keys().next().value;
    if (oldestReqId !== undefined) {
      timedOutCompensationJoinRequests.delete(oldestReqId);
    }
  }
  timedOutCompensationJoinRequests.set(requestId, roomCode);
}

export function consumeTimedOutCompensationJoinRequest(
  requestId?: string,
): string | null {
  if (requestId === undefined) return null;
  const roomCode = timedOutCompensationJoinRequests.get(requestId);
  if (roomCode === undefined) return null;
  timedOutCompensationJoinRequests.delete(requestId);
  return roomCode;
}

export function clearTimedOutCompensationJoinRequests(): void {
  timedOutCompensationJoinRequests.clear();
}

export function markRoomNeedsCompensation(
  roomId: string,
  roomCode: string,
): void {
  if (roomsNeedingCompensation.has(roomId)) {
    roomsNeedingCompensation.delete(roomId);
  } else if (roomsNeedingCompensation.size >= MAX_ACTIVE_JOIN_REQUESTS) {
    const oldestRoomId = roomsNeedingCompensation.keys().next().value;
    if (oldestRoomId !== undefined) {
      roomsNeedingCompensation.delete(oldestRoomId);
    }
  }
  roomsNeedingCompensation.set(roomId, roomCode);
}

export function consumeRoomNeedsCompensation(roomId: string): string | null {
  const roomCode = roomsNeedingCompensation.get(roomId);
  if (roomCode === undefined) return null;
  roomsNeedingCompensation.delete(roomId);
  return roomCode;
}

export function clearRoomNeedsCompensation(): void {
  roomsNeedingCompensation.clear();
}

export function markQueueAttemptCancelled(
  queueAttemptId?: string | null,
): void {
  if (!queueAttemptId) return;
  if (cancelledQueueAttemptIds.has(queueAttemptId)) {
    cancelledQueueAttemptIds.delete(queueAttemptId);
  } else if (cancelledQueueAttemptIds.size >= MAX_CANCELLED_QUEUE_ATTEMPTS) {
    const oldestId = cancelledQueueAttemptIds.values().next().value;
    if (oldestId !== undefined) {
      cancelledQueueAttemptIds.delete(oldestId);
    }
  }
  cancelledQueueAttemptIds.add(queueAttemptId);
}

export function isQueueAttemptCancelled(
  queueAttemptId?: string | null,
): boolean {
  if (!queueAttemptId) return false;
  return cancelledQueueAttemptIds.has(queueAttemptId);
}

export function clearCancelledQueueAttempts(): void {
  cancelledQueueAttemptIds.clear();
}

export function recordRequestedSnapshotMatch(matchId: string): void {
  requestedSnapshotMatchId = matchId;
}

export function isRequestedSnapshotMatch(matchId: string): boolean {
  return requestedSnapshotMatchId === matchId;
}

export function consumeRequestedSnapshotMatch(matchId: string): boolean {
  if (requestedSnapshotMatchId !== matchId) return false;
  requestedSnapshotMatchId = null;
  return true;
}

export function clearRequestedSnapshotMatch(): void {
  requestedSnapshotMatchId = null;
}

export function getSnapshotRequestCancelEpoch(): number {
  return snapshotRequestCancelEpoch;
}

export function cancelPendingSnapshotRequests(): void {
  requestedSnapshotMatchId = null;
  snapshotRequestCancelEpoch += 1;
}

export function clearJoinRoomTrackingState(): void {
  for (const entry of compensationJoinRequests.values()) {
    if (entry.timeoutId !== null) clearTimeout(entry.timeoutId);
  }
  activeJoinRequests.clear();
  compensationJoinRequests.clear();
  timedOutCompensationJoinRequests.clear();
  roomsNeedingCompensation.clear();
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

export function hasPendingCardCommand(
  type: "PICK" | "PLAY",
  matchId: string,
  offerSeqNo: number,
  cardId?: CardId,
): boolean {
  for (const cmd of pendingCardCommands.values()) {
    if (
      cmd.type === type &&
      cmd.matchId === matchId &&
      cmd.offerSeqNo === offerSeqNo &&
      (cardId === undefined || cmd.cardId === cardId)
    ) {
      return true;
    }
  }
  return false;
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
  clearCancelledQueueAttempts();
  clearRequestedSnapshotMatch();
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
