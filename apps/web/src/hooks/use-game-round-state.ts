import { useState } from "react";
import { GAME_CONFIG, MatchStatus } from "@arena/shared";
import type {
  LastAnswerResult,
  Match,
  PendingAnswer,
} from "@/stores/socket-store.types";
import {
  determineTileVariant,
  resolveRevealedCorrectAnswer,
} from "@/lib/game-round-helpers";

const EMPTY_OPTIONS: NonNullable<Match["currentQuestion"]>["options"] = [];

interface UseGameRoundStateOptions {
  matchId: string;
  match: Match | null;
  pendingAnswer: PendingAnswer | null;
  lastAnswerResult: LastAnswerResult | null;
  isSpectator?: boolean;
  hasSecondChance?: boolean;
  submitAnswer: (
    matchId: string,
    roundNo: number,
    answer: string,
  ) => string | null;
}

export function useGameRoundState({
  matchId,
  match,
  pendingAnswer,
  lastAnswerResult,
  isSpectator,
  hasSecondChance = false,
  submitAnswer,
}: UseGameRoundStateOptions) {
  const roundDuration = GAME_CONFIG.ROUND_DURATION_MS / 1000;
  const currentQuestion = match?.currentQuestion;
  const hasCurrentQuestion = Boolean(currentQuestion);
  const questionText = currentQuestion?.content ?? "";
  const options = currentQuestion?.options ?? EMPTY_OPTIONS;

  const activeRoundNo = match?.currentRoundNo;
  const activePendingAnswer =
    pendingAnswer?.matchId === matchId &&
    pendingAnswer.roundNo === activeRoundNo
      ? pendingAnswer
      : null;
  const activeAnswerResult =
    lastAnswerResult?.matchId === matchId &&
    lastAnswerResult.roundNo === activeRoundNo
      ? lastAnswerResult
      : null;

  const [selection, setSelection] = useState<{
    matchId: string;
    roundNo: number | undefined;
    answer: string;
  } | null>(null);

  const selectedAnswer =
    selection?.matchId === matchId && selection.roundNo === activeRoundNo
      ? selection.answer
      : null;
  const effectiveSelectedAnswer =
    selectedAnswer ??
    activePendingAnswer?.answer ??
    activeAnswerResult?.submittedAnswer ??
    null;

  const isRoundResultPhase = match?.status === MatchStatus.ROUND_RESULT;
  const roundCompleted =
    isRoundResultPhase || match?.status === MatchStatus.FINISHED;

  const revealedCorrectAnswer = isRoundResultPhase
    ? resolveRevealedCorrectAnswer(
        activeAnswerResult,
        options,
        effectiveSelectedAnswer,
      )
    : null;

  const handleSelectAnswer = (option: string) => {
    if (
      roundCompleted ||
      (!hasSecondChance && (activePendingAnswer || activeAnswerResult)) ||
      !match?.id ||
      match.currentRoundNo <= 0 ||
      isSpectator
    ) {
      return;
    }
    const prevSelection = selection;
    setSelection({ matchId, roundNo: activeRoundNo, answer: option });
    const subResult = submitAnswer(match.id, match.currentRoundNo, option);
    if (subResult === null) {
      setSelection(prevSelection);
    }
  };

  const getTileVariant = (answerCode: string) =>
    determineTileVariant({
      answerCode,
      roundCompleted,
      hasSecondChance,
      revealedCorrectAnswer,
      effectiveSelectedAnswer,
      activePendingAnswer,
      activeAnswerResult,
    });

  return {
    activeAnswerResult,
    activePendingAnswer,
    getTileVariant,
    handleSelectAnswer,
    hasCurrentQuestion,
    options,
    questionText,
    roundCompleted,
    roundDuration,
  };
}
