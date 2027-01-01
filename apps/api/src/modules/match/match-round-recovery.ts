import type { Logger } from "@nestjs/common";
import {
  eliminationsForRound,
  type MatchStateMachine,
  type RoundStartingPlayers,
  UNAVAILABLE,
} from "@arena/game-core";
import type { EliminationReason, RoundState } from "@arena/shared";
import type { QuestionService } from "../question/question.service";

const VALID_ELIMINATION_REASONS = new Set<EliminationReason>([
  "WRONG_ANSWER",
  "TIMEOUT",
  "AFK",
]);

export type RecoveryRound = Pick<
  RoundState,
  | "matchId"
  | "roundNo"
  | "question"
  | "startedAt"
  | "endsAt"
  | "status"
  | "answers"
> & {
  correctAnswer?: string;
  startingPlayers?: RoundStartingPlayers;
};

export interface RoundEndContext {
  survivingIds: string[];
  eliminatedIds: string[];
  correctAnswer: string;
  eliminatedReasons?: Record<string, EliminationReason>;
}

export interface RoundRecoveryContext {
  logger: Logger;
  questionService: QuestionService;
}

async function resolveRecoveryCorrectAnswer(
  context: RoundRecoveryContext,
  matchId: string,
  round: NonNullable<ReturnType<MatchStateMachine["getCurrentRound"]>>,
  fallbackAnswer: string,
): Promise<string> {
  if (fallbackAnswer) {
    return fallbackAnswer;
  }

  try {
    const question = await context.questionService.findOne(round.question.id);
    if (question) {
      return question.correctAnswer;
    }
    context.logger.warn(
      `Failed to rehydrate correctAnswer in recovery: question ${round.question.id} not found in DB for match ${matchId} round ${round.roundNo}`,
    );
  } catch (error) {
    context.logger.warn(
      `Failed to rehydrate correctAnswer in recovery: question lookup for ${round.question.id} threw on match ${matchId} round ${round.roundNo}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return "";
}

function collectRoundEvaluatedEvents(
  stateMachine: MatchStateMachine,
  roundNo: number,
): Array<{ payload?: unknown }> {
  const roundEvaluatedEvents: Array<{ payload?: unknown }> = [];
  stateMachine.forEachEvent((event) => {
    if (
      event.type === "ROUND_EVALUATED" &&
      event.payload &&
      (event.payload as { roundNo?: number }).roundNo === roundNo
    ) {
      roundEvaluatedEvents.push(event);
      if (roundEvaluatedEvents.length > 1) {
        return false;
      }
    }
    return true;
  }, "reverse");
  return roundEvaluatedEvents;
}

export async function recoverRoundEnd(
  context: RoundRecoveryContext,
  matchId: string,
  stateMachine: MatchStateMachine,
  state: ReturnType<MatchStateMachine["getState"]>,
  round: NonNullable<ReturnType<MatchStateMachine["getCurrentRound"]>>,
): Promise<RoundEndContext> {
  context.logger.log(
    `endRound entering recovery path for match ${matchId} round ${state.currentRoundNo}`,
  );

  const recoveryRound = round as typeof round & RecoveryRound;
  const survivingIds = [...state.survivingPlayerIds];
  const correctAnswer = await resolveRecoveryCorrectAnswer(
    context,
    matchId,
    round,
    stateMachine.getCorrectAnswer() || recoveryRound.correctAnswer || "",
  );

  const startingPlayers = getRecoveryStartingPlayers(
    context,
    recoveryRound,
    matchId,
  );
  const roundEvaluatedEvents = collectRoundEvaluatedEvents(
    stateMachine,
    round.roundNo,
  );
  const recoveredEliminatedIds = getRecoveryEliminatedIdsFromEventLog(
    context,
    roundEvaluatedEvents,
    recoveryRound,
    startingPlayers,
    correctAnswer,
    matchId,
  );

  if (recoveredEliminatedIds) {
    return {
      survivingIds,
      eliminatedIds: recoveredEliminatedIds,
      correctAnswer,
      eliminatedReasons: extractRecoveryEliminatedReasons(
        roundEvaluatedEvents[0]?.payload,
        recoveredEliminatedIds,
      ),
    };
  }

  if (startingPlayers === UNAVAILABLE) {
    context.logger.warn(
      `Recovery for match ${matchId} round ${round.roundNo} skipped eliminatedIds: startingPlayers is UNAVAILABLE`,
    );
    return { survivingIds, eliminatedIds: [], correctAnswer };
  }

  if (!correctAnswer) {
    const survivingSet = new Set(survivingIds);
    return {
      survivingIds,
      eliminatedIds: startingPlayers.filter(
        (playerId) => !survivingSet.has(playerId),
      ),
      correctAnswer,
    };
  }

  return {
    survivingIds,
    eliminatedIds: eliminationsForRound({
      ...recoveryRound,
      correctAnswer,
      startingPlayers,
    }),
    correctAnswer,
  };
}

function getRecoveryStartingPlayers(
  context: RoundRecoveryContext,
  round: RecoveryRound,
  matchId: string,
): string[] | typeof UNAVAILABLE {
  if (round.startingPlayers === UNAVAILABLE) {
    context.logger.warn(
      `Recovery round snapshot unavailable for match ${matchId} round ${round.roundNo}: startingPlayers is UNAVAILABLE`,
    );
    return UNAVAILABLE;
  }

  if (Array.isArray(round.startingPlayers)) {
    return round.startingPlayers;
  }

  context.logger.warn(
    `Recovery round snapshot unavailable for match ${matchId} round ${round.roundNo}: startingPlayers missing`,
  );
  return UNAVAILABLE;
}

export function getRecoveryEliminatedIdsFromEventLog(
  context: RoundRecoveryContext,
  roundEvaluatedEvents: ReadonlyArray<{ payload?: unknown }>,
  recoveryRound: RecoveryRound,
  startingPlayers: string[] | typeof UNAVAILABLE,
  correctAnswer: string,
  matchId: string,
): string[] | null {
  if (roundEvaluatedEvents.length === 0) return null;

  if (roundEvaluatedEvents.length > 1) {
    context.logger.warn(
      `Recovery for match ${matchId} round ${recoveryRound.roundNo} ignored ${roundEvaluatedEvents.length} ROUND_EVALUATED events`,
    );
    return null;
  }

  const payload = roundEvaluatedEvents[0]?.payload as {
    eliminatedIds?: unknown;
  };
  if (!Array.isArray(payload?.eliminatedIds)) return null;

  if (
    !payload.eliminatedIds.every((playerId) => typeof playerId === "string")
  ) {
    context.logger.warn(
      `Recovery for match ${matchId} round ${recoveryRound.roundNo} ignored ROUND_EVALUATED event with non-string eliminatedIds`,
    );
    return null;
  }

  const eliminatedIds = payload.eliminatedIds;
  if (new Set(eliminatedIds).size !== eliminatedIds.length) {
    context.logger.warn(
      `Recovery for match ${matchId} round ${recoveryRound.roundNo} ignored ROUND_EVALUATED event with duplicate eliminatedIds`,
    );
    return null;
  }

  if (startingPlayers === UNAVAILABLE || !correctAnswer) return null;

  const startingPlayerSet = new Set(startingPlayers);
  if (!eliminatedIds.every((playerId) => startingPlayerSet.has(playerId))) {
    context.logger.warn(
      `Recovery for match ${matchId} round ${recoveryRound.roundNo} ignored ROUND_EVALUATED event with out-of-round eliminatedIds`,
    );
    return null;
  }

  const expectedEliminatedIds = eliminationsForRound({
    ...recoveryRound,
    correctAnswer,
    startingPlayers,
  });
  const expectedSet = new Set(expectedEliminatedIds);
  const matchesExpected =
    expectedEliminatedIds.length === eliminatedIds.length &&
    eliminatedIds.every((playerId) => expectedSet.has(playerId));
  if (!matchesExpected) {
    context.logger.warn(
      `Recovery for match ${matchId} round ${recoveryRound.roundNo} ignored ROUND_EVALUATED event whose eliminatedIds did not match recomputed round results`,
    );
    return null;
  }

  return [...eliminatedIds];
}

function extractRecoveryEliminatedReasons(
  payload: unknown,
  eliminatedIds: string[],
): Record<string, EliminationReason> | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const raw = (payload as { eliminatedReasons?: unknown }).eliminatedReasons;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }

  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== eliminatedIds.length) {
    return undefined;
  }

  const reasons: Record<string, EliminationReason> = {};
  for (const playerId of eliminatedIds) {
    if (!Object.prototype.hasOwnProperty.call(record, playerId)) {
      return undefined;
    }
    const reason = record[playerId];
    if (
      typeof reason !== "string" ||
      !VALID_ELIMINATION_REASONS.has(reason as EliminationReason)
    ) {
      return undefined;
    }
    reasons[playerId] = reason as EliminationReason;
  }
  return reasons;
}
