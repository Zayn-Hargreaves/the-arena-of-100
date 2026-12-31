import { Logger } from "@nestjs/common";
import { Server } from "socket.io";
import { MatchStateMachine, tallyTopicVotes } from "@arena/game-core";
import {
  ClientEvent,
  ErrorCode,
  MatchStatus,
  PlayerStatus,
  RoomError,
  type MatchState,
} from "@arena/shared";
import type { RedisService } from "../redis/redis.service";
import type { MatchService } from "./match.service";
import type { CommandOutcome } from "./match-command.service";
import type {
  CommandEnvelope,
  VoteBanTopicBody,
} from "./dto/match-command.dto";
import { emitPlayerCommandError } from "./match-card-command.helpers";
import { appliedSetKey } from "./match-command.keys";
import { emitTopicVotingSummary } from "./game-loop.events";

export interface VoteCommandContext {
  redis: RedisService;
  matchService: MatchService;
  logger: Logger;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTopicVotingClosed(state: MatchState): boolean {
  return (
    state.status !== MatchStatus.TOPIC_VOTING ||
    (typeof state.phaseEndsAt === "number" && state.phaseEndsAt <= Date.now())
  );
}

function hasTopicVoteEvent(
  stateMachine: MatchStateMachine,
  eventId: string,
  userId?: string,
): boolean {
  let found = false;
  stateMachine.forEachEvent((entry) => {
    if (entry.type !== "TOPIC_VOTE_SUBMITTED") return true;
    const payload = (entry.payload ?? {}) as Record<string, unknown>;
    if (
      payload.eventId === eventId ||
      (userId !== undefined && payload.playerId === userId)
    ) {
      found = true;
      return false;
    }
    return true;
  }, "reverse");
  return found;
}

async function emitTopicVotingSummaryFromSM(
  context: VoteCommandContext,
  matchId: string,
  stateMachine: MatchStateMachine,
  server: Server,
): Promise<void> {
  const updatedState = stateMachine.getState();
  if (isTopicVotingClosed(updatedState)) return;

  const candidateTopics = updatedState.candidateTopics ?? [];
  const votes = updatedState.topicVotes ?? {};
  const voteCounts = tallyTopicVotes(votes, candidateTopics);
  const totalVotes = Object.values(voteCounts).reduce(
    (sum: number, n: number) => sum + n,
    0,
  );

  const roomId = await context.matchService.getRoomIdByMatchId(matchId);
  if (!roomId) return;

  if (isTopicVotingClosed(stateMachine.getState())) return;

  emitTopicVotingSummary(server, roomId, matchId, voteCounts, totalVotes);
}

async function recoverDuplicateVoteBanTopic(
  context: VoteCommandContext,
  env: CommandEnvelope<VoteBanTopicBody>,
  server: Server,
): Promise<void> {
  const stateMachine = await context.matchService.getStateMachine(env.matchId);
  if (!stateMachine) return;
  if (isTopicVotingClosed(stateMachine.getState())) return;

  if (!hasTopicVoteEvent(stateMachine, env.eventId, env.body.userId)) {
    return;
  }

  await emitTopicVotingSummaryFromSM(
    context,
    env.matchId,
    stateMachine,
    server,
  );
}

/**
 * Owner-side authoritative apply for `vote_ban_topic` envelopes.
 * eventId dedup → state machine mutate → fenced persist → emit summary → mark applied.
 */
export async function applyVoteBanTopicCommand(
  context: VoteCommandContext,
  env: CommandEnvelope<VoteBanTopicBody>,
  server: Server,
): Promise<CommandOutcome> {
  const applied = appliedSetKey(env.matchId);
  let alreadyApplied: boolean;
  try {
    alreadyApplied = await context.redis.sismember(applied, env.eventId);
  } catch (error) {
    context.logger.warn(
      `applyVoteBanTopicAuthoritative: dedup read failed for ${env.matchId} (RETRY): ${formatErrorMessage(error)}`,
    );
    return "RETRY";
  }
  if (alreadyApplied) {
    await recoverDuplicateVoteBanTopic(context, env, server);
    return "DUPLICATE_EVENT";
  }

  const stateMachine = await context.matchService.getStateMachine(env.matchId);
  if (!stateMachine) return "RETRY";

  if (isTopicVotingClosed(stateMachine.getState())) {
    context.logger.warn(
      `applyVoteBanTopicAuthoritative: voteBanTopic rejected for ${env.matchId}/${env.body.userId} (TOPIC_VOTING_CLOSED)`,
    );
    emitPlayerCommandError(
      context.logger,
      server,
      env.body.userId,
      ClientEvent.VOTE_BAN_TOPIC,
      env.body.commandId,
      new RoomError(ErrorCode.TOPIC_VOTING_CLOSED),
    );
    return "DUPLICATE_SUBMISSION";
  }

  if (hasTopicVoteEvent(stateMachine, env.eventId)) {
    await recoverDuplicateVoteBanTopic(context, env, server);
    return "DUPLICATE_EVENT";
  }

  const player = stateMachine.getState().players?.get(env.body.userId);
  if (player?.status === PlayerStatus.DISCONNECTED) {
    emitPlayerCommandError(
      context.logger,
      server,
      env.body.userId,
      ClientEvent.VOTE_BAN_TOPIC,
      env.body.commandId,
      new RoomError(ErrorCode.PLAYER_DISCONNECTED),
    );
    return "DUPLICATE_SUBMISSION";
  }

  const serialized = stateMachine.serialize();

  try {
    stateMachine.voteBanTopic(env.body.userId, env.body.topic, {
      eventId: env.eventId,
    });
  } catch (error) {
    context.logger.warn(
      `applyVoteBanTopicAuthoritative: voteBanTopic rejected for ${env.matchId}/${env.body.userId} (acking as no-op): ${formatErrorMessage(error)}`,
    );
    emitPlayerCommandError(
      context.logger,
      server,
      env.body.userId,
      ClientEvent.VOTE_BAN_TOPIC,
      env.body.commandId,
      error,
    );
    return "DUPLICATE_SUBMISSION";
  }

  const persistOutcome = await context.matchService.persistStateMachine(
    env.matchId,
  );
  if (persistOutcome !== "APPLIED") {
    context.matchService.evictStateMachine(env.matchId);
    const canonical = MatchStateMachine.deserialize(serialized);
    Object.assign(stateMachine, canonical);
    context.logger.warn(
      `applyVoteBanTopicAuthoritative: persistStateMachine returned ${persistOutcome} for ${env.matchId} (RETRY)`,
    );
    return "RETRY";
  }

  await emitTopicVotingSummaryFromSM(
    context,
    env.matchId,
    stateMachine,
    server,
  );

  try {
    await context.redis.sadd(applied, env.eventId);
  } catch (error) {
    context.logger.warn(
      `applyVoteBanTopicAuthoritative: sadd applied failed for ${env.matchId}: ${formatErrorMessage(error)}`,
    );
  }

  return "APPLIED";
}
