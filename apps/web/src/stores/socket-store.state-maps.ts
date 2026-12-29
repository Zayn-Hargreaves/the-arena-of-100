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
const activeJoinRoomCounts = new Map<string, number>();
const supersededJoinRoomCodes = new Set<string>();
let matchmakingQueueEpoch = 0;
let hasPendingJoinMatchmakingEpoch = false;

export function beginJoinRoomRequest(roomCode: string): void {
  supersededJoinRoomCodes.delete(roomCode);
  for (const activeCode of activeJoinRoomCounts.keys()) {
    if (activeCode !== roomCode) {
      if (supersededJoinRoomCodes.has(activeCode)) {
        supersededJoinRoomCodes.delete(activeCode);
      } else if (supersededJoinRoomCodes.size >= MAX_SUPERSEDED_JOIN_CODES) {
        const oldest = supersededJoinRoomCodes.values().next().value;
        if (oldest !== undefined) {
          supersededJoinRoomCodes.delete(oldest);
        }
      }
      supersededJoinRoomCodes.add(activeCode);
    }
  }
  activeJoinRoomCounts.set(
    roomCode,
    (activeJoinRoomCounts.get(roomCode) ?? 0) + 1,
  );
}

export function finishJoinRoomRequest(roomCode: string): void {
  const next = (activeJoinRoomCounts.get(roomCode) ?? 0) - 1;
  if (next <= 0) {
    activeJoinRoomCounts.delete(roomCode);
  } else {
    activeJoinRoomCounts.set(roomCode, next);
  }
}

export function supersedeAllActiveJoinRooms(): void {
  for (const activeCode of activeJoinRoomCounts.keys()) {
    if (supersededJoinRoomCodes.has(activeCode)) {
      supersededJoinRoomCodes.delete(activeCode);
    } else if (supersededJoinRoomCodes.size >= MAX_SUPERSEDED_JOIN_CODES) {
      const oldest = supersededJoinRoomCodes.values().next().value;
      if (oldest !== undefined) {
        supersededJoinRoomCodes.delete(oldest);
      }
    }
    supersededJoinRoomCodes.add(activeCode);
  }
}

export function consumeSupersededJoinRoomCode(roomCode: string): boolean {
  return supersededJoinRoomCodes.delete(roomCode);
}

export function clearJoinRoomTrackingState(): void {
  activeJoinRoomCounts.clear();
  supersededJoinRoomCodes.clear();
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
  supersededJoinRoomCodes.clear();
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
