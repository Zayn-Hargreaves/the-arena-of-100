import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MatchStatus } from "@arena/shared";
import { useGameRoundState } from "./use-game-round-state";
import type { LastAnswerResult, Match } from "@/stores/socket-store.types";

function makeMatch(overrides: Partial<Match> = {}): Match {
  return {
    id: "m1",
    status: MatchStatus.ROUND_RESULT,
    currentRoundNo: 1,
    players: [],
    currentQuestion: {
      id: "q1",
      content: "Q?",
      options: ["Alpha", "Beta", "Gamma", "Delta"],
    },
    roundEndTime: null,
    ...overrides,
  };
}

function makeAnswerResult(
  overrides: Partial<LastAnswerResult> = {},
): LastAnswerResult {
  return {
    matchId: "m1",
    roundNo: 1,
    correctAnswer: "B",
    submittedAnswer: "A",
    isCorrect: false,
    ...overrides,
  };
}

describe("useGameRoundState — ROUND_RESULT phase detection", () => {
  it("completes round, reveals correct answer, and locks submission when roundEndTime is null", () => {
    const submitAnswer = vi.fn().mockReturnValue("sub-1");
    const { result } = renderHook(() =>
      useGameRoundState({
        matchId: "m1",
        match: makeMatch({ roundEndTime: null }),
        pendingAnswer: null,
        lastAnswerResult: makeAnswerResult(),
        submitAnswer,
      }),
    );

    expect(result.current.roundCompleted).toBe(true);
    expect(result.current.getTileVariant("B")).toBe("correct");
    expect(result.current.getTileVariant("A")).toBe("incorrect");

    act(() => {
      result.current.handleSelectAnswer("C");
    });
    expect(submitAnswer).not.toHaveBeenCalled();
  });

  it("still completes round, reveals correct answer, and locks submission if ROUND_RESULT carries a legacy non-null roundEndTime", () => {
    const submitAnswer = vi.fn().mockReturnValue("sub-1");
    const { result } = renderHook(() =>
      useGameRoundState({
        matchId: "m1",
        match: makeMatch({ roundEndTime: Date.now() + 10_000 }),
        pendingAnswer: null,
        lastAnswerResult: makeAnswerResult(),
        submitAnswer,
      }),
    );

    expect(result.current.roundCompleted).toBe(true);
    expect(result.current.getTileVariant("B")).toBe("correct");
    expect(result.current.getTileVariant("A")).toBe("incorrect");

    act(() => {
      result.current.handleSelectAnswer("C");
    });
    expect(submitAnswer).not.toHaveBeenCalled();
  });
});
