import { Logger } from "@nestjs/common";
import { Server } from "socket.io";
import { ClientEvent, ErrorCode, PlayerStatus, RoomError } from "@arena/shared";
import type { RedisService } from "../redis/redis.service";
import type { MatchService } from "./match.service";
import type { MatchOwnershipService } from "./match-ownership.service";
import type {
  CommandOutcome,
  CommandSideEffects,
} from "./match-command.service";
import type {
  CommandEnvelope,
  ForceFinishMatchBody,
  PlayerReconnectBody,
  SubmitAnswerBody,
} from "./dto/match-command.dto";
import { appliedSetKey } from "./match-command.keys";
import { emitPlayerCommandError } from "./match-card-command.helpers";

export interface AuthoritativeCommandContext {
  redis: RedisService;
  matchService: MatchService;
  ownership: MatchOwnershipService;
  sideEffects: CommandSideEffects | null;
  logger: Logger;
}

export async function applyDisconnectCommand(
  context: AuthoritativeCommandContext,
  env: CommandEnvelope,
  owner: { fence: number; leaseValue: string },
  server: Server,
): Promise<CommandOutcome> {
  if (!context.sideEffects?.handlePlayerDisconnect) return "RETRY";
  const applied = appliedSetKey(env.matchId);
  let alreadyApplied: boolean;
  try {
    alreadyApplied = await context.redis.sismember(applied, env.eventId);
  } catch (error) {
    context.logger.warn(
      `applyDisconnectAuthoritative: dedup read failed for ${env.matchId} (RETRY): ${error instanceof Error ? error.message : String(error)}`,
    );
    return "RETRY";
  }
  if (alreadyApplied) return "APPLIED";

  const outcome = await context.sideEffects.handlePlayerDisconnect(
    env,
    owner,
    server,
  );
  if (outcome === "APPLIED") {
    try {
      await context.redis.sadd(applied, env.eventId);
    } catch {
      // A redelivery is idempotent because the player is already disconnected.
    }
  }
  return outcome;
}

/**
 * Owner-side authoritative apply for `force_finish_match` envelopes.
 * Intentionally skips writing `appliedSetKey` after execution because the
 * owner disposes `match:cmd:<id>` + `match:applied:<id>` on terminal finish;
 * adding a marker afterward would leak an orphaned key with no TTL.
 * Redelivery is idempotent via the DB `finishMatch` claim gate.
 */
export async function applyForceFinishCommand(
  context: AuthoritativeCommandContext,
  env: CommandEnvelope<ForceFinishMatchBody>,
  owner: { fence: number; leaseValue: string },
  server: Server,
): Promise<CommandOutcome> {
  if (!context.sideEffects?.handleForceFinishMatch) return "RETRY";
  return context.sideEffects.handleForceFinishMatch(env, owner, server);
}

export async function applyReconnectCommand(
  context: AuthoritativeCommandContext,
  env: CommandEnvelope<PlayerReconnectBody>,
): Promise<CommandOutcome> {
  const applied = appliedSetKey(env.matchId);
  let alreadyApplied: boolean;
  try {
    alreadyApplied = await context.redis.sismember(applied, env.eventId);
  } catch (error) {
    context.logger.warn(
      `applyReconnectAuthoritative: dedup read failed for ${env.matchId} (RETRY): ${error instanceof Error ? error.message : String(error)}`,
    );
    return "RETRY";
  }
  if (alreadyApplied) return "DUPLICATE_EVENT";

  const stateMachine = await context.matchService.getStateMachine(env.matchId);
  if (!stateMachine) return "RETRY";

  stateMachine.reconnectPlayer(env.body.userId);
  const persisted = await context.matchService.persistStateMachine(env.matchId);
  if (persisted !== "APPLIED") {
    context.matchService.evictStateMachine(env.matchId);
    return "RETRY";
  }

  try {
    await context.redis.sadd(applied, env.eventId);
  } catch (error) {
    context.logger.warn(
      `applyReconnectAuthoritative: sadd applied marker failed for ${env.matchId}/${env.eventId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return "APPLIED";
}

export async function applyAnswerCommand(
  context: AuthoritativeCommandContext,
  env: CommandEnvelope<SubmitAnswerBody>,
  server: Server,
): Promise<CommandOutcome> {
  if (!context.sideEffects) return "RETRY";
  const applied = appliedSetKey(env.matchId);
  let alreadyApplied: boolean;
  try {
    alreadyApplied = await context.redis.sismember(applied, env.eventId);
  } catch (error) {
    context.logger.warn(
      `applyAnswerAuthoritative: dedup read failed for ${env.matchId} (RETRY): ${error instanceof Error ? error.message : String(error)}`,
    );
    return "RETRY";
  }
  if (alreadyApplied) return recoverDuplicateAnswer(context, env, server);

  const stateMachine = await context.matchService.getStateMachine(env.matchId);
  if (!stateMachine) return "RETRY";
  const round = stateMachine.getCurrentRound();
  const existing = round?.answers.get(env.body.userId);
  if (existing?.submissionId === env.body.submissionId) {
    return recoverDuplicateAnswer(context, env, server);
  }

  const players = stateMachine.getState().players;
  if (players) {
    const player = players.get(env.body.userId);
    if (!player) {
      emitPlayerCommandError(
        context.logger,
        server,
        env.body.userId,
        ClientEvent.SUBMIT_ANSWER,
        env.body.commandId,
        new RoomError(ErrorCode.SPECTATOR_CANNOT_ANSWER),
        { submissionId: env.body.submissionId },
      );
      // Terminal rejection: ack the stream entry without retrying (same
      // ackable no-op semantics as the submitAnswer catch branch below).
      return "DUPLICATE_SUBMISSION";
    }
    if (player.status === PlayerStatus.DISCONNECTED) {
      emitPlayerCommandError(
        context.logger,
        server,
        env.body.userId,
        ClientEvent.SUBMIT_ANSWER,
        env.body.commandId,
        new RoomError(ErrorCode.PLAYER_DISCONNECTED),
        { submissionId: env.body.submissionId },
      );
      // Terminal rejection: ack the stream entry without retrying (same
      // ackable no-op semantics as the submitAnswer catch branch below).
      return "DUPLICATE_SUBMISSION";
    }
  }

  const hadSecondChance = stateMachine.hasSecondChance(env.body.userId);
  let result;
  try {
    result = stateMachine.submitAnswer(
      env.body.userId,
      env.body.answer,
      Date.now(),
      env.body.submissionId,
    );
  } catch (error) {
    context.logger.warn(
      `applyAnswerAuthoritative: submitAnswer rejected for ${env.matchId}/${env.body.userId} (acking as no-op): ${error instanceof Error ? error.message : String(error)}`,
    );
    emitPlayerCommandError(
      context.logger,
      server,
      env.body.userId,
      ClientEvent.SUBMIT_ANSWER,
      env.body.commandId,
      error,
      { submissionId: env.body.submissionId },
    );
    return "DUPLICATE_SUBMISSION";
  }

  const secondChanceConsumed =
    hadSecondChance && !stateMachine.hasSecondChance(env.body.userId);
  const roundNo = round?.roundNo ?? stateMachine.getState().currentRoundNo;
  // When SECOND_CHANCE is consumed, persist the full snapshot so the
  // SECOND_CHANCE_CONSUMED event is durably recorded in the event log
  // (incremental answer HSET only stores the answer + boolean flag).
  const persisted = secondChanceConsumed
    ? await context.matchService.persistStateMachine(env.matchId)
    : await context.matchService.persistIncrementalAnswer(
        env.matchId,
        roundNo,
        env.body.userId,
        result,
        false,
      );
  if (persisted !== "APPLIED") {
    context.matchService.evictStateMachine(env.matchId);
    return "RETRY";
  }

  const roomId = stateMachine.getState().roomId;
  context.sideEffects.publishAnswerResult(env, roomId, result, roundNo, server);
  await context.sideEffects.checkEarlyTermination(env.matchId, roomId, server);
  try {
    await context.redis.sadd(applied, env.eventId);
  } catch (error) {
    context.logger.warn(
      `applyAnswerAuthoritative: sadd applied marker failed for ${env.matchId}/${env.eventId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return "APPLIED";
}

export async function recoverDuplicateAnswer(
  context: AuthoritativeCommandContext,
  env: CommandEnvelope<SubmitAnswerBody>,
  server: Server,
): Promise<CommandOutcome> {
  if (!context.sideEffects) return "RETRY";
  if (context.ownership.currentFence(env.matchId) == null) return "RETRY";
  const stateMachine = await context.matchService.getStateMachine(env.matchId);
  if (!stateMachine) return "DUPLICATE_EVENT";
  const round = stateMachine.getCurrentRound();
  const answer = round?.answers.get(env.body.userId);
  if (!answer) return "DUPLICATE_EVENT";
  if (context.ownership.currentFence(env.matchId) == null) return "RETRY";
  const roomId = stateMachine.getState().roomId;
  context.sideEffects.publishAnswerResult(
    env,
    roomId,
    answer,
    round?.roundNo ?? stateMachine.getState().currentRoundNo,
    server,
  );
  if (context.ownership.currentFence(env.matchId) == null) return "RETRY";
  await context.sideEffects.checkEarlyTermination(env.matchId, roomId, server);
  return "DUPLICATE_EVENT";
}
