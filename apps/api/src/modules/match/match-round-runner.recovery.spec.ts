import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { Server } from "socket.io";
import { UNAVAILABLE } from "@arena/game-core";
import {
  GAME_CONFIG,
  MatchStatus,
  PlayerStatus,
  RoomStatus,
  ServerEvent,
} from "@arena/shared";
import { MatchRoundRunner } from "./match-round-runner";
import { MatchService } from "./match.service";
import { QuestionService } from "../question/question.service";
import { RoomService } from "../room/room.service";

type RecoveryEvent = {
  type: string;
  payload?: unknown;
  timestamp: number;
};

function buildRecoveryContext(events: RecoveryEvent[]) {
  const state = {
    id: "match-1",
    roomId: "room-1",
    status: MatchStatus.ROUND_EVALUATING,
    currentRoundNo: 1,
    totalRounds: GAME_CONFIG.MAX_ROUNDS,
    players: new Map([
      [
        "p1",
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 100,
          correctAnswers: 1,
          isOnline: true,
        },
      ],
      [
        "p2",
        {
          id: "p2",
          name: "Player 2",
          status: PlayerStatus.ELIMINATED,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ],
    ]),
    survivingPlayerIds: ["p1"],
    eliminatedPlayerIds: ["p2"],
    winnerId: null,
    startedAt: 100,
    endedAt: null,
  };

  const round = {
    matchId: "match-1",
    roundNo: 1,
    question: {
      id: "q1",
      content: "Question",
      options: ["A", "B"],
      difficulty: "MEDIUM",
    },
    startedAt: 100,
    endsAt: 1000,
    answers: new Map([
      [
        "p1",
        {
          answer: "A",
          isCorrect: true,
          responseTimeMs: 100,
          submittedAt: 200,
          submissionId: "sub-1",
        },
      ],
      [
        "p2",
        {
          answer: "B",
          isCorrect: false,
          responseTimeMs: 150,
          submittedAt: 250,
          submissionId: "sub-2",
        },
      ],
    ]),
    status: "COMPLETED" as const,
    correctAnswer: "A",
    startingPlayers: ["p1", "p2"],
  };

  const stateMachine = {
    getState: vi.fn(() => state),
    getCurrentRound: vi.fn(() => round),
    getCorrectAnswer: vi.fn(() => round.correctAnswer),
    getEventLog: vi.fn(() => events),
    forEachEvent: vi.fn(
      (
        callback: (event: RecoveryEvent) => void | boolean,
        direction: "forward" | "reverse" = "forward",
      ) => {
        const list = direction === "reverse" ? [...events].reverse() : events;
        for (const e of list) {
          if (callback(e) === false) break;
        }
      },
    ),
    transition: vi.fn(),
  };

  return { state, round, stateMachine };
}

function buildRunner(
  stateMachine: ReturnType<typeof buildRecoveryContext>["stateMachine"],
  questionService: QuestionService,
  roomService: RoomService,
) {
  const matchService = {
    getStateMachine: vi.fn().mockResolvedValue(stateMachine),
    persistStateMachine: vi.fn().mockResolvedValue("APPLIED"),
    saveRoundAndAnswers: vi.fn().mockResolvedValue({ id: "round-1" }),
  } as unknown as MatchService;

  return {
    runner: new MatchRoundRunner(
      matchService,
      questionService,
      roomService,
      // B2c: owner by default so the fenced boundaries proceed.
      {
        assertOwnership: vi.fn().mockResolvedValue(true),
      } as unknown as import("./match-ownership.service").MatchOwnershipService,
    ),
    matchService,
  };
}

describe("MatchRoundRunner recovery event validation", () => {
  let emitSpy: ReturnType<typeof vi.fn>;
  let mockServer: Server;
  let questionService: QuestionService;
  let roomService: RoomService;

  beforeEach(() => {
    vi.useFakeTimers();
    emitSpy = vi.fn();
    mockServer = {
      to: vi.fn().mockReturnValue({ emit: emitSpy }),
    } as unknown as Server;

    questionService = {
      findOne: vi.fn(),
    } as unknown as QuestionService;

    roomService = {
      getRoom: vi.fn().mockResolvedValue({
        id: "room-1",
        type: "PUBLIC",
        status: RoomStatus.IN_GAME,
        currentMatchId: "match-1",
      }),
    } as unknown as RoomService;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    {
      description:
        "accepts exactly one valid ROUND_EVALUATED event for the round",
      events: [
        {
          type: "ROUND_EVALUATED",
          payload: { roundNo: 1, eliminatedIds: ["p2"] },
          timestamp: 1,
        },
      ],
    },
    {
      description:
        "falls back to recomputing eliminations when multiple ROUND_EVALUATED events exist for the round",
      events: [
        {
          type: "ROUND_EVALUATED",
          payload: { roundNo: 1, eliminatedIds: ["p1"] },
          timestamp: 1,
        },
        {
          type: "ROUND_EVALUATED",
          payload: { roundNo: 1, eliminatedIds: ["p2"] },
          timestamp: 2,
        },
      ],
    },
    {
      description:
        "falls back to recomputing eliminations when ROUND_EVALUATED event disagrees with round answers",
      events: [
        {
          type: "ROUND_EVALUATED",
          payload: { roundNo: 1, eliminatedIds: ["p1"] },
          timestamp: 1,
        },
      ],
    },
    {
      description:
        "falls back to recomputing eliminations when ROUND_EVALUATED contains duplicate IDs",
      events: [
        {
          type: "ROUND_EVALUATED",
          payload: { roundNo: 1, eliminatedIds: ["p2", "p2"] },
          timestamp: 1,
        },
      ],
    },
    {
      description:
        "falls back to recomputing eliminations when ROUND_EVALUATED contains a non-string ID",
      events: [
        {
          type: "ROUND_EVALUATED",
          payload: { roundNo: 1, eliminatedIds: [123, "p2"] },
          timestamp: 1,
        },
      ],
    },
    {
      description:
        "falls back to recomputing eliminations when ROUND_EVALUATED contains IDs outside the match roster",
      events: [
        {
          type: "ROUND_EVALUATED",
          payload: { roundNo: 1, eliminatedIds: ["p3"] },
          timestamp: 1,
        },
      ],
    },
  ])("$description", async ({ events }) => {
    const { stateMachine } = buildRecoveryContext(events);
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({ eliminatedPlayerIds: ["p2"] }),
    );
  });

  it("rehydrates correctAnswer from DB when missing on the recovery round snapshot", async () => {
    const { round, stateMachine } = buildRecoveryContext([]);
    (round as any).correctAnswer = "";
    vi.mocked(questionService.findOne).mockResolvedValueOnce({
      id: "q1",
      correctAnswer: "A",
    } as any);
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(questionService.findOne).toHaveBeenCalledWith("q1");
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        correctAnswer: "A",
        eliminatedPlayerIds: ["p2"],
      }),
    );
  });

  it("prefers stateMachine.getCorrectAnswer() when getCurrentRound() omits correctAnswer", async () => {
    const { round, stateMachine } = buildRecoveryContext([]);
    const clientSafeRound = { ...round };
    delete (clientSafeRound as any).correctAnswer;
    stateMachine.getCurrentRound.mockReturnValue(clientSafeRound as any);
    stateMachine.getCorrectAnswer.mockReturnValue("A");
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(questionService.findOne).not.toHaveBeenCalled();
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        correctAnswer: "A",
        eliminatedPlayerIds: ["p2"],
      }),
    );
  });

  it("falls back to empty correctAnswer and surviving-diff eliminations when DB question is missing", async () => {
    const { round, stateMachine } = buildRecoveryContext([]);
    (round as any).correctAnswer = "";
    vi.mocked(questionService.findOne).mockResolvedValueOnce(null as any);
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        correctAnswer: "",
        eliminatedPlayerIds: ["p2"],
      }),
    );
  });

  it("warns and falls back when questionService.findOne throws during recovery", async () => {
    const { round, stateMachine } = buildRecoveryContext([]);
    (round as any).correctAnswer = "";
    vi.mocked(questionService.findOne).mockRejectedValueOnce(
      new Error("db unavailable"),
    );
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        correctAnswer: "",
        eliminatedPlayerIds: ["p2"],
      }),
    );
  });

  it("warns with String(error) when questionService.findOne rejects with a non-Error value", async () => {
    const { round, stateMachine } = buildRecoveryContext([]);
    (round as any).correctAnswer = "";
    vi.mocked(questionService.findOne).mockRejectedValueOnce(
      "non-error-db-fail" as any,
    );
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({ correctAnswer: "" }),
    );
  });

  it("returns empty eliminatedIds when startingPlayers is UNAVAILABLE or missing", async () => {
    const unavailableCtx = buildRecoveryContext([]);
    (unavailableCtx.round as any).startingPlayers = UNAVAILABLE;
    const unavailableRunner = buildRunner(
      unavailableCtx.stateMachine,
      questionService,
      roomService,
    ).runner;

    await (unavailableRunner as any).endRound("match-1", "room-1", mockServer);
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({ eliminatedPlayerIds: [] }),
    );

    emitSpy.mockClear();
    const missingCtx = buildRecoveryContext([]);
    delete (missingCtx.round as any).startingPlayers;
    const missingRunner = buildRunner(
      missingCtx.stateMachine,
      questionService,
      roomService,
    ).runner;

    await (missingRunner as any).endRound("match-1", "room-1", mockServer);
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({ eliminatedPlayerIds: [] }),
    );
  });

  it("uses eliminatedReasons from validated ROUND_EVALUATED during recovery even if player online state later changed", async () => {
    const { state, round, stateMachine } = buildRecoveryContext([
      {
        type: "ROUND_EVALUATED",
        payload: {
          roundNo: 1,
          eliminatedIds: ["p2"],
          eliminatedReasons: { p2: "AFK" },
        },
        timestamp: 1,
      },
    ]);
    round.answers.delete("p2");
    // Simulate p2 disconnecting after ROUND_EVALUATED was logged on the prior node.
    state.players.get("p2")!.isOnline = false;
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        eliminatedPlayerIds: ["p2"],
        eliminatedReasons: { p2: "AFK" },
      }),
    );
  });

  it("falls back to buildEliminatedReasons when ROUND_EVALUATED lacks eliminatedReasons", async () => {
    const { state, round, stateMachine } = buildRecoveryContext([
      {
        type: "ROUND_EVALUATED",
        payload: {
          roundNo: 1,
          eliminatedIds: ["p2"],
        },
        timestamp: 1,
      },
    ]);
    round.answers.delete("p2");
    state.players.get("p2")!.isOnline = false;
    const { runner } = buildRunner(stateMachine, questionService, roomService);

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        eliminatedPlayerIds: ["p2"],
        eliminatedReasons: { p2: "TIMEOUT" },
      }),
    );
  });
});
