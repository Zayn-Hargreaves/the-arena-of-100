import { Logger } from "@nestjs/common";
import { Server } from "socket.io";
import { resolveCardEffect, type MatchStateMachine } from "@arena/game-core";
import {
  ClientEvent,
  ErrorCode,
  MatchStatus,
  PlayerStatus,
  RoomError,
  type CardEffect,
  type CardId,
} from "@arena/shared";
import type { RedisService } from "../redis/redis.service";
import type { MatchService } from "./match.service";
import type { MatchOwnershipService } from "./match-ownership.service";
import type { CommandOutcome } from "./match-command.service";
import type {
  CardPickBody,
  CardPlayBody,
  CommandEnvelope,
} from "./dto/match-command.dto";
import {
  assertCardId,
  validateCardCommand,
  validateOfferCorrelation,
} from "./card-validator";
import {
  buildCardResolvedPayload,
  emitCardResolved,
  emitPlayerCommandError,
  findCanonicalCardEvent,
} from "./match-card-command.helpers";
import { expandCardTargets, makeCardResolveRng } from "./match-card-targeting";
import { appliedSetKey } from "./match-command.keys";
import { emitCardPicked } from "./game-loop.events";

interface CardCommandContext {
  redis: RedisService;
  matchService: MatchService;
  ownership: MatchOwnershipService;
  logger: Logger;
}

type DuplicateRecovery =
  | "RECOVERED"
  | "UNVERIFIED"
  | "RETRY"
  | "DUPLICATE_EVENT";

interface DuplicateCardRecoveryConfig {
  eventType: "CARD_PICKED" | "CARD_RESOLVED";
  failedEvent: ClientEvent;
  reemit: (
    context: CardCommandContext,
    server: Server,
    roomId: string | undefined,
    matchId: string,
    payload: Record<string, unknown>,
  ) => void;
}

const DUPLICATE_CARD_RECOVERY_CONFIG: Record<
  "PICK" | "PLAY",
  DuplicateCardRecoveryConfig
> = {
  PICK: {
    eventType: "CARD_PICKED",
    failedEvent: ClientEvent.CARD_PICK,
    reemit: (_context, server, roomId, matchId, payload) => {
      if (!roomId || typeof payload.playerId !== "string") return;
      emitCardPicked(server, roomId, {
        matchId,
        roundNo: payload.roundNo as number,
        playerId: payload.playerId,
        selectedCardId: payload.selectedCardId as CardId,
        offerSeqNo: payload.offerSeqNo as number,
        ...(typeof payload.commandId === "string"
          ? { commandId: payload.commandId }
          : {}),
      });
    },
  },
  PLAY: {
    eventType: "CARD_RESOLVED",
    failedEvent: ClientEvent.CARD_PLAY,
    reemit: (context, server, roomId, _matchId, payload) => {
      emitCardResolved(context.logger, server, roomId, payload);
    },
  },
};

async function recoverDuplicateCardEvent(
  context: CardCommandContext,
  env: CommandEnvelope<CardPickBody | CardPlayBody>,
  server: Server,
  config: DuplicateCardRecoveryConfig,
  cardId: string = env.body.cardId,
): Promise<DuplicateRecovery> {
  if (context.ownership.currentFence(env.matchId) == null) return "RETRY";
  const stateMachine = await context.matchService.getStateMachine(env.matchId);
  if (!stateMachine) return "RETRY";
  const canonical = findCanonicalCardEvent(
    stateMachine,
    config.eventType,
    env.body.userId,
    cardId,
    env.body.offerSeqNo,
  );
  if (!canonical) return "DUPLICATE_EVENT";
  if (
    canonical.payload.eventId !== env.eventId ||
    canonical.payload.commandId !== env.body.commandId
  ) {
    return "UNVERIFIED";
  }
  if (context.ownership.currentFence(env.matchId) == null) return "RETRY";
  config.reemit(
    context,
    server,
    stateMachine.getState().roomId,
    env.matchId,
    canonical.payload,
  );
  return "RECOVERED";
}

/**
 * Recover a duplicate card pick/play command, or emit COMMAND_ID_CONFLICT
 * when canonical event metadata conflicts with the incoming envelope.
 */
async function handleDuplicateCardRecovery(
  context: CardCommandContext,
  env: CommandEnvelope<CardPickBody | CardPlayBody>,
  server: Server,
  kind: "PICK" | "PLAY",
  cardId?: CardId,
): Promise<CommandOutcome> {
  const config = DUPLICATE_CARD_RECOVERY_CONFIG[kind];
  const recovery = await recoverDuplicateCardEvent(
    context,
    env,
    server,
    config,
    cardId,
  );
  if (recovery === "RECOVERED" || recovery === "DUPLICATE_EVENT") {
    return "DUPLICATE_EVENT";
  }
  if (recovery === "RETRY") return "RETRY";
  emitPlayerCommandError(
    context.logger,
    server,
    env.body.userId,
    config.failedEvent,
    env.body.commandId,
    new RoomError(ErrorCode.COMMAND_ID_CONFLICT),
  );
  return "DUPLICATE_SUBMISSION";
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readAppliedEventStatus(
  context: CardCommandContext,
  appliedKey: string,
  eventId: string,
  matchId: string,
  logPrefix: string,
): Promise<"NEW" | "APPLIED" | "RETRY"> {
  try {
    const alreadyApplied = await context.redis.sismember(appliedKey, eventId);
    return alreadyApplied ? "APPLIED" : "NEW";
  } catch (error) {
    context.logger.warn(
      `${logPrefix}: dedup read failed for ${matchId} (RETRY): ${formatErrorMessage(error)}`,
    );
    return "RETRY";
  }
}

function getIneligiblePlayerErrorCode(status: PlayerStatus): ErrorCode | null {
  if (status === PlayerStatus.DISCONNECTED) {
    return ErrorCode.PLAYER_DISCONNECTED;
  }
  if (status === PlayerStatus.ELIMINATED || status === PlayerStatus.WINNER) {
    return ErrorCode.SPECTATOR_CANNOT_ANSWER;
  }
  return null;
}

async function loadEligiblePlayerStateMachine(
  context: CardCommandContext,
  env: CommandEnvelope<CardPickBody | CardPlayBody>,
  server: Server,
  failedEvent: ClientEvent,
): Promise<
  | { ok: true; stateMachine: MatchStateMachine }
  | { ok: false; outcome: CommandOutcome }
> {
  const stateMachine = await context.matchService.getStateMachine(env.matchId);
  if (!stateMachine) return { ok: false, outcome: "RETRY" };

  const userId = env.body.userId;
  const player = stateMachine.getState().players?.get(userId);
  if (!player) {
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      failedEvent,
      env.body.commandId,
      new RoomError(ErrorCode.SPECTATOR_CANNOT_ANSWER),
    );
    return { ok: false, outcome: "DUPLICATE_SUBMISSION" };
  }

  const ineligibleCode = getIneligiblePlayerErrorCode(player.status);
  if (ineligibleCode !== null) {
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      failedEvent,
      env.body.commandId,
      new RoomError(ineligibleCode),
    );
    return { ok: false, outcome: "DUPLICATE_SUBMISSION" };
  }

  return { ok: true, stateMachine };
}

async function persistOrEvict(
  context: CardCommandContext,
  matchId: string,
): Promise<boolean> {
  const persisted = await context.matchService.persistStateMachine(matchId);
  if (persisted !== "APPLIED") {
    context.matchService.evictStateMachine(matchId);
    return false;
  }
  return true;
}

async function markEventApplied(
  redis: RedisService,
  appliedKey: string,
  eventId: string,
): Promise<void> {
  try {
    await redis.sadd(appliedKey, eventId);
  } catch {
    // A redelivery is healable from the persisted state-machine event.
  }
}

export async function applyCardPickCommand(
  context: CardCommandContext,
  env: CommandEnvelope<CardPickBody>,
  server: Server,
): Promise<CommandOutcome> {
  const applied = appliedSetKey(env.matchId);
  const dedupStatus = await readAppliedEventStatus(
    context,
    applied,
    env.eventId,
    env.matchId,
    "applyCardPickAuthoritative",
  );
  if (dedupStatus === "RETRY") return "RETRY";
  if (dedupStatus === "APPLIED") {
    return handleDuplicateCardRecovery(context, env, server, "PICK");
  }

  const loaded = await loadEligiblePlayerStateMachine(
    context,
    env,
    server,
    ClientEvent.CARD_PICK,
  );
  if (!loaded.ok) return loaded.outcome;

  const { stateMachine } = loaded;
  const userId = env.body.userId;

  try {
    assertCardId(env.body.cardId);
    const offeredCardIds =
      stateMachine.getCardOfferForPlayer(userId, env.body.offerSeqNo) ?? [];
    validateOfferCorrelation(env.body.cardId as CardId, offeredCardIds);
    stateMachine.pickCard(
      userId,
      env.body.cardId,
      env.body.offerSeqNo,
      {
        eventId: env.eventId,
        commandId: env.body.commandId,
      },
      Date.now(),
    );
  } catch (error) {
    if (
      !(
        error instanceof RoomError &&
        error.code === ErrorCode.CARD_OFFER_EXPIRED
      ) &&
      stateMachine.getPickedCards(userId).has(env.body.cardId as CardId)
    ) {
      const canonical = findCanonicalCardEvent(
        stateMachine,
        "CARD_PICKED",
        userId,
        env.body.cardId,
        env.body.offerSeqNo,
      );
      if (canonical) {
        return handleDuplicateCardRecovery(context, env, server, "PICK");
      }
      emitPlayerCommandError(
        context.logger,
        server,
        userId,
        ClientEvent.CARD_PICK,
        env.body.commandId,
        new RoomError(ErrorCode.CARD_NOT_IN_HAND),
      );
      return "DUPLICATE_SUBMISSION";
    }
    context.logger.warn(
      `applyCardPickAuthoritative: pickCard rejected for ${env.matchId}/${userId} (acking as no-op): ${formatErrorMessage(error)}`,
    );
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      ClientEvent.CARD_PICK,
      env.body.commandId,
      error,
    );
    return "DUPLICATE_SUBMISSION";
  }

  if (!(await persistOrEvict(context, env.matchId))) {
    return "RETRY";
  }

  const roomId = stateMachine.getState().roomId;
  if (roomId) {
    emitCardPicked(server, roomId, {
      matchId: env.matchId,
      roundNo: stateMachine.getCurrentRound()?.roundNo ?? 0,
      playerId: userId,
      selectedCardId: env.body.cardId,
      offerSeqNo: env.body.offerSeqNo,
      commandId: env.body.commandId,
    });
  } else {
    context.logger.warn(
      `applyCardPickAuthoritative: missing roomId for ${env.matchId}, unable to broadcast CARD_PICKED`,
    );
  }

  await markEventApplied(context.redis, applied, env.eventId);
  return "APPLIED";
}

type ValidatedCardPlay = ReturnType<typeof validateCardCommand>;

function validateCardPlayInput(
  context: CardCommandContext,
  env: CommandEnvelope<CardPlayBody>,
  server: Server,
  stateMachine: MatchStateMachine,
):
  | { ok: true; validated: ValidatedCardPlay; currentRoundNo: number }
  | { ok: false; recoverDuplicate: true }
  | { ok: false; recoverDuplicate?: false; outcome: CommandOutcome } {
  const state = stateMachine.getState();
  const userId = env.body.userId;
  const currentRound = stateMachine.getCurrentRound();
  if (
    state.status !== MatchStatus.ROUND_ACTIVE ||
    currentRound?.status !== "ACTIVE"
  ) {
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      ClientEvent.CARD_PLAY,
      env.body.commandId,
      new RoomError(ErrorCode.ROUND_NOT_ACTIVE),
    );
    return { ok: false, outcome: "DUPLICATE_SUBMISSION" };
  }

  const pickedCards = Array.from(stateMachine.getPickedCards(userId));
  const offeredCardIds =
    stateMachine.getCardOfferForPlayer(userId, env.body.offerSeqNo) ?? [];
  const currentRoundNo = currentRound.roundNo;

  const eligibleRosterPlayerIds = new Set<string>();
  for (const [id, player] of state.players.entries()) {
    if (
      player.status === PlayerStatus.ACTIVE ||
      player.status === PlayerStatus.DISCONNECTED
    ) {
      eligibleRosterPlayerIds.add(id);
    }
  }

  try {
    const validated = validateCardCommand({
      cardId: env.body.cardId,
      offeredCardIds: offeredCardIds as CardId[],
      targetPlayerId: env.body.targetPlayerId,
      rosterPlayerIds: eligibleRosterPlayerIds,
      currentAoeCount: stateMachine.getAoeCountForRound(currentRoundNo),
      playedCardIds: stateMachine.getPlayedCards(userId),
      pickedCards,
      actingPlayerId: userId,
      matchStatus: state.status,
      roundStatus: currentRound.status,
    });
    return { ok: true, validated, currentRoundNo };
  } catch (error) {
    context.logger.warn(
      `applyCardPlayAuthoritative: validateCardCommand rejected for ${env.matchId}/${userId} (acking as no-op): ${formatErrorMessage(error)}`,
    );
    /* c8 ignore next 3 */
    if (stateMachine.getPlayedCards(userId).has(env.body.cardId as CardId)) {
      return { ok: false, recoverDuplicate: true };
    }
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      ClientEvent.CARD_PLAY,
      env.body.commandId,
      error,
    );
    return { ok: false, outcome: "DUPLICATE_SUBMISSION" };
  }
}

function resolveCardPlayEffect(
  context: CardCommandContext,
  env: CommandEnvelope<CardPlayBody>,
  server: Server,
  stateMachine: MatchStateMachine,
  validated: ValidatedCardPlay,
  currentRoundNo: number,
):
  | { ok: true; targetPlayerIds: string[]; resolved: CardEffect }
  | { ok: false; outcome: CommandOutcome } {
  const userId = env.body.userId;
  const resolveRng = makeCardResolveRng(
    env.matchId,
    userId,
    currentRoundNo,
    env.body.offerSeqNo,
    validated.cardId,
  );
  const targetPlayerIds = expandCardTargets(
    env.matchId,
    validated.cardId,
    userId,
    env.body.targetPlayerId,
    currentRoundNo,
    env.body.offerSeqNo,
    stateMachine,
  );
  if (targetPlayerIds.length === 0) {
    context.logger.warn(
      `applyCardPlayAuthoritative: no eligible targets for ${env.matchId}/${userId} cardId=${validated.cardId} (acking as no-op)`,
    );
    const targetPlayer = env.body.targetPlayerId
      ? stateMachine.getState().players.get(env.body.targetPlayerId)
      : undefined;
    const errorCode =
      targetPlayer &&
      targetPlayer.status !== PlayerStatus.ACTIVE &&
      targetPlayer.status !== PlayerStatus.DISCONNECTED
        ? ErrorCode.PLAYER_NOT_IN_ROOM
        : ErrorCode.PLAYER_DISCONNECTED;
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      ClientEvent.CARD_PLAY,
      env.body.commandId,
      new RoomError(errorCode),
    );
    return { ok: false, outcome: "DUPLICATE_SUBMISSION" };
  }

  try {
    const resolved = resolveCardEffect(
      validated.cardId,
      validated.template,
      resolveRng,
      {
        targetHand: stateMachine.getHand(targetPlayerIds[0]!),
        options: stateMachine.getCurrentRound()?.question.options,
        correctAnswer: stateMachine.getCorrectAnswer(),
        currentRoundNo,
      },
    );
    return { ok: true, targetPlayerIds, resolved };
  } catch (error) {
    /* c8 ignore next 13 */
    context.logger.warn(
      `applyCardPlayAuthoritative: resolveCardEffect rejected for ${env.matchId}/${userId} (acking as no-op): ${formatErrorMessage(error)}`,
    );
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      ClientEvent.CARD_PLAY,
      env.body.commandId,
      error,
    );
    return { ok: false, outcome: "DUPLICATE_SUBMISSION" };
  }
}

export async function applyCardPlayCommand(
  context: CardCommandContext,
  env: CommandEnvelope<CardPlayBody>,
  server: Server,
): Promise<CommandOutcome> {
  const applied = appliedSetKey(env.matchId);
  const dedupStatus = await readAppliedEventStatus(
    context,
    applied,
    env.eventId,
    env.matchId,
    "applyCardPlayAuthoritative",
  );
  if (dedupStatus === "RETRY") return "RETRY";
  if (dedupStatus === "APPLIED") {
    return handleDuplicateCardRecovery(context, env, server, "PLAY");
  }

  const loaded = await loadEligiblePlayerStateMachine(
    context,
    env,
    server,
    ClientEvent.CARD_PLAY,
  );
  if (!loaded.ok) return loaded.outcome;

  const { stateMachine } = loaded;
  const userId = env.body.userId;
  if (stateMachine.getPlayedCards(userId).has(env.body.cardId as CardId)) {
    const canonical = findCanonicalCardEvent(
      stateMachine,
      "CARD_RESOLVED",
      userId,
      env.body.cardId,
      env.body.offerSeqNo,
    );
    if (canonical) {
      return handleDuplicateCardRecovery(context, env, server, "PLAY");
    }
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      ClientEvent.CARD_PLAY,
      env.body.commandId,
      new RoomError(ErrorCode.CARD_NOT_IN_HAND),
    );
    return "DUPLICATE_SUBMISSION";
  }

  const validation = validateCardPlayInput(context, env, server, stateMachine);
  if (!validation.ok) {
    if (validation.recoverDuplicate) {
      return handleDuplicateCardRecovery(context, env, server, "PLAY");
    }
    return validation.outcome;
  }

  const { validated, currentRoundNo } = validation;
  const effectResult = resolveCardPlayEffect(
    context,
    env,
    server,
    stateMachine,
    validated,
    currentRoundNo,
  );
  if (!effectResult.ok) return effectResult.outcome;

  const { targetPlayerIds, resolved } = effectResult;
  const serverNow = Date.now();
  let result;
  try {
    result = stateMachine.playCard(
      userId,
      validated.cardId,
      env.body.offerSeqNo,
      resolved,
      targetPlayerIds,
      serverNow,
      { eventId: env.eventId, commandId: env.body.commandId },
    );
  } catch (error) {
    context.logger.warn(
      `applyCardPlayAuthoritative: playCard rejected for ${env.matchId}/${userId} (acking as no-op): ${formatErrorMessage(error)}`,
    );
    /* c8 ignore next 3 */
    if (stateMachine.getPlayedCards(userId).has(validated.cardId)) {
      return handleDuplicateCardRecovery(
        context,
        env,
        server,
        "PLAY",
        validated.cardId,
      );
    }
    emitPlayerCommandError(
      context.logger,
      server,
      userId,
      ClientEvent.CARD_PLAY,
      env.body.commandId,
      error,
    );
    return "DUPLICATE_SUBMISSION";
  }

  if (!(await persistOrEvict(context, env.matchId))) {
    return "RETRY";
  }

  emitCardResolved(
    context.logger,
    server,
    stateMachine.getState().roomId,
    buildCardResolvedPayload({
      seqNo: result.seqNo,
      matchId: env.matchId,
      roundNo: currentRoundNo,
      cardId: validated.cardId,
      offerSeqNo: env.body.offerSeqNo,
      playedByPlayerId: userId,
      targetPlayerIds,
      blockedTargetIds: result.blockedTargetIds,
      serverTimestamp: serverNow,
      expiresAtServer: result.expiresAtServer,
      remainingMs: result.remainingMs,
      effect: resolved,
    }),
  );

  await markEventApplied(context.redis, applied, env.eventId);
  return "APPLIED";
}
