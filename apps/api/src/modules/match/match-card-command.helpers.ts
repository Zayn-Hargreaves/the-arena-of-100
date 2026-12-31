import { Logger } from "@nestjs/common";
import { Server } from "socket.io";
import type { MatchStateMachine } from "@arena/game-core";
import {
  ClientEvent,
  ErrorCode,
  ERROR_MESSAGE_KEYS,
  RoomError,
  ServerEvent,
  type CardEffect,
} from "@arena/shared";

export interface CanonicalCardEvent {
  payload: Record<string, unknown>;
  seqNo: number;
  timestamp: number;
}

export function findCanonicalCardEvent(
  stateMachine: MatchStateMachine,
  type: "CARD_PICKED" | "CARD_RESOLVED",
  playerId: string,
  cardId: string,
  offerSeqNo: number,
): CanonicalCardEvent | null {
  let found: CanonicalCardEvent | null = null;
  stateMachine.forEachEvent((entry) => {
    if (entry.type !== type) return;
    const payload = (entry.payload ?? {}) as Record<string, unknown>;
    const eventPlayerId =
      type === "CARD_PICKED" ? payload.playerId : payload.playedByPlayerId;
    const eventCardId =
      type === "CARD_PICKED" ? payload.selectedCardId : payload.cardId;
    if (
      eventPlayerId !== playerId ||
      eventCardId !== cardId ||
      payload.offerSeqNo !== offerSeqNo
    ) {
      return;
    }
    found = {
      payload,
      seqNo: entry.seqNo,
      timestamp: entry.timestamp,
    };
    return false;
  }, "reverse");
  return found;
}

function formatCommandErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error == null) {
    return "null";
  }
  if (
    typeof error === "string" ||
    typeof error === "number" ||
    typeof error === "boolean" ||
    typeof error === "bigint" ||
    typeof error === "symbol"
  ) {
    return String(error);
  }
  if (typeof error === "object") {
    try {
      const json: string | undefined = JSON.stringify(error);
      return json ?? "[unserializable]";
    } catch {
      return "[unserializable]";
    }
  }
  return "[function]";
}

export function emitPlayerCommandError(
  logger: Logger,
  server: Server,
  userId: string,
  failedEvent: ClientEvent,
  commandId: string | undefined,
  error: unknown,
  extra?: { submissionId?: string },
): void {
  const extraPayload = extra ?? {};
  const commandPayload = commandId ? { commandId } : {};
  if (error instanceof RoomError) {
    server.to(`player:${userId}`).emit(ServerEvent.ERROR, {
      code: error.code,
      message: ERROR_MESSAGE_KEYS[error.code],
      failedEvent,
      ...commandPayload,
      ...extraPayload,
    });
    return;
  }
  const detail = formatCommandErrorDetail(error);
  logger.warn(
    `emitPlayerCommandError: non-RoomError for ${userId} on ${failedEvent}/${commandId}: ${detail}`,
  );
  server.to(`player:${userId}`).emit(ServerEvent.ERROR, {
    code: ErrorCode.INVALID_PAYLOAD,
    message: ERROR_MESSAGE_KEYS[ErrorCode.INVALID_PAYLOAD],
    failedEvent,
    ...commandPayload,
    ...extraPayload,
  });
}

function sanitizeUnhandledEffect(effect: never): CardEffect {
  return effect;
}

export function sanitizeCardEffect(effect: CardEffect): CardEffect {
  switch (effect.kind) {
    case "OPTION_DISABLE":
      return { ...effect, indexes: [] };
    case "OPTION_FAKE":
      return { ...effect, indexes: [] };
    case "HINT_REVEAL":
      return { ...effect, partial: "" };
    case "HAND_DESTROY":
      return { ...effect, destroyedCardIds: [] };
    case "TIMER_MODIFY":
    case "OPTION_LOCK":
    case "DELAY_RENDER":
    case "VISUAL_OVERLAY":
    case "SEMANTIC_FLIP":
    case "QUESTION_REPLAY":
    case "SHIELD":
    case "SCORE_MULT":
    case "SECOND_CHANCE":
      return effect;
    default:
      /* c8 ignore next */
      return sanitizeUnhandledEffect(effect);
  }
}

export interface BuildCardResolvedPayloadInput {
  seqNo: number;
  matchId: string;
  roundNo: number;
  cardId: string;
  offerSeqNo: number;
  playedByPlayerId: string;
  targetPlayerIds: string[];
  blockedTargetIds?: string[];
  serverTimestamp: number;
  expiresAtServer: number | null;
  remainingMs: number | null;
  effect: CardEffect;
}

export function buildCardResolvedPayload(
  input: BuildCardResolvedPayloadInput,
): Record<string, unknown> {
  const targetRoundNo =
    input.effect.kind === "SHIELD"
      ? input.effect.expiresAtRound
      : input.roundNo;

  return {
    seqNo: input.seqNo,
    matchId: input.matchId,
    roundNo: input.roundNo,
    targetRoundNo,
    cardId: input.cardId,
    offerSeqNo: input.offerSeqNo,
    playedByPlayerId: input.playedByPlayerId,
    targetPlayerIds: input.targetPlayerIds,
    ...(input.blockedTargetIds && input.blockedTargetIds.length > 0
      ? { blockedTargetIds: input.blockedTargetIds }
      : {}),
    resolution: input.expiresAtServer === null ? "MUTATION" : "TEMPORARY",
    serverTimestamp: input.serverTimestamp,
    expiresAtServer: input.expiresAtServer,
    remainingMs: input.remainingMs,
    effect: input.effect,
  };
}

export function emitCardResolved(
  logger: Logger,
  server: Server,
  roomId: string | undefined,
  payload: Record<string, unknown>,
): void {
  const matchId = payload.matchId as string | undefined;
  const rawTargets = payload.targetPlayerIds;
  const targetPlayerIds =
    Array.isArray(rawTargets) &&
    rawTargets.every((id) => typeof id === "string")
      ? rawTargets
      : null;
  if (targetPlayerIds === null) {
    logger.warn(
      `emitCardResolved: replay skipped for ${
        matchId ?? "unknown"
      }: targetPlayerIds not a string array (got ${typeof rawTargets})`,
    );
    return;
  }
  const resolvedEffect = payload.effect as CardEffect | undefined;
  if (!roomId) {
    logger.warn(
      `emitCardResolved: replay skipped for ${matchId ?? "unknown"}: missing roomId`,
    );
    return;
  }
  if (resolvedEffect == null) {
    logger.warn(
      `emitCardResolved: replay skipped for ${matchId ?? "unknown"}: null resolvedEffect`,
    );
    return;
  }
  const rawBlocked = payload.blockedTargetIds;
  const blockedTargetIds =
    Array.isArray(rawBlocked) &&
    rawBlocked.every((id) => typeof id === "string") &&
    rawBlocked.length > 0
      ? rawBlocked
      : undefined;
  const baseFrame = {
    matchId,
    roundNo: payload.roundNo,
    targetRoundNo:
      typeof payload.targetRoundNo === "number"
        ? payload.targetRoundNo
        : undefined,
    cardId: payload.cardId as string,
    offerSeqNo: payload.offerSeqNo,
    playedByPlayerId: payload.playedByPlayerId as string,
    targetPlayerIds: targetPlayerIds.slice(),
    ...(blockedTargetIds ? { blockedTargetIds: blockedTargetIds.slice() } : {}),
    resolution: payload.resolution,
    serverTimestamp: payload.serverTimestamp,
    seqNo: payload.seqNo,
    expiresAtServer: payload.expiresAtServer,
    remainingMs: payload.remainingMs,
  };
  const fullEffectRooms = targetPlayerIds.map((id) => `player:${id}`);
  server
    .to(`room:${roomId}`)
    .except(fullEffectRooms)
    .emit(ServerEvent.CARD_RESOLVED, {
      ...baseFrame,
      effect: sanitizeCardEffect(resolvedEffect),
    });
  for (const targetId of targetPlayerIds) {
    server.to(`player:${targetId}`).emit(ServerEvent.CARD_RESOLVED, {
      ...baseFrame,
      effect: resolvedEffect,
    });
  }
}
