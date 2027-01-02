import { Logger } from "@nestjs/common";
import { MatchRoundRunner } from "./match-round-runner";
import {
  getRecoveryEliminatedIdsFromEventLog,
  type RecoveryRound,
} from "./match-round-recovery";
import { MatchService } from "./match.service";
import { QuestionService } from "../question/question.service";
import { RoomService } from "../room/room.service";
import { MatchStateMachine, UNAVAILABLE } from "@arena/game-core";
import {
  MatchStatus,
  PlayerStatus,
  RoomStatus,
  ServerEvent,
  GAME_CONFIG,
  MATCHMAKING_CONFIG,
  RoomError,
  type CardId,
} from "@arena/shared";
import { Server } from "socket.io";
import { vi, beforeEach, afterEach, it, expect, describe } from "vitest";

describe("MatchRoundRunner", () => {
  let runner: MatchRoundRunner;
  let matchService: MatchService;
  let questionService: QuestionService;
  let roomService: RoomService;
  let mockServer: Server;
  let stateMachine: MatchStateMachine;
  const recoveryLogger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;

  afterEach(() => {
    // Guard against tests that call vi.useFakeTimers() but bail out
    // via an assertion throw or a rejected promise before the inline
    // vi.useRealTimers() at the bottom of the test runs. Without this
    // hook, every later suite in the file would inherit a fake
    // Date/setTimeout and either hang on flush or skew ordering.
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  beforeEach(() => {
    // Create real state machine with test players
    const players = [
      {
        id: "p1",
        name: "Player 1",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 0,
        correctAnswers: 0,
        isOnline: true,
      },
      {
        id: "p2",
        name: "Player 2",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 0,
        correctAnswers: 0,
        isOnline: true,
      },
    ];
    stateMachine = new MatchStateMachine("match-1", "room-1", players);

    matchService = {
      getStateMachine: vi.fn().mockResolvedValue(stateMachine),
      persistStateMachine: vi.fn().mockResolvedValue("APPLIED"),
      evictStateMachine: vi.fn(),
      finishMatch: vi.fn().mockResolvedValue({}),
      // H2-style endRound fix: round + answers are persisted
      // atomically in a single $transaction call.
      saveRoundAndAnswers: vi.fn().mockResolvedValue({ id: "round-1" }),
      getBotPlayerIds: vi.fn().mockResolvedValue(new Set()),
    } as unknown as MatchService;

    questionService = {
      getRandom: vi.fn().mockResolvedValue({
        id: "q1",
        content: "Test question",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      }),
      findOne: vi.fn().mockResolvedValue({
        id: "q1",
        content: "Test question",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      }),
    } as unknown as QuestionService;

    roomService = {
      getRoom: vi.fn().mockResolvedValue({
        id: "room-1",
        type: "PUBLIC",
        category: "SCIENCE",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      }),
      updateRoomStatus: vi.fn().mockResolvedValue({}),
    } as unknown as RoomService;

    mockServer = {
      to: vi.fn().mockReturnValue({ emit: vi.fn() }),
    } as unknown as Server;

    // MatchRoundRunner is constructed directly with its three
    // collaborators — no GameLoopService, PrismaService, or
    // LobbyCountdownService involved. Those only existed in this
    // harness historically because these tests reached the runner
    // through `(gameLoopService as any).roundRunner`.
    runner = new MatchRoundRunner(
      matchService,
      questionService,
      roomService,
      // B2c: owner by default so the three fenced boundaries proceed.
      {
        assertOwnership: vi.fn().mockResolvedValue(true),
        release: vi.fn().mockResolvedValue(undefined),
        handoffForRecovery: vi.fn().mockResolvedValue(undefined),
      } as unknown as import("./match-ownership.service").MatchOwnershipService,
    );
  });

  it("should transition to COUNTDOWN and broadcast MATCH_STARTED", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    // Mock executeCountdown to avoid timeout issues
    const executeCountdownSpy = vi
      .spyOn(runner as any, "executeCountdown")
      .mockImplementation(() => {});

    await (runner as any).startMatchLoop(
      "match-1",
      "room-1",
      mockServer as unknown as Server,
    );

    expect(vi.mocked(roomService.updateRoomStatus)).toHaveBeenCalledWith(
      "room-1",
      RoomStatus.IN_GAME,
      "match-1",
    );
    expect(stateMachine.getState().status).toBe(MatchStatus.COUNTDOWN);
    expect(matchService.persistStateMachine).toHaveBeenCalledWith("match-1");
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.MATCH_STARTED,
      expect.objectContaining({
        matchId: "match-1",
        status: "COUNTDOWN",
        countdownMs: GAME_CONFIG.COUNTDOWN_DURATION_MS,
      }),
    );

    // Check that executeCountdown was called
    expect(executeCountdownSpy).toHaveBeenCalledWith(
      "match-1",
      "room-1",
      mockServer,
    );

    vi.useRealTimers();
  });

  it("should transition to TOPIC_VOTING when room category is ALL", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(roomService.getRoom).mockResolvedValue({
        id: "room-1",
        type: "PUBLIC",
        category: "ALL",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);

      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await (runner as any).startMatchLoop(
        "match-1",
        "room-1",
        mockServer as unknown as Server,
      );

      expect(stateMachine.getState().status).toBe(MatchStatus.TOPIC_VOTING);
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.TOPIC_VOTING_STARTED,
        expect.objectContaining({
          matchId: "match-1",
          durationMs: GAME_CONFIG.TOPIC_VOTING_DURATION_MS,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts topic-voting live timer with resumePhaseRemaining accounting for persist delay", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(roomService.getRoom).mockResolvedValue({
        id: "room-1",
        type: "PUBLIC",
        category: "ALL",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);

      vi.mocked(matchService.persistStateMachine).mockImplementation(
        async () => {
          vi.advanceTimersByTime(2000);
          return "APPLIED";
        },
      );

      const armSpy = vi.spyOn(runner as any, "armPhaseTimer");

      await (runner as any).startMatchLoop(
        "match-1",
        "room-1",
        mockServer as unknown as Server,
      );

      expect(armSpy).toHaveBeenCalledWith(
        "match-1",
        expect.any(Function),
        GAME_CONFIG.TOPIC_VOTING_DURATION_MS - 2000,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts state machine and restores pre-mutation state if persistStateMachine fails in topicVoting callback", async () => {
    stateMachine.initTopicVoting(["SCIENCE", "HISTORY", "TECH"]);
    const expectedSnapshot = stateMachine.serialize();
    vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce("RETRY");
    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    const callback = (runner as any).topicVotingTimerCallback(
      "match-1",
      "room-1",
      mockServer as unknown as Server,
    );

    await callback();

    expect(matchService.evictStateMachine).toHaveBeenCalledWith("match-1");
    expect(stateMachine.getState().status).toBe(MatchStatus.TOPIC_VOTING);
    expect(stateMachine.serialize()).toBe(expectedSnapshot);
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("should execute countdown and call executeRound after 5 seconds", async () => {
    vi.useFakeTimers();
    stateMachine.transition(MatchStatus.COUNTDOWN);

    // Mock executeRound to avoid side effects
    const executeRoundSpy = vi
      .spyOn(runner as any, "executeRound")
      .mockResolvedValue(undefined);

    // Call executeCountdown directly (now synchronous void)
    (runner as any).executeCountdown("match-1", "room-1", mockServer);

    // Fast-forward timers
    await vi.advanceTimersByTimeAsync(GAME_CONFIG.COUNTDOWN_DURATION_MS);

    expect(executeRoundSpy).toHaveBeenCalledWith(
      "match-1",
      "room-1",
      mockServer,
      expect.any(Number),
    );

    vi.useRealTimers();
  });

  it("should fetch question, start round, and broadcast ROUND_STARTED", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    // Set state machine to COUNTDOWN state first
    stateMachine.transition(MatchStatus.COUNTDOWN);

    // Initialize usedQuestionIds for this match
    (runner as any).timers.initUsedQuestions("match-1");

    // Call executeRound directly
    await (runner as any).executeRound("match-1", "room-1", mockServer);

    // Check that state changed to ROUND_ACTIVE
    expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_ACTIVE);

    // Check that question was fetched
    expect(questionService.getRandom).toHaveBeenCalled();

    // Check that round was started
    const currentRound = stateMachine.getCurrentRound();
    expect(currentRound).not.toBeNull();
    expect(currentRound?.question.id).toBe("q1");

    // Check that state was persisted
    expect(matchService.persistStateMachine).toHaveBeenCalledWith("match-1");

    // Check that ROUND_STARTED was emitted
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_STARTED,
      expect.objectContaining({
        matchId: "match-1",
        roundNo: 1,
        question: expect.objectContaining({
          id: "q1",
          content: "Test question",
          options: ["A", "B", "C", "D"],
        }),
      }),
    );

    // Check that question tracking was initialized
    const usedQuestions = (runner as any).timers.getUsedQuestions("match-1");
    expect(usedQuestions).toContain("q1");

    vi.useRealTimers();
  });

  it("should pass activeTopics as allowedCategories to getRandom when activeTopics exist", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    stateMachine.initTopicVoting(["SCIENCE", "HISTORY", "LOGIC"]);
    stateMachine.voteBanTopic("p1", "HISTORY");
    stateMachine.resolveTopicVoting(1);
    stateMachine.transition(MatchStatus.COUNTDOWN);

    (runner as any).timers.initUsedQuestions("match-1");

    await (runner as any).executeRound("match-1", "room-1", mockServer);

    const getRandomCalls = vi.mocked(questionService.getRandom).mock.calls;
    const lastCall = getRandomCalls.at(-1);
    expect(lastCall).toBeDefined();
    const allowedCategories = lastCall?.[3];
    expect(Array.isArray(allowedCategories)).toBe(true);
    expect(new Set(allowedCategories)).toEqual(new Set(["SCIENCE", "LOGIC"]));
    expect(allowedCategories).toHaveLength(2);
    expect(allowedCategories).not.toContain("HISTORY");

    vi.useRealTimers();
  });

  it("should evaluate round, save results, and broadcast events", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    // Set up a round in progress
    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Test question",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });

    // Submit answers
    stateMachine.submitAnswer("p1", "A", Date.now());
    stateMachine.submitAnswer("p2", "B", Date.now());

    // Call endRound directly
    await (runner as any).endRound("match-1", "room-1", mockServer);

    // Check state transitions
    expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_RESULT);

    // Check that round was evaluated. The round row + answer batch
    // are now committed via a single $transaction-backed call;
    // the answer map at the call site no longer carries roundId
    // (it's stamped inside the transaction).
    expect(matchService.saveRoundAndAnswers).toHaveBeenCalledWith(
      "match-1",
      1,
      "q1",
      expect.arrayContaining([
        expect.objectContaining({
          userId: "p1",
          answer: "A",
          isCorrect: true,
        }),
        expect.objectContaining({
          userId: "p2",
          answer: "B",
          isCorrect: false,
        }),
      ]),
    );

    // Check that state was persisted
    expect(matchService.persistStateMachine).toHaveBeenCalledWith("match-1");

    // Check that events were emitted (batched in ROUND_ENDED; no per-player PLAYER_ELIMINATED)
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        matchId: "match-1",
        roundNo: 1,
        correctAnswer: "A",
        survivingCount: 1,
        eliminatedPlayerIds: ["p2"],
        eliminatedReasons: { p2: "WRONG_ANSWER" },
      }),
    );

    expect(
      emitSpy.mock.calls.some(
        (call) => call[0] === ServerEvent.PLAYER_ELIMINATED,
      ),
    ).toBe(false);

    vi.useRealTimers();
  });

  it("emits AFK when eliminated player had no answer but was still online", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Test question",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });

    // Only p1 answers correctly; p2 stays online with no answer (AFK).
    stateMachine.submitAnswer("p1", "A", Date.now());

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        matchId: "match-1",
        eliminatedPlayerIds: ["p2"],
        eliminatedReasons: { p2: "AFK" },
      }),
    );
    expect(
      emitSpy.mock.calls.some(
        (call) => call[0] === ServerEvent.PLAYER_ELIMINATED,
      ),
    ).toBe(false);

    vi.useRealTimers();
  });

  it("emits TIMEOUT when eliminated player had no answer and was offline", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Test question",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });

    stateMachine.submitAnswer("p1", "A", Date.now());
    stateMachine.disconnectPlayer("p2");

    await (runner as any).endRound("match-1", "room-1", mockServer);

    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.ROUND_ENDED,
      expect.objectContaining({
        matchId: "match-1",
        eliminatedPlayerIds: ["p2"],
        eliminatedReasons: { p2: "TIMEOUT" },
      }),
    );
    expect(
      emitSpy.mock.calls.some(
        (call) => call[0] === ServerEvent.PLAYER_ELIMINATED,
      ),
    ).toBe(false);

    vi.useRealTimers();
  });

  it("should continue to next round when match should not end", async () => {
    vi.useFakeTimers();

    // Mock executeRound to avoid side effects
    const executeRoundSpy = vi
      .spyOn(runner as any, "executeRound")
      .mockResolvedValue(undefined);

    // Set up state where match should continue (more than 1 surviving player)
    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Test question",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });
    stateMachine.submitAnswer("p1", "A", Date.now()); // p1 is correct
    stateMachine.submitAnswer("p2", "A", Date.now()); // p2 is also correct
    stateMachine.evaluateRound(); // Both survive
    stateMachine.transition(MatchStatus.ROUND_EVALUATING);
    stateMachine.transition(MatchStatus.ROUND_RESULT);

    // Call checkMatchEnd directly
    await (runner as any).checkMatchEnd("match-1", "room-1", mockServer);

    // Should call executeRound for next round
    expect(executeRoundSpy).toHaveBeenCalledWith(
      "match-1",
      "room-1",
      mockServer,
    );

    vi.useRealTimers();
  });

  it("should finish match when only one player remains", async () => {
    vi.useFakeTimers();

    // Mock finishMatchLoop to avoid side effects
    const finishMatchLoopSpy = vi
      .spyOn(runner as any, "finishMatchLoop")
      .mockResolvedValue(undefined);

    // Set up state where match should end (only 1 surviving player)
    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Test question",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });
    stateMachine.submitAnswer("p1", "A", Date.now()); // p1 is correct
    stateMachine.submitAnswer("p2", "B", Date.now()); // p2 is wrong
    stateMachine.evaluateRound(); // Only p1 survives
    stateMachine.transition(MatchStatus.ROUND_EVALUATING);
    stateMachine.transition(MatchStatus.ROUND_RESULT);

    // Call checkMatchEnd directly
    await (runner as any).checkMatchEnd("match-1", "room-1", mockServer);

    // Should call finishMatchLoop
    expect(finishMatchLoopSpy).toHaveBeenCalledWith(
      "match-1",
      "room-1",
      mockServer,
    );

    vi.useRealTimers();
  });

  it("should finish match and read winnerId from state", async () => {
    vi.useFakeTimers();

    const emitSpy = vi.fn();
    (mockServer.to as any).mockReturnValue({ emit: emitSpy });

    // Setup: transition through required states
    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Q",
      options: ["A", "B"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });
    stateMachine.submitAnswer("p1", "A", Date.now());
    stateMachine.submitAnswer("p2", "B", Date.now());
    stateMachine.evaluateRound();

    // Call finishMatchLoop directly
    await (runner as any).finishMatchLoop("match-1", "room-1", mockServer);

    // Check final state
    expect(stateMachine.getState().status).toBe(MatchStatus.FINISHED);

    // F1: finishMatch() returns void, winnerId read from state
    const winnerId = stateMachine.getState().winnerId;
    expect(winnerId).toBe("p1"); // p1 answered correctly

    // Check that match was finished in service (H2 + M4: the
    // roomId is now passed explicitly so the transaction can
    // update the Room row atomically with the Match row).
    expect(matchService.finishMatch).toHaveBeenCalledWith(
      "match-1",
      winnerId,
      "room-1",
      false,
      true,
      expect.any(Function),
    );

    // Check that state was persisted
    expect(matchService.persistStateMachine).toHaveBeenCalledWith("match-1");

    // Check that MATCH_FINISHED was emitted
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.MATCH_FINISHED,
      expect.objectContaining({
        matchId: "match-1",
        winnerId: "p1",
      }),
    );

    // Check cleanup
    expect((runner as any).timers.hasTimers("match-1")).toBeFalsy();
    expect((runner as any).timers.getUsedQuestions("match-1")).toBeUndefined();

    vi.useRealTimers();
  });

  it("should clear timers and remove tracking maps", () => {
    // Initialize tracking for match
    (runner as any).timers.initUsedQuestions("match-1");
    (runner as any).timers.markQuestionUsed("match-1", "q1");
    (runner as any).timers.addTimer(
      "match-1",
      setTimeout(() => {}, 1000),
    );

    // Call cancelMatchLoop
    runner.cancelMatchLoop("match-1");

    // Check cleanup
    expect((runner as any).timers.getUsedQuestions("match-1")).toBeUndefined();
    expect((runner as any).timers.hasTimers("match-1")).toBeFalsy();
  });

  it("should end match gracefully when getRandom throws", async () => {
    vi.useFakeTimers();

    // Mock getRandom to throw an error
    (questionService.getRandom as any) = vi
      .fn()
      .mockRejectedValue(new Error("No questions"));

    // Create a fresh state machine for this test
    const players = [
      {
        id: "p1",
        name: "Player 1",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 0,
        correctAnswers: 0,
        isOnline: true,
      },
      {
        id: "p2",
        name: "Player 2",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 0,
        correctAnswers: 0,
        isOnline: true,
      },
    ];
    stateMachine = new MatchStateMachine("match-1", "room-1", players);
    (matchService.getStateMachine as any).mockResolvedValue(stateMachine);

    const emitSpy = vi.fn();
    const toMock = vi.fn().mockReturnValue({ emit: emitSpy });
    (mockServer.to as any).mockImplementation(toMock);

    // Initialize usedQuestionIds for this match
    (runner as any).timers.initUsedQuestions("match-1");

    // Start the match loop which triggers countdown and resolves immediately
    await (runner as any).startMatchLoop(
      "match-1",
      "room-1",
      mockServer as unknown as Server,
    );

    // Advance timers to trigger the error handling inside executeCountdown callback
    await vi.advanceTimersByTimeAsync(GAME_CONFIG.COUNTDOWN_DURATION_MS + 100);

    // Match should be finished due to error
    expect(stateMachine.getState().status).toBe(MatchStatus.FINISHED);

    // Check that MATCH_FINISHED was emitted
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.MATCH_FINISHED,
      expect.objectContaining({
        matchId: "match-1",
      }),
    );

    vi.useRealTimers();
  });

  it("should exclude used question IDs", async () => {
    vi.useFakeTimers();

    // Mock getRandom to return different questions
    const getRandomMock = vi
      .fn()
      .mockResolvedValueOnce({
        id: "q1",
        content: "Question 1",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      })
      .mockResolvedValueOnce({
        id: "q2",
        content: "Question 2",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });

    (questionService.getRandom as any) = getRandomMock;

    (mockServer.to as any).mockReturnValue({ emit: vi.fn() });

    // Initialize usedQuestionIds for this match
    (runner as any).timers.initUsedQuestions("match-1");

    // First round - start from COUNTDOWN
    stateMachine.transition(MatchStatus.COUNTDOWN);
    await (runner as any).executeRound("match-1", "room-1", mockServer);

    // For the second call, we need to create a new state machine to avoid transition issues
    const players2 = [
      {
        id: "p1",
        name: "Player 1",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 0,
        correctAnswers: 0,
        isOnline: true,
      },
      {
        id: "p2",
        name: "Player 2",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 0,
        correctAnswers: 0,
        isOnline: true,
      },
    ];
    const stateMachine2 = new MatchStateMachine("match-2", "room-1", players2);
    (matchService.getStateMachine as any).mockResolvedValue(stateMachine2);

    // Set up the state for the second match
    stateMachine2.transition(MatchStatus.COUNTDOWN);

    // Initialize usedQuestionIds for the second match with q1 already used
    (runner as any).timers.initUsedQuestions("match-2");
    (runner as any).timers.markQuestionUsed("match-2", "q1");

    // Call executeRound for the second match
    await (runner as any).executeRound("match-2", "room-1", mockServer);

    // Check that the second call to getRandom was called with excludeIds
    expect(getRandomMock).toHaveBeenCalledTimes(2);
    expect(getRandomMock).toHaveBeenNthCalledWith(2, undefined, ["q1"]);

    vi.useRealTimers();
  });

  it("should end round early when all players answer", async () => {
    vi.useFakeTimers();

    (mockServer.to as any).mockReturnValue({ emit: vi.fn() });

    // Set up a round in progress
    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Test question",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });

    // Mock endRound to avoid side effects
    const endRoundSpy = vi
      .spyOn(runner as any, "endRound")
      .mockResolvedValue(undefined);

    // Call checkEarlyTermination with all players having answered
    (runner as any).timers.setExpectedAnswers("match-1", 2); // Expect 2 answers
    stateMachine.submitAnswer("p1", "A", Date.now());
    stateMachine.submitAnswer("p2", "B", Date.now());

    await runner.checkEarlyTermination(
      "match-1",
      "room-1",
      mockServer as unknown as Server,
    );

    // Should call endRound immediately
    expect(endRoundSpy).toHaveBeenCalledWith("match-1", "room-1", mockServer);

    // Should have cleared timers
    expect((runner as any).timers.hasTimers("match-1")).toBeFalsy();

    vi.useRealTimers();
  });

  it("should NOT trigger early termination when a player answered wrong with active SECOND_CHANCE", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);
    stateMachine.startRound({
      id: "q1",
      content: "Test question",
      options: ["A", "B", "C", "D"],
      correctAnswer: "A",
      difficulty: "MEDIUM",
    });
    stateMachine.playCard(
      "p2",
      "TN-6",
      1,
      { kind: "SECOND_CHANCE" },
      ["p2"],
      now,
    );

    const endRoundSpy = vi
      .spyOn(runner as any, "endRound")
      .mockResolvedValue(undefined);
    (runner as any).timers.setExpectedAnswers("match-1", 2);
    const timer = setTimeout(() => {}, 15_000);
    (runner as any).timers.addTimer("match-1", timer);

    stateMachine.submitAnswer("p1", "A", now + 100, "sub-p1");
    stateMachine.submitAnswer("p2", "B", now + 200, "sub-p2-1");

    await runner.checkEarlyTermination(
      "match-1",
      "room-1",
      mockServer as unknown as Server,
    );

    expect(endRoundSpy).not.toHaveBeenCalled();
    expect((runner as any).timers.hasTimers("match-1")).toBe(true);

    // Retry consumes SECOND_CHANCE -> early termination may now proceed.
    stateMachine.submitAnswer("p2", "C", now + 300, "sub-p2-2");

    await runner.checkEarlyTermination(
      "match-1",
      "room-1",
      mockServer as unknown as Server,
    );

    expect(endRoundSpy).toHaveBeenCalledWith("match-1", "room-1", mockServer);
    expect((runner as any).timers.hasTimers("match-1")).toBe(false);

    vi.useRealTimers();
  });

  it("should handle player disconnect, mark player disconnected/offline, and broadcast PLAYER_LEFT", async () => {
    const emitSpy = vi.fn();
    const toMock = vi.fn().mockReturnValue({ emit: emitSpy });
    (mockServer.to as any).mockImplementation(toMock);

    // Set up state
    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);

    // Make sure player exists in state machine
    const initialState = stateMachine.getState();
    const initialPlayer = initialState.players.get("p1");
    expect(initialPlayer).toBeDefined();
    expect(initialPlayer?.status).toBe(PlayerStatus.ACTIVE);
    expect(initialPlayer?.isOnline).toBe(true);

    // Call handlePlayerDisconnect
    await runner.handlePlayerDisconnect(
      "match-1",
      "p1",
      mockServer as unknown as Server,
    );

    // Verify player is now disconnected and offline in actual state machine
    const updatedState = stateMachine.getState();
    expect(updatedState.players.get("p1")?.status).toBe(
      PlayerStatus.DISCONNECTED,
    );
    expect(updatedState.players.get("p1")?.isOnline).toBe(false);

    // Since getState returns a clone, we need to check if persistStateMachine was called, which indicates the state was modified
    expect(matchService.persistStateMachine).toHaveBeenCalledWith("match-1");

    // Check that PLAYER_LEFT was emitted
    expect(emitSpy).toHaveBeenCalledWith(
      ServerEvent.PLAYER_LEFT,
      expect.objectContaining({
        roomId: "room-1",
        playerId: "p1",
        reason: "DISCONNECTED",
      }),
    );
  });

  it("should return early and not persist or broadcast when player is not found", async () => {
    const emitSpy = vi.fn();
    const toMock = vi.fn().mockReturnValue({ emit: emitSpy });
    (mockServer.to as any).mockImplementation(toMock);

    // Set up state
    stateMachine.transition(MatchStatus.COUNTDOWN);
    stateMachine.transition(MatchStatus.ROUND_ACTIVE);

    // Call handlePlayerDisconnect with unknown player ID
    await runner.handlePlayerDisconnect(
      "match-1",
      "non-existent-player",
      mockServer as unknown as Server,
    );

    // Verify persistStateMachine was NOT called
    expect(matchService.persistStateMachine).not.toHaveBeenCalled();

    // Verify PLAYER_LEFT was NOT emitted
    expect(emitSpy).not.toHaveBeenCalled();
  });

  describe("handleMatchPlayerLeft (C1)", () => {
    it("marks the player DISCONNECTED, persists, and broadcasts PLAYER_LEFT with reason=LEFT", async () => {
      // C1 fix: a voluntary LEAVE_ROOM while IN_GAME must update the
      // match state machine so the player can no longer submit
      // answers. The previous behaviour (state machine still ACTIVE
      // after RoomPlayer row was deleted) was a cheating vector.
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      const emitSpy = vi.fn();
      const toMock = vi.fn().mockReturnValue({ emit: emitSpy });
      (mockServer.to as any).mockImplementation(toMock);

      await runner.handleMatchPlayerLeft(
        "match-1",
        "room-1",
        "p1",
        mockServer as unknown as Server,
      );

      // The state machine now has p1 as DISCONNECTED.
      const updated = stateMachine.getState();
      expect(updated.players.get("p1")?.status).toBe(PlayerStatus.DISCONNECTED);
      expect(matchService.persistStateMachine).toHaveBeenCalledWith("match-1");

      // The broadcast uses reason "LEFT" (not "DISCONNECTED") so the
      // UI can distinguish a voluntary leave from a socket drop.
      // Payload now matches RoomPlayerLeftPayload exactly — the
      // previous extra `matchId` field was dropped to keep the
      // room-channel broadcast shape consistent with the lobby
      // leave path in RoomHandler.handleLeaveRoom.
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.PLAYER_LEFT,
        expect.objectContaining({
          roomId: "room-1",
          playerId: "p1",
          reason: "LEFT",
        }),
      );
    });

    it("still broadcasts PLAYER_LEFT when the state machine is gone (FINISHED case)", async () => {
      // The C1 path can run while the room is FINISHED — the match
      // state machine may already have been torn down. We must not
      // throw; we should still broadcast so spectator UIs update.
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        undefined as any,
      );
      const emitSpy = vi.fn();
      const toMock = vi.fn().mockReturnValue({ emit: emitSpy });
      (mockServer.to as any).mockImplementation(toMock);

      await runner.handleMatchPlayerLeft(
        "match-gone",
        "room-1",
        "p1",
        mockServer as unknown as Server,
      );

      // No persist call when there's no state machine.
      expect(matchService.persistStateMachine).not.toHaveBeenCalled();
      // Broadcast still happens with the same payload shape.
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.PLAYER_LEFT,
        expect.objectContaining({
          roomId: "room-1",
          playerId: "p1",
          reason: "LEFT",
        }),
      );
    });

    it("skips PLAYER_LEFT when the disconnect mutation is not canonically persisted", async () => {
      vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce(
        "RETRY",
      );
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await runner.handleMatchPlayerLeft("match-1", "room-1", "p1", mockServer);

      expect(matchService.evictStateMachine).toHaveBeenCalledWith("match-1");
      expect(emitSpy).not.toHaveBeenCalled();
    });
  });

  describe("Race conditions & Idempotency / Error handling", () => {
    it("should prevent duplicate endRound executions (idempotency guard)", async () => {
      // Set up a round in progress
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.startRound({
        id: "q1",
        content: "Test question",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });

      // Submit answers
      stateMachine.submitAnswer("p1", "A", Date.now());
      stateMachine.submitAnswer("p2", "A", Date.now());

      // 1. Call endRound first time
      const firstCall = (runner as any).endRound(
        "match-1",
        "room-1",
        mockServer,
      );

      // 2. Call endRound immediately a second time while first is running
      // Since JavaScript is single-threaded, if we call endRound again concurrently,
      // it should hit the `endingRounds` lock check and return early.
      const secondCall = (runner as any).endRound(
        "match-1",
        "room-1",
        mockServer,
      );

      await Promise.all([firstCall, secondCall]);

      // State machine should only have evaluated and saved once
      expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_RESULT);
      expect(matchService.saveRoundAndAnswers).toHaveBeenCalledTimes(1);
    });

    it("should bypass endRound if match status is not ROUND_ACTIVE or round is not ACTIVE", async () => {
      // Set up a state other than ROUND_ACTIVE (e.g. finished)
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.FINISHED);

      // Spy on transition and evaluateRound
      const transitionSpy = vi.spyOn(stateMachine, "transition");
      const evaluateSpy = vi.spyOn(stateMachine, "evaluateRound");

      // Call endRound directly
      await (runner as any).endRound("match-1", "room-1", mockServer);

      // Since the match status is FINISHED, it should bypass transition and evaluation
      expect(transitionSpy).not.toHaveBeenCalled();
      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it("should catch and log errors in timeout callbacks", async () => {
      vi.useFakeTimers();

      const loggerErrorSpy = vi.spyOn((runner as any).logger, "error");

      // Mock endRound and checkMatchEnd to throw errors
      const endRoundSpy = vi
        .spyOn(runner as any, "endRound")
        .mockRejectedValue(new Error("endRound failure"));
      const checkMatchEndSpy = vi
        .spyOn(runner as any, "checkMatchEnd")
        .mockRejectedValue(new Error("checkMatchEnd failure"));

      // 1. Trigger the executeRound timeout
      stateMachine.transition(MatchStatus.COUNTDOWN);
      (runner as any).timers.initUsedQuestions("match-1");
      await (runner as any).executeRound("match-1", "room-1", mockServer);

      // Fast forward to executeRound's 15s timeout
      await vi.advanceTimersByTimeAsync(GAME_CONFIG.ROUND_DURATION_MS);

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Error in endRound timeout callback for match match-1:",
        ),
        expect.any(Error),
      );

      // Clear logger spies and mocks
      loggerErrorSpy.mockClear();

      // Reset mock endRound so we can call it successfully to schedule the 3s checkMatchEnd timer
      endRoundSpy.mockRestore();
      const loggerErrorSpy2 = vi.spyOn((runner as any).logger, "error");

      // Re-mock saveRoundAndAnswers for endRound
      (matchService.saveRoundAndAnswers as any).mockResolvedValue({
        id: "round-1",
      });

      // Set up state for endRound to succeed
      const players = [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
        {
          id: "p2",
          name: "Player 2",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ];
      const testStateMachine = new MatchStateMachine(
        "match-2",
        "room-1",
        players,
      );
      testStateMachine.transition(MatchStatus.COUNTDOWN);
      testStateMachine.transition(MatchStatus.ROUND_ACTIVE);
      testStateMachine.startRound({
        id: "q1",
        content: "Test question",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      (matchService.getStateMachine as any).mockResolvedValue(testStateMachine);

      // Call endRound directly, which will schedule the 3s checkMatchEnd timer
      await (runner as any).endRound("match-2", "room-1", mockServer);

      // Fast forward to checkMatchEnd's 3s timeout
      await vi.advanceTimersByTimeAsync(GAME_CONFIG.RESULT_DISPLAY_MS);

      expect(loggerErrorSpy2).toHaveBeenCalledWith(
        expect.stringContaining(
          "Error in checkMatchEnd timeout callback for match match-2:",
        ),
        expect.any(Error),
      );

      vi.useRealTimers();
      checkMatchEndSpy.mockRestore();
    });

    it("should catch and log error if executeRound throws in executeCountdown timer callback", async () => {
      vi.useFakeTimers();
      stateMachine.transition(MatchStatus.COUNTDOWN);

      const loggerErrorSpy = vi.spyOn((runner as any).logger, "error");

      // Mock executeRound to throw/reject
      vi.spyOn(runner as any, "executeRound").mockRejectedValue(
        new Error("countdown round failure"),
      );

      // Call executeCountdown directly
      (runner as any).executeCountdown("match-1", "room-1", mockServer);

      // Fast-forward timers
      await vi.advanceTimersByTimeAsync(GAME_CONFIG.COUNTDOWN_DURATION_MS);

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        "Failed to execute round for match match-1:",
        expect.any(Error),
      );

      vi.useRealTimers();
    });

    it("should log string rejections in the endRound timeout callback", async () => {
      const loggerErrorSpy = vi.spyOn((runner as any).logger, "error");
      (runner as any).timers.initUsedQuestions("match-endround-string");
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      let capturedTimeout: (() => Promise<void>) | undefined;
      setTimeoutSpy.mockImplementation(((handler: () => Promise<void>) => {
        capturedTimeout = handler;
        return 1 as any;
      }) as any);

      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: 1,
          survivingPlayerIds: ["p1", "p2"],
          players: new Map([
            ["p1", { id: "p1", name: "Player 1" }],
            ["p2", { id: "p2", name: "Player 2" }],
          ]),
        }),
        getCurrentRound: () => ({
          status: "ACTIVE",
          question: { id: "q1" },
          answers: new Map([
            ["p1", { answer: "A", isCorrect: true, responseTimeMs: 100 }],
            ["p2", { answer: "A", isCorrect: true, responseTimeMs: 120 }],
          ]),
          endsAt: Date.now() + 1000,
        }),
        transition: vi.fn(),
        startRound: vi.fn().mockReturnValue({
          status: "ACTIVE",
          question: { id: "q1" },
          answers: new Map([
            ["p1", { answer: "A", isCorrect: true, responseTimeMs: 100 }],
            ["p2", { answer: "A", isCorrect: true, responseTimeMs: 120 }],
          ]),
          endsAt: Date.now() + 1000,
        }),
        evaluateRound: vi.fn().mockReturnValue({
          survivingIds: ["p1", "p2"],
          eliminatedIds: [],
          correctAnswer: "A",
        }),
      } as any;

      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );
      // Throw a string so the timer catch logs via String(error).
      vi.spyOn(runner as any, "endRound").mockImplementationOnce(() => {
        throw "endRound failure (string)";
      });

      await (runner as any).executeRound(
        "match-endround-string",
        "room-1",
        mockServer,
      );
      await capturedTimeout?.();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Error in endRound timeout callback for match match-endround-string:",
        ),
        expect.any(String),
      );

      setTimeoutSpy.mockRestore();
    });
  });

  describe("Branch coverage follow-ups", () => {
    it("bypasses endRound when the round exists but is not ACTIVE", async () => {
      const inactiveRound = {
        status: "WAITING",
        question: { id: "q1" },
        answers: new Map(),
      };
      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: 2,
          players: new Map(),
        }),
        getCurrentRound: () => inactiveRound,
        transition: vi.fn(),
        evaluateRound: vi.fn(),
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );

      await (runner as any).endRound("match-bypass", "room-1", mockServer);

      expect(fakeStateMachine.transition).not.toHaveBeenCalled();
      expect(fakeStateMachine.evaluateRound).not.toHaveBeenCalled();
    });

    it("bypasses endRound when the match is not ROUND_ACTIVE even if the current round is ACTIVE", async () => {
      const activeRound = {
        status: "ACTIVE",
        question: { id: "q1" },
        answers: new Map(),
      };
      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.FINISHED,
          currentRoundNo: 2,
          players: new Map(),
        }),
        getCurrentRound: () => activeRound,
        transition: vi.fn(),
        evaluateRound: vi.fn(),
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );

      await (runner as any).endRound("match-bypass-2", "room-1", mockServer);

      expect(fakeStateMachine.transition).not.toHaveBeenCalled();
      expect(fakeStateMachine.evaluateRound).not.toHaveBeenCalled();
    });

    it("passes an empty exclude list when no used questions are tracked yet", async () => {
      const getRandomSpy = vi
        .spyOn(questionService, "getRandom")
        .mockResolvedValueOnce({
          id: "q-unused",
          content: "Question",
          options: ["A", "B"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        } as any);

      const getSpy = vi.spyOn((runner as any).timers, "getUsedQuestions");
      getSpy.mockImplementationOnce(() => undefined);
      getSpy.mockImplementationOnce(() => new Set());

      stateMachine.transition(MatchStatus.COUNTDOWN);
      await (runner as any).executeRound("match-unique", "room-1", mockServer);

      expect(getRandomSpy).toHaveBeenCalledWith(undefined, []);
    });

    it("skips eliminated players missing from state when broadcasting PLAYER_ELIMINATED", async () => {
      const players = [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ];
      const testStateMachine = new MatchStateMachine(
        "match-missing-player",
        "room-1",
        players,
      );
      testStateMachine.transition(MatchStatus.COUNTDOWN);
      testStateMachine.transition(MatchStatus.ROUND_ACTIVE);
      testStateMachine.startRound({
        id: "q1",
        content: "Test question",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      testStateMachine.submitAnswer("p1", "B", Date.now());

      vi.spyOn(testStateMachine, "evaluateRound").mockReturnValue({
        survivingIds: [],
        eliminatedIds: ["ghost-player"],
        correctAnswer: "A",
      } as any);

      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        testStateMachine,
      );
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await (runner as any).endRound(
        "match-missing-player",
        "room-1",
        mockServer,
      );

      // No PLAYER_ELIMINATED or eliminatedReasons entry for a missing player.
      expect(
        emitSpy.mock.calls.some(
          (call) => call[0] === ServerEvent.PLAYER_ELIMINATED,
        ),
      ).toBe(false);
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.objectContaining({
          eliminatedReasons: {},
        }),
      );
    });

    it("logs timeout callback failures when checkMatchEnd rejects with a non-Error", async () => {
      const loggerErrorSpy = vi.spyOn((runner as any).logger, "error");
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      let capturedTimeout: (() => Promise<void>) | undefined;
      setTimeoutSpy.mockImplementation(((handler: () => Promise<void>) => {
        capturedTimeout = handler;
        return 1 as any;
      }) as any);

      const players = [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ];
      const testStateMachine = new MatchStateMachine(
        "match-string-error",
        "room-1",
        players,
      );
      testStateMachine.transition(MatchStatus.COUNTDOWN);
      testStateMachine.transition(MatchStatus.ROUND_ACTIVE);
      testStateMachine.startRound({
        id: "q1",
        content: "Test question",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      testStateMachine.submitAnswer("p1", "A", Date.now());

      vi.spyOn(testStateMachine, "evaluateRound").mockReturnValue({
        survivingIds: ["p1"],
        eliminatedIds: [],
        correctAnswer: "A",
      } as any);

      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        testStateMachine,
      );
      vi.spyOn(runner as any, "checkMatchEnd").mockImplementationOnce(() => {
        throw "boom-string";
      });

      await (runner as any).endRound(
        "match-string-error",
        "room-1",
        mockServer,
      );
      await capturedTimeout?.();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Error in checkMatchEnd timeout callback for match match-string-error:",
        ),
        expect.any(String),
      );

      setTimeoutSpy.mockRestore();
    });

    it("reads the expectedAnswers fallback of 0 when none exists", async () => {
      const testStateMachine = {
        getState: () => ({ status: MatchStatus.ROUND_ACTIVE }),
        getCurrentRound: () => null,
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        testStateMachine,
      );
      const endRoundSpy = vi
        .spyOn(runner as any, "endRound")
        .mockResolvedValue(undefined);

      await runner.checkEarlyTermination(
        "match-expected-0",
        "room-1",
        mockServer,
      );

      expect(endRoundSpy).not.toHaveBeenCalled();
      vi.useRealTimers();
    });
  });

  describe("Missing Coverage (Null Guards & Optional Params)", () => {
    it("should throw RoomError in startMatchLoop if stateMachine is not found", async () => {
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);
      const loggerErrorSpy = vi.spyOn((runner as any).logger, "error");

      await expect(
        (runner as any).startMatchLoop(
          "match-nonexistent",
          "room-1",
          mockServer,
        ),
      ).rejects.toThrow(RoomError);

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        "State machine not found for match match-nonexistent",
      );
    });

    it("should return early in executeRound if stateMachine is not found", async () => {
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);
      const startRoundSpy = vi.spyOn(stateMachine, "startRound");

      await (runner as any).executeRound(
        "match-nonexistent",
        "room-1",
        mockServer,
      );

      expect(startRoundSpy).not.toHaveBeenCalled();
    });

    it("should return early in endRound if stateMachine is not found", async () => {
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);
      const evaluateSpy = vi.spyOn(stateMachine, "evaluateRound");

      await (runner as any).endRound("match-nonexistent", "room-1", mockServer);

      expect(evaluateSpy).not.toHaveBeenCalled();
    });

    it("should return early in checkMatchEnd if stateMachine is not found", async () => {
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);
      const shouldEndSpy = vi.spyOn(stateMachine, "shouldEndMatch");

      await (runner as any).checkMatchEnd(
        "match-nonexistent",
        "room-1",
        mockServer,
      );

      expect(shouldEndSpy).not.toHaveBeenCalled();
    });

    it("should return early in finishMatchLoop if stateMachine is not found", async () => {
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);
      const transitionSpy = vi.spyOn(stateMachine, "transition");

      await (runner as any).finishMatchLoop(
        "match-nonexistent",
        "room-1",
        mockServer,
      );

      expect(transitionSpy).not.toHaveBeenCalled();
    });

    it("should return early in handlePlayerDisconnect if stateMachine is not found", async () => {
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);
      const loggerWarnSpy = vi.spyOn((runner as any).logger, "warn");

      const outcome = await runner.handlePlayerDisconnect(
        "match-nonexistent",
        "p1",
        mockServer,
      );

      expect(loggerWarnSpy).not.toHaveBeenCalled();
      // B5 hardening: return "NOOP" so the command-stream wrapper acks.
      expect(outcome).toBe("NOOP");
    });

    it("should return early in checkEarlyTermination if stateMachine is not found", async () => {
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);
      const getRoundSpy = vi.spyOn(stateMachine, "getCurrentRound");

      await runner.checkEarlyTermination(
        "match-nonexistent",
        "room-1",
        mockServer,
      );

      expect(getRoundSpy).not.toHaveBeenCalled();
    });

    // L6 fix: the dead `serverOrContext` parameter was removed in
    // the same change that eliminated its debug log. There is no
    // longer an optional fourth argument to test; the L6 contract
    // is "finishMatchLoop(matchId, roomId, server) with exactly
    // three required parameters", pinned by the existing
    // "should finish match and read winnerId from state" test
    // above and the caller-side types in
    // `game-loop.service.ts:990`.
    it("L6 fix: finishMatchLoop no longer accepts a fourth context argument", () => {
      // Compile-time check: the function's parameter count is 3
      // (matchId, roomId, server). We read .length off the
      // function reference to make any future re-introduction of
      // the dead parameter fail this test.
      expect(
        (
          runner as any as unknown as {
            finishMatchLoop: (...args: unknown[]) => unknown;
          }
        ).finishMatchLoop,
      ).toHaveLength(3);
    });

    // B1 fix: idempotency guard for finishMatchLoop. Two callers
    // (checkMatchEnd timer + admin kill-switch) must not both
    // write the Match row for the same matchId. We verify the
    // Set-based guard returns early without calling
    // `matchService.finishMatch` twice.
    it("B1: finishMatchLoop is a no-op on the second concurrent call for the same matchId", async () => {
      vi.useFakeTimers();
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      // Pre-mark this matchId as "already finishing" to simulate
      // an in-flight first call. The guard should detect the Set
      // membership and bail out.
      (runner as any).timers.beginFinish("match-1");
      try {
        await (runner as any).finishMatchLoop("match-1", "room-1", mockServer);

        // No DB write, no broadcast, no state transition.
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchService.persistStateMachine).not.toHaveBeenCalled();
        expect(emitSpy).not.toHaveBeenCalledWith(
          ServerEvent.MATCH_FINISHED,
          expect.anything(),
        );
      } finally {
        (runner as any).timers.endFinish("match-1");
      }

      vi.useRealTimers();
    });

    it("B1: isMatchFinishing returns true while finishMatchLoop is in-flight", async () => {
      vi.useFakeTimers();
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      // Drive the service into a state where finishMatchLoop
      // has work to do. The first call would normally grab the
      // matchId into the Set and then clear it in `finally`.
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.startRound({
        id: "q1",
        content: "Q",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      stateMachine.submitAnswer("p1", "A", Date.now());
      stateMachine.evaluateRound();

      // Sanity: outside of an in-flight call, the guard returns false.
      expect(runner.isMatchFinishing("match-1")).toBe(false);

      // Manually mark the Set (simulating "currently in flight")
      // and assert isMatchFinishing flips.
      (runner as any).timers.beginFinish("match-1");
      expect(runner.isMatchFinishing("match-1")).toBe(true);
      (runner as any).timers.endFinish("match-1");
      expect(runner.isMatchFinishing("match-1")).toBe(false);

      vi.useRealTimers();
    });

    it("B1: finishMatchLoop releases the finishingMatches guard in finally", async () => {
      vi.useFakeTimers();
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.startRound({
        id: "q1",
        content: "Q",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      stateMachine.submitAnswer("p1", "A", Date.now());
      stateMachine.evaluateRound();

      await (runner as any).finishMatchLoop("match-1", "room-1", mockServer);

      // After the call returns, the Set should no longer contain
      // the matchId. This is critical: a thrown DB error inside
      // finishMatchLoop must not lock the match out of future
      // finish attempts.
      expect((runner as any).timers.isFinishing("match-1")).toBe(false);
      expect(runner.isMatchFinishing("match-1")).toBe(false);

      vi.useRealTimers();
    });

    it("B1: finishMatchLoop still releases the guard even if finishMatch throws", async () => {
      vi.useFakeTimers();
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.startRound({
        id: "q1",
        content: "Q",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      stateMachine.submitAnswer("p1", "A", Date.now());
      stateMachine.evaluateRound();

      // Force finishMatch to throw, then verify the guard is
      // still released so a follow-up call (e.g. from the admin
      // path) can succeed.
      vi.mocked(matchService.finishMatch).mockRejectedValueOnce(
        new Error("DB down"),
      );

      await expect(
        (runner as any).finishMatchLoop("match-1", "room-1", mockServer),
      ).rejects.toThrow("DB down");

      expect((runner as any).timers.isFinishing("match-1")).toBe(false);
      expect(runner.isMatchFinishing("match-1")).toBe(false);

      vi.useRealTimers();
    });

    // B2 fix: when determineWinner returns null (empty roster or
    // unresolvable tie-break), finishMatchLoop must not crash on
    // the non-null assertion and must persist an explicit null
    // winnerId. The previous code wrote `undefined` to Prisma,
    // which silently dropped the field — the DB would keep the
    // stale winnerId instead of marking the match finished with
    // no winner.
    it("B2: finishMatchLoop persists null winnerId and emits MATCH_FINISHED.winnerId: null", async () => {
      vi.useFakeTimers();
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      // Force the state machine into the empty-roster path. We
      // can either drive a real empty-roster setup (annoying with
      // shared `stateMachine`) or stub `determineWinner` directly
      // for this test. Stubbing keeps the test focused on the
      // finishMatchLoop handling rather than the state machine.
      const determineWinnerSpy = vi
        .spyOn(stateMachine, "determineWinner")
        .mockReturnValue(null as unknown as string);

      // Set up a minimal ROUND_RESULT transition (the state
      // machine that finishMatchLoopInner will then transition to
      // FINISHED). We do NOT pre-transition to FINISHED because
      // finishMatchLoop owns that transition.
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);

      await (runner as any).finishMatchLoop("match-1", "room-1", mockServer);

      // finishMatch on the service must receive an explicit null,
      // not undefined (Prisma would drop the field for undefined).
      expect(matchService.finishMatch).toHaveBeenCalledWith(
        "match-1",
        null,
        "room-1",
        false,
        true,
        expect.any(Function),
      );

      // MATCH_FINISHED wire payload carries the explicit null
      // winnerId so clients can render the "no winner" state.
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.objectContaining({
          matchId: "match-1",
          winnerId: null,
        }),
      );

      // The non-null assertion path is gone; if it were still
      // there, this test would have crashed with a TypeError.
      determineWinnerSpy.mockRestore();
      vi.useRealTimers();
    });
  });

  describe("executeCountdown M5 defence-in-depth", () => {
    it("logs and skips executeRound when the state machine is gone in the timer callback", async () => {
      // New branch: the `if (!sm) { this.logger.log(...); return; }`
      // arm at game-loop.service.ts:768-774. The M5 fix is
      // defence-in-depth against a race where `stopRoomRuntime`
      // tears down the match between setTimeout firing and the
      // callback body reaching the state-machine lookup.
      vi.useFakeTimers();
      const executeRoundSpy = vi
        .spyOn(runner as any, "executeRound")
        .mockResolvedValue(undefined);
      const logSpy = vi.spyOn((runner as any).logger, "log");

      // Force the in-callback `getStateMachine` to return
      // undefined (simulating a torn-down match).
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        undefined as any,
      );

      (runner as any).executeCountdown("match-1", "room-1", mockServer);
      await vi.advanceTimersByTimeAsync(GAME_CONFIG.COUNTDOWN_DURATION_MS);

      expect(executeRoundSpy).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "executeCountdown callback: state machine gone for match match-1",
        ),
      );

      vi.useRealTimers();
    });
  });

  describe("endRound H3 DB failure rethrows", () => {
    it("logs at error level and re-throws when saveRoundAndAnswers throws (state stays in ROUND_EVALUATING)", async () => {
      // New branch: the `catch (dbError)` block at
      // game-loop.service.ts:1035-1047. The persistence
      // spec covers that the call rejects, but the
      // `logger.error` call inside the catch is only
      // exercised here. We assert both the log and the
      // state-machine invariant (it must NOT have advanced
      // to ROUND_RESULT).
      vi.useFakeTimers();
      const errorSpy = vi
        .spyOn((runner as any).logger, "error")
        .mockImplementation(() => {});
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.startRound({
        id: "q1",
        content: "Q",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      stateMachine.submitAnswer("p1", "A", Date.now());

      vi.mocked(matchService.saveRoundAndAnswers).mockRejectedValueOnce(
        new Error("db connection reset"),
      );

      await expect(
        (runner as any).endRound("match-1", "room-1", mockServer),
      ).rejects.toThrow("db connection reset");

      // The H3 fix guarantees the state machine is NOT
      // advanced to ROUND_RESULT — the next round timer
      // (or admin) can retry from ROUND_EVALUATING.
      expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_EVALUATING);
      expect(matchService.persistStateMachine).toHaveBeenCalledTimes(1);
      // No ROUND_ENDED / MATCH_FINISHED broadcast — the
      // round did not complete.
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.anything(),
      );
      // The H3 log line fired at error level (operators
      // must see this).
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "H3: endRound DB persistence failed for match match-1 round 1",
        ),
        expect.any(Error),
      );

      vi.useRealTimers();
    });
  });

  describe("B2c fail-closed fencing branches", () => {
    const makeRunner = (
      ownershipOverrides: Record<string, unknown> = {},
      disposeCommandStream?: (matchId: string) => Promise<void>,
      deregisterCommandConsumer?: (matchId: string) => void,
    ): MatchRoundRunner =>
      new MatchRoundRunner(
        matchService,
        questionService,
        roomService,
        {
          assertOwnership: vi.fn().mockResolvedValue(true),
          release: vi.fn().mockResolvedValue(undefined),
          handoffForRecovery: vi.fn().mockResolvedValue(undefined),
          ...ownershipOverrides,
        } as unknown as import("./match-ownership.service").MatchOwnershipService,
        disposeCommandStream,
        deregisterCommandConsumer,
      );

    const armActiveRound = () => {
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.startRound({
        id: "q1",
        content: "Q",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
    };

    it("startMatchLoop: a non-APPLIED persist skips MATCH_STARTED and the countdown", async () => {
      vi.useFakeTimers();
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("RETRY");

      const runner2 = makeRunner();
      await runner2.startMatchLoop(
        "match-1",
        "room-1",
        mockServer as unknown as Server,
      );

      const emittedEvents = emitSpy.mock.calls.map((c) => c[0]);
      expect(emittedEvents).not.toContain(ServerEvent.MATCH_STARTED);
      expect(matchService.evictStateMachine).toHaveBeenCalledWith("match-1");
      // No countdown was armed → advancing past it drives no round.
      await vi.advanceTimersByTimeAsync(
        GAME_CONFIG.COUNTDOWN_DURATION_MS + 100,
      );
      expect(questionService.getRandom).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("endRound: assertOwnership=false aborts before any persist, DB write, transition, or broadcast", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      armActiveRound();

      const runner2 = makeRunner({
        assertOwnership: vi.fn().mockResolvedValue(false),
      });
      await (runner2 as any).endRound("match-1", "room-1", mockServer);

      expect(matchService.persistStateMachine).not.toHaveBeenCalled();
      expect(matchService.saveRoundAndAnswers).not.toHaveBeenCalled();
      // No transition off ROUND_ACTIVE, no broadcast.
      expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_ACTIVE);
      expect(emitSpy).not.toHaveBeenCalled();
    });

    it("endRound: an eval-snapshot persist RETRY aborts before saveRoundAndAnswers / ROUND_RESULT / broadcast", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      armActiveRound();

      // The ROUND_EVALUATING snapshot persist reports a lost lease (RETRY). The
      // round must not write the DB, advance to ROUND_RESULT, or broadcast.
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("RETRY");

      await (runner as any).endRound("match-1", "room-1", mockServer);

      expect(matchService.saveRoundAndAnswers).not.toHaveBeenCalled();
      expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_EVALUATING);
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.anything(),
      );
    });

    it("executeRound: assertOwnership=false aborts before transition / ROUND_STARTED", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      stateMachine.transition(MatchStatus.COUNTDOWN);

      const runner2 = makeRunner({
        assertOwnership: vi.fn().mockResolvedValue(false),
      });
      await (runner2 as any).executeRound("match-1", "room-1", mockServer);

      expect(matchService.getStateMachine).not.toHaveBeenCalled();
      expect(questionService.getRandom).not.toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.ROUND_STARTED,
        expect.anything(),
      );
      expect(stateMachine.getState().status).toBe(MatchStatus.COUNTDOWN);
    });

    it("executeRound: a non-APPLIED persist skips ROUND_STARTED and the round timer", async () => {
      vi.useFakeTimers();
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      stateMachine.transition(MatchStatus.COUNTDOWN);
      (runner as any).timers.initUsedQuestions("match-1");
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("RETRY");

      const endRoundSpy = vi
        .spyOn(runner as any, "endRound")
        .mockResolvedValue(undefined);

      await (runner as any).executeRound("match-1", "room-1", mockServer);

      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.ROUND_STARTED,
        expect.anything(),
      );
      await vi.advanceTimersByTimeAsync(GAME_CONFIG.ROUND_DURATION_MS + 100);
      expect(endRoundSpy).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it("endRound: a result-phase persist RETRY skips ROUND_ENDED after ROUND_RESULT transition", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      armActiveRound();

      // handleActiveRoundEnd snapshot + eval-phase APPLIED; result-phase RETRY.
      vi.mocked(matchService.persistStateMachine)
        .mockResolvedValueOnce("APPLIED")
        .mockResolvedValueOnce("APPLIED")
        .mockResolvedValueOnce("RETRY");

      await (runner as any).endRound("match-1", "room-1", mockServer);

      expect(matchService.saveRoundAndAnswers).toHaveBeenCalled();
      expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_RESULT);
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.anything(),
      );
    });

    it("endRound: an eval-phase persist RETRY after saveRoundAndAnswers aborts before ROUND_RESULT", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      armActiveRound();

      // handleActiveRoundEnd snapshot APPLIED → DB save succeeds → eval-phase
      // persist RETRY → must not transition to ROUND_RESULT or broadcast.
      vi.mocked(matchService.persistStateMachine)
        .mockResolvedValueOnce("APPLIED")
        .mockResolvedValueOnce("RETRY");

      await (runner as any).endRound("match-1", "room-1", mockServer);

      expect(matchService.saveRoundAndAnswers).toHaveBeenCalled();
      expect(stateMachine.getState().status).toBe(MatchStatus.ROUND_EVALUATING);
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.anything(),
      );
    });

    it("checkMatchEnd: assertOwnership=false aborts before next-round or finish", async () => {
      const runner2 = makeRunner({
        assertOwnership: vi.fn().mockResolvedValue(false),
      });
      const executeRoundSpy = vi
        .spyOn(runner2 as any, "executeRound")
        .mockResolvedValue(undefined);
      const finishSpy = vi
        .spyOn(runner2 as any, "finishMatchLoop")
        .mockResolvedValue(undefined);

      await (runner2 as any).checkMatchEnd("match-1", "room-1", mockServer);

      expect(matchService.getStateMachine).not.toHaveBeenCalled();
      expect(executeRoundSpy).not.toHaveBeenCalled();
      expect(finishSpy).not.toHaveBeenCalled();
    });

    it("finishMatchLoopInner: assertOwnership=false aborts before DB finish / MATCH_FINISHED", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      const release = vi.fn().mockResolvedValue(undefined);
      const runner2 = makeRunner({
        assertOwnership: vi.fn().mockResolvedValue(false),
        release,
      });

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);

      await (runner2 as any).finishMatchLoop("match-1", "room-1", mockServer);

      expect(matchService.finishMatch).not.toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.anything(),
      );
      expect(release).not.toHaveBeenCalled();
    });

    it("finishMatchLoopInner: a non-APPLIED persist defers finish/broadcast to the owner", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      const release = vi.fn().mockResolvedValue(undefined);
      const runner2 = makeRunner({ release });
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("RETRY");

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);

      await (runner2 as any).finishMatchLoop("match-1", "room-1", mockServer);

      expect(matchService.finishMatch).not.toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.anything(),
      );
      expect(release).not.toHaveBeenCalled();
    });

    it("finishMatchLoopInner: releases ownership after a confirmed finish", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      const release = vi.fn().mockResolvedValue(undefined);
      const disposeCommandStream = vi.fn().mockResolvedValue(undefined);
      const runner2 = makeRunner({ release }, disposeCommandStream);

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);

      await (runner2 as any).finishMatchLoop("match-1", "room-1", mockServer);

      expect(matchService.finishMatch).toHaveBeenCalled();
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.objectContaining({ matchId: "match-1" }),
      );
      expect(release).toHaveBeenCalledWith("match-1");
      // B4b: natural finish drops match:cmd + match:applied.
      expect(disposeCommandStream).toHaveBeenCalledWith("match-1");
    });

    it("checkMatchEnd: retries post-persist finalize when FINISHED is pending in same runtimeGen, and skips when finished elsewhere", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      const release = vi.fn().mockResolvedValue(undefined);
      const disposeCommandStream = vi.fn().mockResolvedValue(undefined);
      const runner2 = makeRunner({ release }, disposeCommandStream);

      const runtimeGen = (runner2 as any).timers.beginRuntime("match-1");
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);

      // Persist succeeds (FINISHED), DB finish fails once.
      vi.mocked(matchService.finishMatch).mockRejectedValueOnce(
        new Error("transient DB error"),
      );
      await expect(
        (runner2 as any).finishMatchLoop("match-1", "room-1", mockServer),
      ).rejects.toThrow("transient DB error");

      expect(stateMachine.getState().status).toBe(MatchStatus.FINISHED);
      expect(
        (runner2 as any).timers.isPendingFinalize("match-1", runtimeGen),
      ).toBe(true);
      expect(emitSpy).not.toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.anything(),
      );
      expect(release).not.toHaveBeenCalled();

      // Retry via checkMatchEnd completes finalize without re-transitioning.
      const transitionSpy = vi.spyOn(stateMachine, "transition");
      await (runner2 as any).checkMatchEnd("match-1", "room-1", mockServer);

      expect(transitionSpy).not.toHaveBeenCalled();
      expect(matchService.finishMatch).toHaveBeenCalledTimes(2);
      expect(emitSpy).toHaveBeenCalledTimes(1);
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.objectContaining({ matchId: "match-1" }),
      );
      expect(release).toHaveBeenCalledWith("match-1");
      expect(disposeCommandStream).toHaveBeenCalledWith("match-1");

      // Subsequent checkMatchEnd on FINISHED without pending-finalize flag is a no-op.
      (runner2 as any).timers.beginRuntime("match-1");
      await (runner2 as any).checkMatchEnd("match-1", "room-1", mockServer);
      expect(matchService.finishMatch).toHaveBeenCalledTimes(2);
      expect(emitSpy).toHaveBeenCalledTimes(1);
    });

    it("countdownTimerCallback: retries finishMatchLoop when FINISHED has pending finalize in same runtimeGen", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      const release = vi.fn().mockResolvedValue(undefined);
      const disposeCommandStream = vi.fn().mockResolvedValue(undefined);
      const runner2 = makeRunner({ release }, disposeCommandStream);

      const runtimeGen = (runner2 as any).timers.beginRuntime("match-1");
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.FINISHED);
      (runner2 as any).timers.markPendingFinalize("match-1", runtimeGen);

      const finishLoopSpy = vi
        .spyOn(runner2 as any, "finishMatchLoop")
        .mockResolvedValue(undefined);

      const cb = (runner2 as any).countdownTimerCallback(
        "match-1",
        "room-1",
        mockServer,
        0,
        runtimeGen,
      );
      await cb();

      expect(finishLoopSpy).toHaveBeenCalledWith(
        "match-1",
        "room-1",
        mockServer,
      );
    });

    it("finishMatchLoopInner: clears pending finalize, deregisters consumer, and hands off for recovery without releasing match:active or disposing stream when SM is missing during pending finalize", async () => {
      const order: string[] = [];
      const release = vi.fn().mockResolvedValue(undefined);
      const deregisterCommandConsumer = vi.fn(() => {
        order.push("deregister");
      });
      const handoffForRecovery = vi.fn().mockImplementation(async () => {
        order.push("handoff");
      });
      const disposeCommandStream = vi.fn().mockResolvedValue(undefined);
      const runner2 = makeRunner(
        { release, handoffForRecovery },
        disposeCommandStream,
        deregisterCommandConsumer,
      );
      const runtimeGen = (runner2 as any).timers.beginRuntime("match-1");
      (runner2 as any).timers.markPendingFinalize("match-1", runtimeGen);
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(undefined);

      await (runner2 as any).finishMatchLoopInner(
        "match-1",
        "room-1",
        mockServer,
      );

      expect(
        (runner2 as any).timers.isPendingFinalize("match-1", runtimeGen),
      ).toBe(false);
      expect(deregisterCommandConsumer).toHaveBeenCalledWith("match-1");
      expect(handoffForRecovery).toHaveBeenCalledWith("match-1");
      expect(order).toEqual(["deregister", "handoff"]);
      expect(release).not.toHaveBeenCalled();
      expect(disposeCommandStream).not.toHaveBeenCalled();
    });

    it("finishMatchLoopInner: does not dispose command stream when ownership.release rejects", async () => {
      const release = vi.fn().mockRejectedValueOnce(new Error("redis timeout"));
      const disposeCommandStream = vi.fn().mockResolvedValue(undefined);
      const runner2 = makeRunner({ release }, disposeCommandStream);
      const runtimeGen = (runner2 as any).timers.beginRuntime("match-1");
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.FINISHED);
      (runner2 as any).timers.markPendingFinalize("match-1", runtimeGen);

      await expect(
        (runner2 as any).finishMatchLoopInner("match-1", "room-1", mockServer),
      ).rejects.toThrow("redis timeout");

      expect(release).toHaveBeenCalledWith("match-1");
      expect(disposeCommandStream).not.toHaveBeenCalled();
    });

    it("handlePlayerDisconnect: a non-APPLIED persist skips the disconnect broadcast and propagates the outcome", async () => {
      // B5 hardening: the runner now returns the underlying persist outcome so
      // the command-stream wrapper can decide XACK vs RETRY. A non-APPLIED
      // outcome here means the lease was lost mid-apply; the wrapper MUST map
      // this to "RETRY" so the entry stays pending for the new owner.
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("RETRY");

      const outcome = await runner.handlePlayerDisconnect(
        "match-1",
        "p1",
        mockServer as unknown as Server,
      );

      expect(matchService.persistStateMachine).toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalled();
      expect(outcome).toBe("RETRY");
    });

    it("handlePlayerDisconnect: BLIND persist outcome is also propagated (no broadcast)", async () => {
      // Symmetric coverage for the BLIND branch — same XACK-vs-RETRY contract.
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("BLIND");

      const outcome = await runner.handlePlayerDisconnect(
        "match-1",
        "p1",
        mockServer as unknown as Server,
      );

      expect(emitSpy).not.toHaveBeenCalled();
      expect(outcome).toBe("BLIND");
    });

    it("handlePlayerDisconnect: APPLIED persist returns 'APPLIED' after the broadcast", async () => {
      // Symmetric coverage for the happy path.
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("APPLIED");

      const outcome = await runner.handlePlayerDisconnect(
        "match-1",
        "p1",
        mockServer as unknown as Server,
      );

      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.PLAYER_LEFT,
        expect.objectContaining({
          roomId: "room-1",
          playerId: "p1",
          reason: "DISCONNECTED",
        }),
      );
      expect(outcome).toBe("APPLIED");
    });

    it("handlePlayerDisconnect: missing state machine returns 'NOOP' (ackable)", async () => {
      // Pre-conditions failed → no persist attempted → caller can XACK.
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);

      const outcome = await runner.handlePlayerDisconnect(
        "match-nonexistent",
        "p1",
        mockServer as unknown as Server,
      );

      expect(matchService.persistStateMachine).not.toHaveBeenCalled();
      expect(outcome).toBe("NOOP");
    });

    it("handlePlayerDisconnect: unknown player returns 'NOOP' (ackable)", async () => {
      // Same as the missing-SM case: nothing to persist, ackable no-op.
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      const outcome = await runner.handlePlayerDisconnect(
        "match-1",
        "non-existent-player",
        mockServer as unknown as Server,
      );

      expect(matchService.persistStateMachine).not.toHaveBeenCalled();
      expect(emitSpy).not.toHaveBeenCalled();
      expect(outcome).toBe("NOOP");
    });
  });

  describe("finishMatchLoopInner null-winner logging", () => {
    it("logs a warning when finishMatchLoopInner completes with winnerId: null (B2)", async () => {
      // New branch: the `if (winnerId === null) { logger.warn(...) }`
      // arm at game-loop.service.ts:1237-1240. The existing
      // B2 test asserts the wire payload and the DB call,
      // but does NOT assert the log line. Operators rely
      // on this log to detect matches that finished with
      // an empty roster or unresolvable tie-break.
      vi.useFakeTimers();
      const warnSpy = vi.spyOn((runner as any).logger, "warn");
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      // Force winnerId: null via the state machine.
      vi.spyOn(stateMachine, "determineWinner").mockReturnValue(
        null as unknown as string,
      );

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);

      await (runner as any).finishMatchLoop("match-1", "room-1", mockServer);

      // The wire payload carries winnerId: null (existing
      // B2 assertion, restated for clarity).
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.objectContaining({ winnerId: null }),
      );
      // The null-winner log line fires.
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Match match-1 finished with no winner"),
      );

      vi.useRealTimers();
    });
  });

  describe("checkEarlyTermination H1 explicit guard", () => {
    it("returns early without calling endRound when endingRounds already contains the matchId", async () => {
      // New branch: the `if (this.endingRounds.has(matchId))
      // return;` arm at game-loop.service.ts:1400-1402. The
      // H1 fix pinned the guard at the entry of
      // checkEarlyTermination (it was previously only in
      // endRound, which is still a no-op when the second
      // caller reaches it). The guard must short-circuit
      // BEFORE we hit the state machine / executeRound.
      const endRoundSpy = vi
        .spyOn(runner as any, "endRound")
        .mockResolvedValue(undefined);

      // Pre-mark the matchId as already-ending.
      (runner as any).timers.beginEndRound("match-1");
      try {
        await runner.checkEarlyTermination(
          "match-1",
          "room-1",
          mockServer as unknown as Server,
        );
      } finally {
        (runner as any).timers.endEndRound("match-1");
      }

      expect(endRoundSpy).not.toHaveBeenCalled();
      // We never even reach the state-machine lookup.
      expect(matchService.getStateMachine).not.toHaveBeenCalled();
    });
  });

  describe("timeout callbacks execution", () => {
    it("executes the actual endRound and checkMatchEnd timeout callbacks successfully without mocks", async () => {
      vi.useFakeTimers();

      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      // Set state machine to COUNTDOWN state first
      stateMachine.transition(MatchStatus.COUNTDOWN);

      // Initialize usedQuestionIds for this match
      (runner as any).timers.initUsedQuestions("match-1");

      const endRoundSpy = vi.spyOn(runner as any, "endRound");
      const checkMatchEndSpy = vi.spyOn(runner as any, "checkMatchEnd");

      // 1. Call executeRound directly to transition to ROUND_ACTIVE and set the 15s endRound timer
      await (runner as any).executeRound("match-1", "room-1", mockServer);

      // 2. Fast forward 15s to trigger the endRound timer callback
      await vi.advanceTimersByTimeAsync(GAME_CONFIG.ROUND_DURATION_MS);

      // Verify endRound was called through the timeout callback (line 957)
      expect(endRoundSpy).toHaveBeenCalledWith("match-1", "room-1", mockServer);

      // 3. Fast forward 3s to trigger the checkMatchEnd timer callback
      await vi.advanceTimersByTimeAsync(GAME_CONFIG.RESULT_DISPLAY_MS);

      // Verify checkMatchEnd was called through the timeout callback (line 1109)
      expect(checkMatchEndSpy).toHaveBeenCalledWith(
        "match-1",
        "room-1",
        mockServer,
      );

      vi.useRealTimers();
    });
  });

  // ============================================================
  // L3 recovery path: endRound with state.status = ROUND_EVALUATING
  // AND round.status = "COMPLETED". This is the path taken after a
  // process restart between evaluateRound() (which sets round.status
  // to COMPLETED and persists to Redis) and the DB write
  // (saveRoundAndAnswers). The runner must re-derive eliminatedIds
  // from the persisted snapshot rather than re-running the live
  // evaluation.
  // ============================================================
  describe("endRound recovery path (L3: ROUND_EVALUATING + COMPLETED)", () => {
    // We omit the getEventLog() entry so the runner falls through
    // to the `else` block that calls getRecoveryStartingPlayers.
    // Each test below inlines its own fake state machine because
    // the field set varies per branch (correctAnswer empty vs
    // present, startingPlayers UNAVAILABLE vs string[] vs missing).

    it("Test A: getRecoveryStartingPlayers UNAVAILABLE branch — log + eliminatedIds = []", async () => {
      // The L3 recovery path with `startingPlayers === UNAVAILABLE`
      // is the case the codec hits when a legacy / future
      // _stateVersion was loaded. The runner must not crash, must
      // not infer eliminations from cumulative state, and must log
      // both warnings (helper + skip-eliminations).
      const round = {
        matchId: "match-1",
        roundNo: 1,
        question: { id: "q1", content: "Q?", options: ["A", "B"] },
        startedAt: 100,
        endsAt: 1000,
        answers: new Map<
          string,
          { answer: string; isCorrect: boolean; responseTimeMs: number }
        >([["p1", { answer: "A", isCorrect: true, responseTimeMs: 100 }]]),
        status: "COMPLETED",
        correctAnswer: "A",
        startingPlayers: UNAVAILABLE,
      };
      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.ROUND_EVALUATING,
          currentRoundNo: 1,
          survivingPlayerIds: ["p1"],
          players: new Map([
            ["p1", { id: "p1", name: "Player 1" }],
            ["p2", { id: "p2", name: "Player 2" }],
          ]),
        }),
        getCurrentRound: () => round,
        getCorrectAnswer: () => round.correctAnswer,
        getEventLog: () => [],
        forEachEvent: () => {},
        transition: vi.fn(),
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );
      const warnSpy = vi.spyOn((runner as any).logger, "warn");
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await (runner as any).endRound("match-1", "room-1", mockServer);

      // The helper warns (input branch) AND the recovery handler
      // warns (skip branch). The two messages are distinct so
      // operators can distinguish "missing snapshot" from "skipped
      // eliminatedIds".
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Recovery round snapshot unavailable for match match-1 round 1: startingPlayers is UNAVAILABLE",
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Recovery for match match-1 round 1 skipped eliminatedIds: startingPlayers is UNAVAILABLE",
        ),
      );

      // Despite no eliminatedIds, the round must still be persisted
      // (the round row exists from the original evaluateRound) and
      // the state machine advances to ROUND_RESULT.
      expect(matchService.saveRoundAndAnswers).toHaveBeenCalledTimes(1);
      expect(fakeStateMachine.transition).toHaveBeenCalledWith(
        MatchStatus.ROUND_RESULT,
      );
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.objectContaining({
          matchId: "match-1",
          roundNo: 1,
          correctAnswer: "A",
          eliminatedPlayerIds: [],
        }),
      );
      // No PLAYER_ELIMINATED was emitted because eliminatedIds is [].
      expect(
        emitSpy.mock.calls.some(
          (call) => call[0] === ServerEvent.PLAYER_ELIMINATED,
        ),
      ).toBe(false);
    });

    it("Test B: getRecoveryStartingPlayers fallback (missing) branch — log + eliminatedIds = []", async () => {
      // The `else` arm of the helper: startingPlayers is neither
      // UNAVAILABLE nor an array (e.g. undefined, or some unexpected
      // shape). The helper logs the "missing" warning and returns
      // UNAVAILABLE; the recovery handler then logs the "skipped"
      // warning and zeros out eliminatedIds.
      const round = {
        matchId: "match-1",
        roundNo: 1,
        question: { id: "q1", content: "Q?", options: ["A", "B"] },
        startedAt: 100,
        endsAt: 1000,
        answers: new Map<
          string,
          { answer: string; isCorrect: boolean; responseTimeMs: number }
        >([["p1", { answer: "A", isCorrect: true, responseTimeMs: 100 }]]),
        status: "COMPLETED",
        correctAnswer: "A",
        // Intentionally NOT setting startingPlayers — undefined hits
        // the fallback branch.
      };
      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.ROUND_EVALUATING,
          currentRoundNo: 1,
          survivingPlayerIds: ["p1"],
          players: new Map([
            ["p1", { id: "p1", name: "Player 1" }],
            ["p2", { id: "p2", name: "Player 2" }],
          ]),
        }),
        getCurrentRound: () => round,
        getCorrectAnswer: () => round.correctAnswer,
        getEventLog: () => [],
        forEachEvent: () => {},
        transition: vi.fn(),
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );
      const warnSpy = vi.spyOn((runner as any).logger, "warn");
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await (runner as any).endRound("match-1", "room-1", mockServer);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Recovery round snapshot unavailable for match match-1 round 1: startingPlayers missing",
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Recovery for match match-1 round 1 skipped eliminatedIds: startingPlayers is UNAVAILABLE",
        ),
      );
      expect(matchService.saveRoundAndAnswers).toHaveBeenCalledTimes(1);
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.objectContaining({ eliminatedPlayerIds: [] }),
      );
    });

    it("Test C: Recovery rehydrates correctAnswer from questionService.findOne, then calls eliminationsForRound", async () => {
      // The most common production recovery case: a process crash
      // between the original evaluateRound (which persisted the
      // round WITHOUT correctAnswer due to L3) and the DB write.
      // The recovery runner:
      //   1. Sees recoveryRound.correctAnswer === "" (stripped).
      //   2. Calls questionService.findOne(round.question.id).
      //   3. Uses the returned correctAnswer with
      //      eliminationsForRound() to derive the eliminated set.
      const round = {
        matchId: "match-1",
        roundNo: 1,
        question: { id: "q-rehydrate", content: "Q?", options: ["A", "B"] },
        startedAt: 100,
        endsAt: 1000,
        answers: new Map<
          string,
          { answer: string; isCorrect: boolean; responseTimeMs: number }
        >([
          ["p1", { answer: "A", isCorrect: true, responseTimeMs: 100 }],
          ["p2", { answer: "B", isCorrect: false, responseTimeMs: 200 }],
        ]),
        status: "COMPLETED",
        correctAnswer: "",
        startingPlayers: ["p1", "p2"],
      };
      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.ROUND_EVALUATING,
          currentRoundNo: 1,
          survivingPlayerIds: ["p1"],
          players: new Map([
            ["p1", { id: "p1", name: "Player 1" }],
            ["p2", { id: "p2", name: "Player 2" }],
          ]),
        }),
        getCurrentRound: () => round,
        getCorrectAnswer: () => round.correctAnswer,
        getEventLog: () => [],
        forEachEvent: () => {},
        transition: vi.fn(),
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );
      // The answer key is rehydrated from the Question DB row.
      vi.mocked(questionService.findOne).mockResolvedValueOnce({
        id: "q-rehydrate",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      } as any);
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await (runner as any).endRound("match-1", "room-1", mockServer);

      // findOne was consulted because the persisted correctAnswer
      // was empty (L3 invariant — sensitive answer is never stored).
      expect(questionService.findOne).toHaveBeenCalledWith("q-rehydrate");
      // The rehydrated answer is what makes the eliminated set
      // match the original evaluation: p2 answered "B" (wrong)
      // against correctAnswer "A" → p2 is eliminated.
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.objectContaining({
          matchId: "match-1",
          roundNo: 1,
          correctAnswer: "A",
          survivingCount: 1,
          eliminatedPlayerIds: ["p2"],
          eliminatedReasons: { p2: "WRONG_ANSWER" },
        }),
      );
      expect(
        emitSpy.mock.calls.some(
          (call) => call[0] === ServerEvent.PLAYER_ELIMINATED,
        ),
      ).toBe(false);
      expect(matchService.saveRoundAndAnswers).toHaveBeenCalledTimes(1);
    });

    it("Test D: Recovery with missing question in DB derives eliminatedIds from survivingSet", async () => {
      // The Question row is gone (TTL'd, or deleted). The runner
      // logs the rehydration failure, then falls into the
      // `!correctAnswer` branch which derives eliminatedIds from
      // `state.survivingPlayerIds`. This is a degraded mode that
      // still gives a usable eliminated set for ROUND_ENDED, even
      // though we lost the per-answer correctness detail.
      const round = {
        matchId: "match-1",
        roundNo: 1,
        question: { id: "q-missing", content: "Q?", options: ["A", "B"] },
        startedAt: 100,
        endsAt: 1000,
        answers: new Map<
          string,
          { answer: string; isCorrect: boolean; responseTimeMs: number }
        >([["p1", { answer: "A", isCorrect: true, responseTimeMs: 100 }]]),
        status: "COMPLETED",
        correctAnswer: "",
        startingPlayers: ["p1", "p2"],
      };
      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.ROUND_EVALUATING,
          currentRoundNo: 1,
          survivingPlayerIds: ["p1"],
          players: new Map([
            ["p1", { id: "p1", name: "Player 1" }],
            ["p2", { id: "p2", name: "Player 2" }],
          ]),
        }),
        getCurrentRound: () => round,
        getCorrectAnswer: () => round.correctAnswer,
        getEventLog: () => [],
        forEachEvent: () => {},
        transition: vi.fn(),
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );
      // findOne returns null → correctAnswer stays "".
      vi.mocked(questionService.findOne).mockResolvedValueOnce(null as any);
      const warnSpy = vi.spyOn((runner as any).logger, "warn");
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await (runner as any).endRound("match-1", "room-1", mockServer);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to rehydrate correctAnswer in recovery: question q-missing not found in DB for match match-1 round 1",
        ),
      );
      // p1 is in survivingPlayerIds, p2 is not → p2 derived-eliminated.
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.objectContaining({
          matchId: "match-1",
          roundNo: 1,
          correctAnswer: "",
          eliminatedPlayerIds: ["p2"],
        }),
      );
      expect(matchService.saveRoundAndAnswers).toHaveBeenCalledTimes(1);
    });

    it("Test E: Recovery with both correctAnswer and startingPlayers — falls through to eliminationsForRound", async () => {
      // The `else` arm in the recovery handler: correctAnswer is
      // already on the in-memory round (e.g. the original process
      // did not crash, but the runner is being called via a
      // re-entry of endRound somehow), and startingPlayers is a
      // string[]. The runner must call eliminationsForRound and
      // NOT touch questionService.findOne.
      const round = {
        matchId: "match-1",
        roundNo: 1,
        question: { id: "q-both", content: "Q?", options: ["A", "B"] },
        startedAt: 100,
        endsAt: 1000,
        answers: new Map<
          string,
          { answer: string; isCorrect: boolean; responseTimeMs: number }
        >([
          ["p1", { answer: "A", isCorrect: true, responseTimeMs: 100 }],
          ["p2", { answer: "B", isCorrect: false, responseTimeMs: 200 }],
        ]),
        status: "COMPLETED",
        correctAnswer: "A",
        startingPlayers: ["p1", "p2"],
      };
      const fakeStateMachine = {
        getState: () => ({
          status: MatchStatus.ROUND_EVALUATING,
          currentRoundNo: 1,
          survivingPlayerIds: ["p1"],
          players: new Map([
            ["p1", { id: "p1", name: "Player 1" }],
            ["p2", { id: "p2", name: "Player 2" }],
          ]),
        }),
        getCurrentRound: () => round,
        getCorrectAnswer: () => round.correctAnswer,
        getEventLog: () => [],
        forEachEvent: () => {},
        transition: vi.fn(),
      } as any;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(
        fakeStateMachine,
      );
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await (runner as any).endRound("match-1", "room-1", mockServer);

      // findOne is NOT consulted because the correctAnswer was
      // already present on the in-memory round.
      expect(questionService.findOne).not.toHaveBeenCalled();
      // eliminationsForRound ran with the real correctAnswer and
      // startingPlayers → p2 eliminated.
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.ROUND_ENDED,
        expect.objectContaining({
          matchId: "match-1",
          roundNo: 1,
          correctAnswer: "A",
          survivingCount: 1,
          eliminatedPlayerIds: ["p2"],
          eliminatedReasons: { p2: "WRONG_ANSWER" },
        }),
      );
      expect(
        emitSpy.mock.calls.some(
          (call) => call[0] === ServerEvent.PLAYER_ELIMINATED,
        ),
      ).toBe(false);
      expect(matchService.saveRoundAndAnswers).toHaveBeenCalledTimes(1);
    });
  });

  describe("B1.1 public finish-guard facade", () => {
    it("isMatchFinishing returns false when no finish is in flight", () => {
      expect(runner.isMatchFinishing("match-99")).toBe(false);
    });

    it("isMatchFinishing returns true once finishMatchLoop acquires the guard", async () => {
      let resolveFinish: () => void = () => {};
      const finishPromise = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });
      // Keep finishMatchLoopInner hanging until we are ready.
      vi.spyOn(runner as any, "finishMatchLoopInner").mockReturnValue(
        finishPromise,
      );

      // Kick off finishMatchLoop but don't await — it is still running.
      const p = (runner as any).finishMatchLoop(
        "match-1",
        "room-1",
        mockServer,
      );
      // Flush microtasks so beginFinish() is called inside the async body.
      await Promise.resolve();

      expect(runner.isMatchFinishing("match-1")).toBe(true);

      // Resolve the promise to clean up.
      resolveFinish();
      await p;
    });

    it("awaitFinish resolves immediately when no finish is in flight", async () => {
      await expect(runner.awaitFinish("match-99")).resolves.toBeUndefined();
    });
  });

  // ============================================================
  // Coverage gap fill — phase-deadline fallback branches and
  // recovery event-log / endRound bypass edges.
  // ============================================================
  describe("coverage gaps (resolvePhaseDeadline + endRound + recovery)", () => {
    // Build a state machine stub for the deadline tests without relying on
    // transition() side-effects (which set phaseEndsAt on every transition).
    function makeStubSm(opts: {
      status: MatchStatus;
      phaseEndsAt?: number | null;
      startedAt?: number;
      roundResultStartedAt?: number;
      currentRound?: { endsAt: number } | null;
    }): MatchStateMachine {
      const state: Record<string, unknown> = {
        status: opts.status,
        phaseEndsAt: opts.phaseEndsAt ?? null,
        startedAt: opts.startedAt,
        roundResultStartedAt: opts.roundResultStartedAt,
        currentRoundNo: 1,
      };
      return {
        getState: () => state,
        getCurrentRound: () => opts.currentRound ?? null,
        getEventLog: () => [],
      } as unknown as MatchStateMachine;
    }

    it("resolvePhaseDeadline falls back to round.endsAt for ROUND_ACTIVE when phaseEndsAt is missing", () => {
      const sm = makeStubSm({
        status: MatchStatus.ROUND_ACTIVE,
        phaseEndsAt: null,
        currentRound: { endsAt: 1234 },
      });

      const deadline = (
        runner as unknown as {
          resolvePhaseDeadline: (
            sm: MatchStateMachine,
            status: MatchStatus,
          ) => number | null;
        }
      ).resolvePhaseDeadline(sm, MatchStatus.ROUND_ACTIVE);

      expect(deadline).toBe(1234);
    });

    it("resolvePhaseDeadline falls back to startedAt + COUNTDOWN_DURATION_MS for COUNTDOWN when phaseEndsAt is missing", () => {
      const sm = makeStubSm({
        status: MatchStatus.COUNTDOWN,
        phaseEndsAt: null,
        startedAt: 1000,
      });

      const deadline = (
        runner as unknown as {
          resolvePhaseDeadline: (
            sm: MatchStateMachine,
            status: MatchStatus,
          ) => number | null;
        }
      ).resolvePhaseDeadline(sm, MatchStatus.COUNTDOWN);

      expect(deadline).toBe(1000 + GAME_CONFIG.COUNTDOWN_DURATION_MS);
    });

    it("resolvePhaseDeadline returns null for COUNTDOWN when startedAt is missing", () => {
      const sm = makeStubSm({
        status: MatchStatus.COUNTDOWN,
        phaseEndsAt: null,
        startedAt: undefined,
      });

      const deadline = (
        runner as unknown as {
          resolvePhaseDeadline: (
            sm: MatchStateMachine,
            status: MatchStatus,
          ) => number | null;
        }
      ).resolvePhaseDeadline(sm, MatchStatus.COUNTDOWN);

      expect(deadline).toBeNull();
    });

    it("resolvePhaseDeadline falls back to roundResultStartedAt + RESULT_DISPLAY_MS for ROUND_RESULT when phaseEndsAt is missing", () => {
      const sm = makeStubSm({
        status: MatchStatus.ROUND_RESULT,
        phaseEndsAt: null,
        roundResultStartedAt: 2000,
      });

      const deadline = (
        runner as unknown as {
          resolvePhaseDeadline: (
            sm: MatchStateMachine,
            status: MatchStatus,
          ) => number | null;
        }
      ).resolvePhaseDeadline(sm, MatchStatus.ROUND_RESULT);

      expect(deadline).toBe(2000 + GAME_CONFIG.RESULT_DISPLAY_MS);
    });

    it("resolvePhaseDeadline returns null for an unrecognized status (default branch)", () => {
      // CREATED is a valid MatchStatus that doesn't have a fallback branch.
      const sm = makeStubSm({
        status: MatchStatus.CREATED,
        phaseEndsAt: null,
      });

      const deadline = (
        runner as unknown as {
          resolvePhaseDeadline: (
            sm: MatchStateMachine,
            status: MatchStatus,
          ) => number | null;
        }
      ).resolvePhaseDeadline(sm, MatchStatus.CREATED);

      expect(deadline).toBeNull();
    });

    it("endRound bypasses when state is ROUND_EVALUATING but the round is not COMPLETED", async () => {
      // Stub the state machine to ROUND_EVALUATING with a non-COMPLETED round.
      const fakeRound = { status: "ACTIVE", roundNo: 1 };
      const fakeSm = {
        getState: () => ({ status: MatchStatus.ROUND_EVALUATING }),
        getCurrentRound: () => fakeRound,
        getEventLog: () => [],
      } as unknown as MatchStateMachine;
      vi.mocked(matchService.getStateMachine).mockResolvedValueOnce(fakeSm);

      const warnSpy = vi
        .spyOn((runner as unknown as { logger: Logger }).logger, "warn")
        .mockImplementation(() => undefined);

      await (
        runner as unknown as {
          endRound: (
            matchId: string,
            roomId: string,
            server: Server,
          ) => Promise<void>;
        }
      ).endRound("match-1", "room-1", mockServer);

      // Bypass path: no persist, no broadcast, warn logged.
      expect(matchService.persistStateMachine).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "endRound bypassed for match match-1: state.status is ROUND_EVALUATING, round status is ACTIVE",
        ),
      );
    });

    const recoveryRoundFixture: RecoveryRound = {
      matchId: "match-1",
      roundNo: 1,
      question: { id: "q1", content: "?", options: ["A", "B", "C", "D"] },
      startedAt: 0,
      endsAt: 0,
      status: "ACTIVE",
      answers: new Map(),
    };

    it("getRecoveryEliminatedIdsFromEventLog returns null when eliminatedIds is not an array", () => {
      const fakeEvent = {
        type: "ROUND_EVALUATED",
        payload: { eliminatedIds: "not-an-array" },
      };
      const result = getRecoveryEliminatedIdsFromEventLog(
        {
          logger: recoveryLogger,
          questionService,
        },
        [fakeEvent],
        recoveryRoundFixture,
        ["p1", "p2"],
        "A",
        "match-1",
      );
      expect(result).toBeNull();
    });

    it("getRecoveryEliminatedIdsFromEventLog returns null when startingPlayers is UNAVAILABLE", () => {
      const fakeEvent = {
        type: "ROUND_EVALUATED",
        payload: { eliminatedIds: ["p1"] },
      };
      const result = getRecoveryEliminatedIdsFromEventLog(
        {
          logger: recoveryLogger,
          questionService,
        },
        [fakeEvent],
        recoveryRoundFixture,
        UNAVAILABLE,
        "A",
        "match-1",
      );
      expect(result).toBeNull();
    });
  });

  describe("scheduleBotAnswers", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("executes bot answers simulation with fake timers and records nonzero response time", async () => {
      vi.useFakeTimers();
      try {
        const testPlayers = [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
          {
            id: "bot_1",
            name: "Bot_1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ];
        const smWithBot = new MatchStateMachine(
          "match-1",
          "room-1",
          testPlayers,
        );
        smWithBot.transition(MatchStatus.COUNTDOWN);
        smWithBot.transition(MatchStatus.ROUND_ACTIVE);
        smWithBot.startRound({
          id: "q1",
          content: "Test question",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "EASY",
        });

        (matchService.getStateMachine as any).mockResolvedValue(smWithBot);
        (matchService.getBotPlayerIds as any).mockResolvedValue(
          new Set(["bot_1"]),
        );

        const submitAnswerSpy = vi.spyOn(smWithBot, "submitAnswer");

        await (runner as any).scheduleBotAnswers(
          "match-1",
          "room-1",
          mockServer,
          smWithBot,
          {
            id: "q1",
            correctAnswer: "A",
            options: ["A", "B", "C", "D"],
            difficulty: "EASY",
          },
        );

        // Advance timers by max bot answer delay
        await vi.advanceTimersByTimeAsync(
          MATCHMAKING_CONFIG.MAX_BOT_ANSWER_DELAY_MS + 100,
        );

        expect(submitAnswerSpy).toHaveBeenCalledTimes(1);
        const [botId, answer, serverTimestamp, submissionId] =
          submitAnswerSpy.mock.calls[0];
        expect(botId).toBe("bot_1");
        expect(["A", "B", "C", "D"]).toContain(answer);
        expect(typeof serverTimestamp).toBe("number");
        expect(serverTimestamp).toBeGreaterThan(0);
        expect(submissionId).toMatch(/^bot_sub_/);

        const round = smWithBot.getCurrentRound();
        const botAnswer = round?.answers.get("bot_1");
        expect(botAnswer).toBeDefined();
        expect(botAnswer?.responseTimeMs).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("skips submitting bot answer if current time is at or beyond round.endsAt", async () => {
      vi.useFakeTimers();
      try {
        const smWithBot = new MatchStateMachine("match-late-bot", "room-1", [
          {
            id: "bot_late",
            name: "Bot_Late",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        smWithBot.transition(MatchStatus.COUNTDOWN);
        smWithBot.transition(MatchStatus.ROUND_ACTIVE);
        smWithBot.startRound({
          id: "q1",
          content: "Test question",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "EASY",
        });

        (matchService.getStateMachine as any).mockResolvedValue(smWithBot);
        (matchService.getBotPlayerIds as any).mockResolvedValue(
          new Set(["bot_late"]),
        );

        const submitAnswerSpy = vi.spyOn(smWithBot, "submitAnswer");

        await (runner as any).scheduleBotAnswers(
          "match-late-bot",
          "room-1",
          mockServer,
          smWithBot,
          {
            id: "q1",
            correctAnswer: "A",
            options: ["A", "B", "C", "D"],
            difficulty: "EASY",
          },
        );

        // Advance fake time past round.endsAt before callback executes
        const round = smWithBot.getCurrentRound()!;
        vi.setSystemTime(round.endsAt + 1000);

        await vi.advanceTimersByTimeAsync(
          MATCHMAKING_CONFIG.MAX_BOT_ANSWER_DELAY_MS + 100,
        );

        expect(submitAnswerSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("handles getBotPlayerIds failure gracefully without extending round end or failing executeRound", async () => {
      vi.useFakeTimers();
      try {
        const stateMachine = new MatchStateMachine("match-err", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        stateMachine.transition(MatchStatus.COUNTDOWN);

        (matchService.getStateMachine as any).mockResolvedValue(stateMachine);
        (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");
        (matchService.getBotPlayerIds as any).mockRejectedValue(
          new Error("Redis connection failure"),
        );

        const endRoundSpy = vi
          .spyOn(runner as any, "endRound")
          .mockResolvedValue(undefined);

        // executeRound should succeed and arm round-end timer despite bot lookup error
        await expect(
          (runner as any).executeRound("match-err", "room-1", mockServer),
        ).resolves.toBeUndefined();

        // Advance 15s to verify round end timer executes on schedule
        await vi.advanceTimersByTimeAsync(GAME_CONFIG.ROUND_DURATION_MS);

        expect(endRoundSpy).toHaveBeenCalledWith(
          "match-err",
          "room-1",
          mockServer,
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("scheduleBotCardPlays", () => {
    const makeCardMockServer = () => {
      const roomBroadcastEmit = vi.fn();
      const playerEmit = vi.fn();
      const server = {
        to: vi.fn((room: string) => ({
          emit: room.startsWith("player:") ? playerEmit : roomBroadcastEmit,
          except: vi.fn().mockReturnValue({ emit: roomBroadcastEmit }),
        })),
      } as unknown as Server;
      return { server, roomBroadcastEmit, playerEmit };
    };

    const makeBotActiveMatch = (
      matchId: string,
      playerIds: string[],
      botId: string,
      targetCardId: "CB-8" | "TN-2" | "CB-1",
    ) => {
      const players = playerIds.map((id) => ({
        id,
        name: id,
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 0,
        correctAnswers: 0,
        isOnline: true,
      }));
      const targetClass = targetCardId.startsWith("CB-") ? "ATTACK" : "DEFENSE";

      for (let classIdx = 0; classIdx < 50; classIdx++) {
        const probe = new MatchStateMachine(matchId, "room-1", players);
        const assignments = probe.classAssignment(
          playerIds,
          `class-seed-${classIdx}`,
        );
        const botAssignment = assignments.find((a) => a.playerId === botId);
        if (botAssignment?.classId !== targetClass) continue;

        probe.transition(MatchStatus.COUNTDOWN);
        probe.transition(MatchStatus.ROUND_ACTIVE);
        probe.startRound({
          id: "q1",
          content: "Test question",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "EASY",
        });

        for (let offerIdx = 0; offerIdx < 200; offerIdx++) {
          const offered = probe.pickOffer(botId, 1, `offer-seed-${offerIdx}`);
          if (offered.includes(targetCardId)) {
            const offerSeqNo = probe.getHeadSeqNo();
            probe.pickCard(botId, targetCardId, offerSeqNo);
            return { sm: probe, offerSeqNo };
          }
        }
      }

      throw new Error(
        `Could not find deterministic seed offering ${targetCardId} for ${botId}`,
      );
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("reuses expandCardTargets for multi-target attack cards and emits CARD_RESOLVED", async () => {
      vi.useFakeTimers();
      const { server, playerEmit } = makeCardMockServer();
      const { sm, offerSeqNo } = makeBotActiveMatch(
        "match-bot-aoe",
        ["bot_1", "p1", "p2", "p3"],
        "bot_1",
        "CB-8",
      );
      (matchService.getStateMachine as any).mockResolvedValue(sm);

      const playCardSpy = vi.spyOn(sm, "playCard");
      const botOfferSeqNos = new Map([["bot_1", offerSeqNo]]);

      (runner as any).scheduleBotCardPlays(
        "match-bot-aoe",
        "room-1",
        server,
        sm,
        ["bot_1"],
        {
          id: "q1",
          correctAnswer: "A",
          options: ["A", "B", "C", "D"],
          difficulty: "EASY",
        },
        botOfferSeqNos,
      );

      await vi.advanceTimersByTimeAsync(3000);

      expect(playCardSpy).toHaveBeenCalledTimes(1);
      const [actor, cardId, usedOfferSeqNo, , targetPlayerIds] =
        playCardSpy.mock.calls[0];
      expect(actor).toBe("bot_1");
      expect(cardId).toBe("CB-8");
      expect(usedOfferSeqNo).toBe(offerSeqNo);
      expect(targetPlayerIds).toHaveLength(3);
      expect(targetPlayerIds).toEqual(
        expect.arrayContaining(["p1", "p2", "p3"]),
      );
      expect(playerEmit).toHaveBeenCalledWith(
        ServerEvent.CARD_RESOLVED,
        expect.objectContaining({
          cardId: "CB-8",
          playedByPlayerId: "bot_1",
          targetPlayerIds,
          resolution: "MUTATION",
        }),
      );
    });

    it("targets self for defense cards", async () => {
      vi.useFakeTimers();
      const { server, playerEmit } = makeCardMockServer();
      const { sm, offerSeqNo } = makeBotActiveMatch(
        "match-bot-def",
        ["bot_1", "p1"],
        "bot_1",
        "TN-2",
      );
      (matchService.getStateMachine as any).mockResolvedValue(sm);

      const playCardSpy = vi.spyOn(sm, "playCard");

      (runner as any).scheduleBotCardPlays(
        "match-bot-def",
        "room-1",
        server,
        sm,
        ["bot_1"],
        {
          id: "q1",
          correctAnswer: "A",
          options: ["A", "B", "C", "D"],
          difficulty: "EASY",
        },
        new Map([["bot_1", offerSeqNo]]),
      );

      await vi.advanceTimersByTimeAsync(3000);

      expect(playCardSpy).toHaveBeenCalledTimes(1);
      expect(playCardSpy.mock.calls[0][4]).toEqual(["bot_1"]);
      expect(playerEmit).toHaveBeenCalledWith(
        ServerEvent.CARD_RESOLVED,
        expect.objectContaining({
          cardId: "TN-2",
          playedByPlayerId: "bot_1",
          targetPlayerIds: ["bot_1"],
        }),
      );
    });

    it("includes blockedTargetIds when a bot card is blocked by SHIELD", async () => {
      vi.useFakeTimers();
      const { server, playerEmit } = makeCardMockServer();
      const { sm, offerSeqNo } = makeBotActiveMatch(
        "match-bot-blocked",
        ["bot_1", "p1"],
        "bot_1",
        "CB-1",
      );
      const currentRoundNo = sm.getCurrentRound()!.roundNo;
      sm.playCard(
        "p1",
        "TN-4",
        99,
        { kind: "SHIELD", expiresAtRound: currentRoundNo },
        ["p1"],
        sm.getCurrentRound()!.startedAt + 10,
      );
      (matchService.getStateMachine as any).mockResolvedValue(sm);

      (runner as any).scheduleBotCardPlays(
        "match-bot-blocked",
        "room-1",
        server,
        sm,
        ["bot_1"],
        {
          id: "q1",
          correctAnswer: "A",
          options: ["A", "B", "C", "D"],
          difficulty: "EASY",
        },
        new Map([["bot_1", offerSeqNo]]),
      );

      await vi.advanceTimersByTimeAsync(3000);

      expect(playerEmit).toHaveBeenCalledWith(
        ServerEvent.CARD_RESOLVED,
        expect.objectContaining({
          cardId: "CB-1",
          playedByPlayerId: "bot_1",
          targetPlayerIds: ["p1"],
          blockedTargetIds: ["p1"],
        }),
      );
    });

    it("rolls back in-memory state and skips broadcast when persistStateMachine does not apply", async () => {
      vi.useFakeTimers();
      const { server, playerEmit } = makeCardMockServer();
      const { sm, offerSeqNo } = makeBotActiveMatch(
        "match-bot-rollback",
        ["bot_1", "p1"],
        "bot_1",
        "TN-2",
      );
      (matchService.getStateMachine as any).mockResolvedValue(sm);
      (matchService.persistStateMachine as any).mockResolvedValue("RETRY");
      const serializeSpy = vi.spyOn(sm, "serialize");

      (runner as any).scheduleBotCardPlays(
        "match-bot-rollback",
        "room-1",
        server,
        sm,
        ["bot_1"],
        {
          id: "q1",
          correctAnswer: "A",
          options: ["A", "B", "C", "D"],
          difficulty: "EASY",
        },
        new Map([["bot_1", offerSeqNo]]),
      );

      await vi.advanceTimersByTimeAsync(3000);

      expect(serializeSpy).not.toHaveBeenCalled();
      expect(matchService.evictStateMachine).toHaveBeenCalledWith(
        "match-bot-rollback",
      );
      expect(sm.getPlayedCards("bot_1").has("TN-2")).toBe(false);
      expect(playerEmit).not.toHaveBeenCalled();
    });

    it("rejects bot CB-8 play when the round has already reached AOE_CAP_PER_ROUND", async () => {
      vi.useFakeTimers();
      const { server, playerEmit } = makeCardMockServer();
      const { sm, offerSeqNo } = makeBotActiveMatch(
        "match-bot-aoe-cap",
        ["bot_1", "p1", "p2", "p3"],
        "bot_1",
        "CB-8",
      );
      // Exhaust AOE cap (2) via prior AOE plays in the same round.
      sm.playCard(
        "p1",
        "CB-8",
        1,
        { kind: "DELAY_RENDER", delayMs: 2000, targetCount: 3 },
        ["bot_1", "p2", "p3"],
        1000,
      );
      sm.playCard(
        "p2",
        "CB-8",
        2,
        { kind: "DELAY_RENDER", delayMs: 2000, targetCount: 3 },
        ["bot_1", "p1", "p3"],
        1100,
      );
      expect(sm.getAoeCountForRound(1)).toBe(2);

      (matchService.getStateMachine as any).mockResolvedValue(sm);
      const playCardSpy = vi.spyOn(sm, "playCard");

      (runner as any).scheduleBotCardPlays(
        "match-bot-aoe-cap",
        "room-1",
        server,
        sm,
        ["bot_1"],
        {
          id: "q1",
          correctAnswer: "A",
          options: ["A", "B", "C", "D"],
          difficulty: "EASY",
        },
        new Map([["bot_1", offerSeqNo]]),
      );

      await vi.advanceTimersByTimeAsync(3000);

      expect(playCardSpy).not.toHaveBeenCalled();
      expect(sm.getAoeCountForRound(1)).toBe(2);
      expect(sm.getPlayedCards("bot_1").has("CB-8")).toBe(false);
      expect(playerEmit).not.toHaveBeenCalled();
    });

    it("rolls back unconfirmed card effect and evicts cache when persistStateMachine rejects, leaving no effect on subsequent save", async () => {
      vi.useFakeTimers();
      const { server, playerEmit } = makeCardMockServer();
      const { sm, offerSeqNo } = makeBotActiveMatch(
        "match-bot-reject",
        ["bot_1", "p1"],
        "bot_1",
        "TN-2",
      );
      (matchService.getStateMachine as any).mockResolvedValue(sm);
      (matchService.persistStateMachine as any)
        .mockRejectedValueOnce(new Error("Redis write failed"))
        .mockResolvedValueOnce("APPLIED");

      (runner as any).scheduleBotCardPlays(
        "match-bot-reject",
        "room-1",
        server,
        sm,
        ["bot_1"],
        {
          id: "q1",
          correctAnswer: "A",
          options: ["A", "B", "C", "D"],
          difficulty: "EASY",
        },
        new Map([["bot_1", offerSeqNo]]),
      );

      await vi.advanceTimersByTimeAsync(3000);

      expect(matchService.evictStateMachine).toHaveBeenCalledWith(
        "match-bot-reject",
      );
      expect(playerEmit).not.toHaveBeenCalled();

      // Simulate a subsequent successful save on the same match/state machine
      await matchService.persistStateMachine("match-bot-reject");
      expect(sm.getPlayedCards("bot_1").has("TN-2")).toBe(false);
      expect(sm.getActiveEffects("bot_1", Date.now())).toHaveLength(0);
      expect(sm.getEventLog().some((e) => e.type === "CARD_RESOLVED")).toBe(
        false,
      );
    });
  });

  describe("milestone card offer deadline & server auto-pick", () => {
    it("emits server expiresAt on CARD_OFFER and auto-picks default card when deadline expires", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-08-24T00:00:00.000Z"));

      const sm = new MatchStateMachine("match-offer-expiry", "room-1", [
        {
          id: "p1",
          name: "Alice",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
        {
          id: "p2",
          name: "Bob",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      sm.transition(MatchStatus.COUNTDOWN);
      sm.transition(MatchStatus.ROUND_ACTIVE);
      sm.startRound({
        id: "q5",
        content: "Q5",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
      });

      (matchService.getStateMachine as any).mockResolvedValue(sm);
      (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());
      (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");

      const channelEmits = new Map<string, Array<[string, unknown]>>();
      const server = {
        to: vi.fn((channel: string) => {
          const emit = vi.fn((event: string, payload: unknown) => {
            const list = channelEmits.get(channel) ?? [];
            list.push([event, payload]);
            channelEmits.set(channel, list);
          });
          return {
            emit,
            except: vi.fn(() => ({ emit: vi.fn() })),
          };
        }),
      } as unknown as Server;

      await (runner as any).triggerMilestoneCardOffers(
        "match-offer-expiry",
        "room-1",
        server,
        sm,
        5,
      );

      const expectedDeadline = Date.now() + GAME_CONFIG.CARD_OFFER_DURATION_MS;
      const p1Offers = (channelEmits.get("player:p1") ?? []).filter(
        ([ev]) => ev === ServerEvent.CARD_OFFER,
      );
      expect(p1Offers).toHaveLength(1);
      const p1OfferPayload = p1Offers[0]?.[1] as {
        offeredCardIds: CardId[];
        offerSeqNo: number;
        expiresAt: number;
      };
      expect(p1OfferPayload.expiresAt).toBe(expectedDeadline);

      // p1 picks manually before expiry; p2 never picks
      const p2Offers = (channelEmits.get("player:p2") ?? []).filter(
        ([ev]) => ev === ServerEvent.CARD_OFFER,
      );
      const p2OfferPayload = p2Offers[0]?.[1] as {
        offeredCardIds: CardId[];
        offerSeqNo: number;
      };
      sm.pickCard(
        "p1",
        p1OfferPayload.offeredCardIds[1]!,
        p1OfferPayload.offerSeqNo,
        undefined,
        Date.now() + 1000,
      );

      await vi.advanceTimersByTimeAsync(GAME_CONFIG.CARD_OFFER_DURATION_MS);

      expect(
        sm.getPickedCards("p2").has(p2OfferPayload.offeredCardIds[0]!),
      ).toBe(true);
      const playerPicked = (channelEmits.get("player:p2") ?? []).filter(
        ([ev]) => ev === ServerEvent.CARD_PICKED,
      );
      expect(playerPicked).toHaveLength(1);
      expect(playerPicked[0]?.[1]).toEqual({
        matchId: "match-offer-expiry",
        roundNo: 5,
        playerId: "p2",
        selectedCardId: p2OfferPayload.offeredCardIds[0],
        offerSeqNo: p2OfferPayload.offerSeqNo,
      });
      expect(
        (channelEmits.get("room:room-1") ?? []).filter(
          ([ev]) => ev === ServerEvent.CARD_PICKED,
        ),
      ).toHaveLength(0);

      vi.useRealTimers();
    });

    it("triggerMilestoneCardOffers restores state and skips broadcasts on non-APPLIED persist or missing ownership", async () => {
      const sm = new MatchStateMachine("match-offer-abort", "room-1", [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      sm.transition(MatchStatus.COUNTDOWN);
      sm.transition(MatchStatus.ROUND_ACTIVE);
      sm.startRound({
        id: "q5",
        content: "Q5?",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });

      const emit = vi.fn();
      const server = { to: () => ({ emit }) } as unknown as Server;

      const ownershipMock = (runner as any).ownership;
      vi.spyOn(ownershipMock, "assertOwnership").mockResolvedValueOnce(false);
      const denied = await (runner as any).triggerMilestoneCardOffers(
        "match-offer-abort",
        "room-1",
        server,
        sm,
        5,
      );
      expect(denied.size).toBe(0);
      expect(emit).not.toHaveBeenCalled();

      vi.spyOn(ownershipMock, "assertOwnership").mockResolvedValueOnce(true);
      (matchService.getBotPlayerIds as any).mockRejectedValueOnce(
        new Error("bot lookup down"),
      );
      (matchService.persistStateMachine as any).mockResolvedValueOnce("RETRY");
      const retried = await (runner as any).triggerMilestoneCardOffers(
        "match-offer-abort",
        "room-1",
        server,
        sm,
        5,
      );
      expect(retried.size).toBe(0);
      expect(matchService.evictStateMachine).toHaveBeenCalledWith(
        "match-offer-abort",
      );
      expect(emit).not.toHaveBeenCalled();
    });

    it("cardOfferExpiryCallback restores state and skips emit when persistStateMachine returns RETRY", async () => {
      vi.useFakeTimers();
      try {
        const sm = new MatchStateMachine("match-offer-retry", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q5",
          content: "Q5?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        });

        const channelEmits = new Map<string, Array<[string, unknown]>>();
        const server = {
          to: vi.fn((channel: string) => {
            const emit = vi.fn((ev: string, payload: unknown) => {
              const list = channelEmits.get(channel) ?? [];
              list.push([ev, payload]);
              channelEmits.set(channel, list);
            });
            return {
              emit,
              except: vi.fn(() => ({ emit })),
            };
          }),
        } as unknown as Server;

        (matchService.getStateMachine as any).mockResolvedValue(sm);
        (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");
        (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());

        await (runner as any).triggerMilestoneCardOffers(
          "match-offer-retry",
          "room-1",
          server,
          sm,
          5,
        );

        (matchService.persistStateMachine as any).mockResolvedValueOnce(
          "RETRY",
        );
        await vi.advanceTimersByTimeAsync(GAME_CONFIG.CARD_OFFER_DURATION_MS);

        expect(matchService.evictStateMachine).toHaveBeenCalledWith(
          "match-offer-retry",
        );
        const roomPicked = (channelEmits.get("room:room-1") ?? []).filter(
          ([ev]) => ev === ServerEvent.CARD_PICKED,
        );
        expect(roomPicked).toHaveLength(0);

        // Retry fires after backoff and emits CARD_PICKED once persist succeeds.
        (matchService.persistStateMachine as any).mockResolvedValueOnce(
          "APPLIED",
        );
        await vi.advanceTimersByTimeAsync(1000);

        const roomPickedAfterRetry = (
          channelEmits.get("player:p1") ?? []
        ).filter(([ev]) => ev === ServerEvent.CARD_PICKED);
        expect(roomPickedAfterRetry).toHaveLength(1);
        expect(
          (channelEmits.get("room:room-1") ?? []).filter(
            ([ev]) => ev === ServerEvent.CARD_PICKED,
          ),
        ).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("cardOfferExpiryCallback disposes match timers and skips retry when ownership is lost", async () => {
      vi.useFakeTimers();
      try {
        const sm = new MatchStateMachine("match-offer-lost", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q5",
          content: "Q5?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        });

        const server = {
          to: vi.fn(() => {
            const emit = vi.fn();
            return { emit, except: vi.fn(() => ({ emit })) };
          }),
        } as unknown as Server;

        (matchService.getStateMachine as any).mockResolvedValue(sm);
        (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");
        (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());

        await (runner as any).triggerMilestoneCardOffers(
          "match-offer-lost",
          "room-1",
          server,
          sm,
          5,
        );

        const disposeSpy = vi.spyOn((runner as any).timers, "disposeMatch");
        (matchService.persistStateMachine as any).mockResolvedValueOnce(
          "RETRY",
        );
        vi.spyOn((runner as any).ownership, "assertOwnership")
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(false);

        await vi.advanceTimersByTimeAsync(GAME_CONFIG.CARD_OFFER_DURATION_MS);

        expect(matchService.evictStateMachine).toHaveBeenCalledWith(
          "match-offer-lost",
        );
        expect(disposeSpy).toHaveBeenCalledWith("match-offer-lost");
      } finally {
        vi.useRealTimers();
      }
    });

    it("cardOfferExpiryCallback stops retrying after exhausting max retry attempts", async () => {
      vi.useFakeTimers();
      try {
        const sm = new MatchStateMachine("match-offer-exhaust", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q5",
          content: "Q5?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        });

        const server = {
          to: vi.fn(() => ({
            emit: vi.fn(),
            except: vi.fn(() => ({ emit: vi.fn() })),
          })),
        } as unknown as Server;

        (matchService.getStateMachine as any).mockResolvedValue(sm);
        (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");
        (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());

        const warnSpy = vi
          .spyOn((runner as any).logger, "warn")
          .mockImplementation(() => undefined);

        await (runner as any).triggerMilestoneCardOffers(
          "match-offer-exhaust",
          "room-1",
          server,
          sm,
          5,
        );

        (matchService.persistStateMachine as any).mockResolvedValue("RETRY");
        await vi.advanceTimersByTimeAsync(
          GAME_CONFIG.CARD_OFFER_DURATION_MS + 10_000,
        );

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("exhausted"),
        );
        expect(matchService.evictStateMachine).toHaveBeenCalledWith(
          "match-offer-exhaust",
        );
        expect(
          (runner as any).ownership.handoffForRecovery,
        ).toHaveBeenCalledWith("match-offer-exhaust");
        expect((runner as any).ownership.release).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("cardOfferExpiryCallback deregisters consumer without disposing command stream on retry exhaustion", async () => {
      vi.useFakeTimers();
      try {
        const disposeCommandStream = vi.fn().mockResolvedValue(undefined);
        const deregisterCommandConsumer = vi.fn();
        const release = vi.fn().mockResolvedValue(undefined);
        const handoffForRecovery = vi.fn().mockResolvedValue(undefined);
        const handoffRunner = new MatchRoundRunner(
          matchService,
          questionService,
          roomService,
          {
            assertOwnership: vi.fn().mockResolvedValue(true),
            release,
            handoffForRecovery,
          } as unknown as import("./match-ownership.service").MatchOwnershipService,
          disposeCommandStream,
          deregisterCommandConsumer,
        );

        const sm = new MatchStateMachine("match-offer-handoff", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q5",
          content: "Q5?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        });

        const server = {
          to: vi.fn(() => ({
            emit: vi.fn(),
            except: vi.fn(() => ({ emit: vi.fn() })),
          })),
        } as unknown as Server;

        (matchService.getStateMachine as any).mockResolvedValue(sm);
        (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");
        (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());
        vi.spyOn((handoffRunner as any).logger, "warn").mockImplementation(
          () => undefined,
        );

        await (handoffRunner as any).triggerMilestoneCardOffers(
          "match-offer-handoff",
          "room-1",
          server,
          sm,
          5,
        );

        (matchService.persistStateMachine as any).mockResolvedValue("RETRY");
        await vi.advanceTimersByTimeAsync(
          GAME_CONFIG.CARD_OFFER_DURATION_MS + 10_000,
        );

        expect(deregisterCommandConsumer).toHaveBeenCalledWith(
          "match-offer-handoff",
        );
        expect(disposeCommandStream).not.toHaveBeenCalled();
        expect(handoffForRecovery).toHaveBeenCalledWith("match-offer-handoff");
        expect(release).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("cardOfferExpiryCallback does not re-arm offer retry timer after cancelMatchLoop", async () => {
      vi.useFakeTimers();
      try {
        const sm = new MatchStateMachine("match-offer-cancel", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q5",
          content: "Q5?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        });

        const server = {
          to: vi.fn(() => ({
            emit: vi.fn(),
            except: vi.fn(() => ({ emit: vi.fn() })),
          })),
        } as unknown as Server;

        (matchService.getStateMachine as any).mockResolvedValue(sm);
        (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");
        (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());

        await (runner as any).triggerMilestoneCardOffers(
          "match-offer-cancel",
          "room-1",
          server,
          sm,
          5,
        );

        let rejectPersist!: (err: Error) => void;
        (matchService.persistStateMachine as any).mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectPersist = reject;
            }),
        );

        await vi.advanceTimersByTimeAsync(GAME_CONFIG.CARD_OFFER_DURATION_MS);
        runner.cancelMatchLoop("match-offer-cancel");
        rejectPersist(new Error("persist failed after cancel"));
        await Promise.resolve();
        await Promise.resolve();

        expect(
          (runner as any).timers.hasOfferTimers("match-offer-cancel"),
        ).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("arms offer expiry timer using remaining time until offerExpiresAt", async () => {
      vi.useFakeTimers();
      try {
        const startTime = Date.now();
        vi.setSystemTime(startTime);

        const sm = new MatchStateMachine("match-offer-remaining", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q5",
          content: "Q5?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        });

        const emit = vi.fn();
        const server = {
          to: vi.fn(() => ({ emit, except: vi.fn(() => ({ emit })) })),
        } as unknown as Server;

        (matchService.getStateMachine as any).mockResolvedValue(sm);
        (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());
        // Simulate persist taking 2s after offerExpiresAt was computed.
        (matchService.persistStateMachine as any).mockImplementationOnce(
          async () => {
            vi.setSystemTime(startTime + 2000);
            return "APPLIED";
          },
        );

        await (runner as any).triggerMilestoneCardOffers(
          "match-offer-remaining",
          "room-1",
          server,
          sm,
          5,
        );

        // Advance only the remaining duration (CARD_OFFER_DURATION_MS - 2000).
        await vi.advanceTimersByTimeAsync(
          GAME_CONFIG.CARD_OFFER_DURATION_MS - 2000,
        );

        expect(emit).toHaveBeenCalledWith(
          ServerEvent.CARD_PICKED,
          expect.objectContaining({
            matchId: "match-offer-remaining",
            roundNo: 5,
            playerId: "p1",
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps pending offer expiry timer alive when early round termination clears phase timers", async () => {
      vi.useFakeTimers();
      try {
        const sm = new MatchStateMachine("match-offer-early-end", "room-1", [
          {
            id: "p1",
            name: "Player 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q5",
          content: "Q5?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "MEDIUM",
        });
        sm.submitAnswer("p1", "A", 500, "sub-1");

        const emit = vi.fn();
        const server = {
          to: vi.fn(() => ({ emit, except: vi.fn(() => ({ emit })) })),
        } as unknown as Server;

        (matchService.getStateMachine as any).mockResolvedValue(sm);
        (matchService.persistStateMachine as any).mockResolvedValue("APPLIED");
        (matchService.getBotPlayerIds as any).mockResolvedValue(new Set());
        vi.spyOn(runner as any, "endRound").mockResolvedValue(undefined);

        await (runner as any).triggerMilestoneCardOffers(
          "match-offer-early-end",
          "room-1",
          server,
          sm,
          5,
        );

        (runner as any).timers.setExpectedAnswers("match-offer-early-end", 1);
        await runner.checkEarlyTermination(
          "match-offer-early-end",
          "room-1",
          server,
        );

        await vi.advanceTimersByTimeAsync(GAME_CONFIG.CARD_OFFER_DURATION_MS);

        expect(emit).toHaveBeenCalledWith(
          ServerEvent.CARD_PICKED,
          expect.objectContaining({
            matchId: "match-offer-early-end",
            roundNo: 5,
            playerId: "p1",
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("topicVotingTimerCallback and resume guards", () => {
    it("handles ownership loss, missing state machine, wrong status, and success", async () => {
      const executeCountdownSpy = vi
        .spyOn(runner as any, "executeCountdown")
        .mockImplementation(() => undefined);
      const emit = vi.fn();
      const server = { to: () => ({ emit }) } as unknown as Server;

      const cb = (runner as any).topicVotingTimerCallback(
        "match-tv",
        "room-1",
        server,
      );

      const ownershipMock = (runner as any).ownership;
      const assertOwnershipSpy = vi.spyOn(ownershipMock, "assertOwnership");

      // 1. Not owner
      assertOwnershipSpy.mockResolvedValueOnce(false);
      await cb();
      expect(matchService.getStateMachine).not.toHaveBeenCalled();

      // 2. Missing state machine
      assertOwnershipSpy.mockResolvedValueOnce(true);
      (matchService.getStateMachine as any).mockResolvedValueOnce(null);
      await cb();
      expect(executeCountdownSpy).not.toHaveBeenCalled();

      // 3. Wrong status
      const smWrong = new MatchStateMachine("match-tv", "room-1", [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      smWrong.transition(MatchStatus.COUNTDOWN);
      assertOwnershipSpy.mockResolvedValueOnce(true);
      (matchService.getStateMachine as any).mockResolvedValueOnce(smWrong);
      await cb();
      expect(executeCountdownSpy).not.toHaveBeenCalled();

      // 4. Success path
      const smOk = new MatchStateMachine("match-tv", "room-1", [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      smOk.initTopicVoting(["SCIENCE", "HISTORY", "LOGIC"]);
      assertOwnershipSpy.mockResolvedValueOnce(true);
      (matchService.getStateMachine as any).mockResolvedValueOnce(smOk);
      (matchService.persistStateMachine as any).mockResolvedValueOnce(
        "APPLIED",
      );
      await cb();
      expect(executeCountdownSpy).toHaveBeenCalledWith(
        "match-tv",
        "room-1",
        server,
      );
      expect(emit).toHaveBeenCalled();

      // 5. Unexpected error is caught and logged
      assertOwnershipSpy.mockRejectedValueOnce(new Error("boom"));
      await expect(cb()).resolves.toBeUndefined();
    });

    it("resumePendingCardOfferTimers returns early for FINISHED matches", () => {
      const smFinished = new MatchStateMachine("match-fin", "room-1", [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      smFinished.transition(MatchStatus.COUNTDOWN);
      smFinished.transition(MatchStatus.ROUND_ACTIVE);
      smFinished.transition(MatchStatus.ROUND_EVALUATING);
      smFinished.transition(MatchStatus.ROUND_RESULT);
      smFinished.transition(MatchStatus.FINISHED);

      const armSpy = vi.spyOn(runner as any, "armPhaseTimer");
      (runner as any).resumePendingCardOfferTimers(
        "match-fin",
        smFinished,
        "room-1",
        mockServer,
      );
      expect(armSpy).not.toHaveBeenCalled();
    });

    it("startMatchLoop skips TOPIC_VOTING broadcast when persistStateMachine is not APPLIED", async () => {
      const sm = new MatchStateMachine("match-tv-retry", "room-1", [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      (roomService.getRoom as any).mockResolvedValueOnce({
        id: "room-1",
        category: "ALL",
      });
      (matchService.getStateMachine as any).mockResolvedValueOnce(sm);
      (matchService.persistStateMachine as any).mockResolvedValueOnce("RETRY");

      const emit = vi.fn();
      const server = { to: () => ({ emit }) } as unknown as Server;

      await runner.startMatchLoop("match-tv-retry", "room-1", server);
      expect(matchService.evictStateMachine).toHaveBeenCalledWith(
        "match-tv-retry",
      );
      expect(emit).not.toHaveBeenCalledWith(
        ServerEvent.TOPIC_VOTING_STARTED,
        expect.anything(),
      );
    });

    it("executeRound triggers milestone card offers on milestone rounds", async () => {
      const sm = new MatchStateMachine("match-ms", "room-1", [
        {
          id: "p1",
          name: "Player 1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
        {
          id: "p2",
          name: "Player 2",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      sm.transition(MatchStatus.COUNTDOWN);
      const origGetState = sm.getState.bind(sm);
      vi.spyOn(sm, "getState").mockImplementation(() => ({
        ...origGetState(),
        currentRoundNo: 5,
      }));
      (matchService.getStateMachine as any).mockResolvedValue(sm);
      (questionService.getRandom as any).mockResolvedValueOnce({
        id: "q-ms",
        content: "Milestone Q?",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: "MEDIUM",
      });
      const offerSpy = vi
        .spyOn(runner as any, "triggerMilestoneCardOffers")
        .mockResolvedValueOnce(new Map());
      vi.spyOn(runner as any, "scheduleBotAnswers").mockResolvedValueOnce(
        undefined,
      );
      const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;

      await (runner as any).executeRound("match-ms", "room-1", server);
      expect(offerSpy).toHaveBeenCalledWith(
        "match-ms",
        "room-1",
        server,
        sm,
        5,
      );
      runner.cancelMatchLoop("match-ms");
    });

    it("cardOfferExpiryCallback handles pickCard throw and outer throw", async () => {
      const warnSpy = vi.spyOn((runner as any).logger, "warn");
      const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;

      const smPickThrows = {
        getState: () => ({
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: 5,
          survivingPlayerIds: ["p1"],
        }),
        getPendingCardOffers: () => [
          {
            playerId: "p1",
            roundNo: 5,
            offerSeqNo: 1,
            offeredCardIds: ["CB-1", "CB-2", "CB-3"],
            expiresAt: Date.now() - 10,
          },
        ],
        serialize: () => "{}",
        captureStateCheckpoint: () => ({}),
        restoreStateCheckpoint: vi.fn(),
        pickCard: vi.fn(() => {
          throw new Error("pick fail");
        }),
      };
      (matchService.getStateMachine as any).mockResolvedValueOnce(smPickThrows);
      await (runner as any).cardOfferExpiryCallback(
        "m-exp-1",
        "r-1",
        server,
        5,
      )();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("auto-pick failed"),
      );

      (matchService.getStateMachine as any).mockRejectedValueOnce(
        new Error("redis boom"),
      );
      await (runner as any).cardOfferExpiryCallback(
        "m-exp-2",
        "r-1",
        server,
        5,
      )();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("cardOfferExpiryCallback: failed"),
      );
    });

    it("offerCardsToPlayer handles bot auto-pick, bot pickCard throw, and pickOffer throw", () => {
      const warnSpy = vi.spyOn((runner as any).logger, "warn");
      const botOfferSeqNos = new Map<string, number>();

      const smPickFail = {
        pickOffer: vi.fn(() => ["CB-1", "CB-2", "CB-3"] as const),
        getHeadSeqNo: vi.fn(() => 42),
        pickCard: vi.fn(() => {
          throw new Error("bot pick fail");
        }),
      };
      const res1 = (runner as any).offerCardsToPlayer(
        smPickFail,
        "m-offer",
        5,
        "bot_1",
        true,
        botOfferSeqNos,
        Date.now() + 5000,
      );
      expect(res1?.offerSeqNo).toBe(42);
      expect(botOfferSeqNos.get("bot_1")).toBe(42);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Bot auto-pick failed"),
      );

      const smOfferFail = {
        pickOffer: vi.fn(() => {
          throw new Error("offer fail");
        }),
      };
      const res2 = (runner as any).offerCardsToPlayer(
        smOfferFail,
        "m-offer",
        5,
        "p1",
        false,
        botOfferSeqNos,
        Date.now() + 5000,
      );
      expect(res2).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to offer cards"),
      );
    });

    it("scheduleBotAnswers logs warning when bot submission throws", async () => {
      vi.useFakeTimers();
      try {
        const warnSpy = vi.spyOn((runner as any).logger, "warn");
        const sm = new MatchStateMachine("match-bot-err", "room-1", [
          {
            id: "bot_1",
            name: "Bot 1",
            status: PlayerStatus.ACTIVE,
            score: 0,
            totalResponseTimeMs: 0,
            correctAnswers: 0,
            isOnline: true,
          },
        ]);
        sm.transition(MatchStatus.COUNTDOWN);
        sm.transition(MatchStatus.ROUND_ACTIVE);
        sm.startRound({
          id: "q1",
          content: "Q?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "EASY",
        });
        (matchService.getBotPlayerIds as any).mockResolvedValueOnce(
          new Set(["bot_1"]),
        );
        (
          (runner as any).ownership.assertOwnership as ReturnType<typeof vi.fn>
        ).mockRejectedValueOnce(new Error("ownership check boom"));
        const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;

        await (runner as any).scheduleBotAnswers(
          "match-bot-err",
          "room-1",
          server,
          sm,
          {
            id: "q1",
            content: "Q?",
            options: ["A", "B", "C", "D"],
            correctAnswer: "A",
            difficulty: "EASY",
          },
          ["bot_1"],
        );
        await vi.advanceTimersByTimeAsync(GAME_CONFIG.ROUND_DURATION_MS);

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Bot submission failed"),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("scheduleBotCardPlays catches and logs errors per bot", () => {
      const warnSpy = vi.spyOn((runner as any).logger, "warn");
      const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;
      const sm = {
        getState: () => ({ survivingPlayerIds: ["bot_1", "p1"] }),
        getPickedCards: () => {
          throw new Error("picked read boom");
        },
        getPlayedCards: () => new Set(),
      };

      (runner as any).scheduleBotCardPlays(
        "m-card-err",
        "r-1",
        server,
        sm,
        ["bot_1"],
        { id: "q1", options: ["A", "B"], correctAnswer: "A" },
        new Map([["bot_1", 1]]),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("scheduleBotCardPlays error"),
      );
    });

    it("endRound calls scheduleMatchEndCheck when status is ROUND_RESULT", async () => {
      const sm = {
        getState: () => ({
          status: MatchStatus.ROUND_RESULT,
          currentRoundNo: 1,
          survivingPlayerIds: ["p1", "p2"],
        }),
        getCurrentRound: () => ({ roundNo: 1, status: "ACTIVE" }),
      };
      (matchService.getStateMachine as any).mockResolvedValueOnce(sm);
      const checkSpy = vi
        .spyOn(runner as any, "scheduleMatchEndCheck")
        .mockImplementationOnce(() => {});
      const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;

      await (runner as any).endRound("m-rr", "r-1", server);
      expect(checkSpy).toHaveBeenCalledWith("m-rr", "r-1", server);
    });

    it("armPhaseTimer removes timer handle from active timer set when it fires", () => {
      vi.useFakeTimers();
      try {
        const callback = vi.fn();
        (runner as any).armPhaseTimer("m-timer-clean", callback, 100);
        const timerSet: Set<NodeJS.Timeout> = (
          runner as any
        ).timers.ensureMatch("m-timer-clean");
        expect(timerSet.size).toBe(1);

        vi.advanceTimersByTime(100);

        expect(callback).toHaveBeenCalledTimes(1);
        expect(timerSet.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("disposes match timers when persistStateMachine returns RETRY or BLIND only after ownership is lost", async () => {
      const disposeSpy = vi.spyOn((runner as any).timers, "disposeMatch");
      const ownershipMock = (runner as any).ownership;
      const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.startRound({
        id: "q-disp",
        content: "Q?",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: "EASY",
      });
      // Transient BLIND while lease is still held -> preserve runtime state.
      vi.spyOn(ownershipMock, "assertOwnership")
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true);
      vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce(
        "BLIND",
      );
      await (runner as any).endRound("match-1", "room-1", server);
      expect(disposeSpy).not.toHaveBeenCalled();

      // Ownership lost after RETRY in finishMatchLoop -> dispose timers.
      disposeSpy.mockClear();
      vi.spyOn(ownershipMock, "assertOwnership")
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce(
        "RETRY",
      );
      await (runner as any).finishMatchLoop("match-1", "room-1", server);
      expect(disposeSpy).toHaveBeenCalledWith("match-1");
    });

    it("does not dispose timers armed by resumeMatchLoop when an older persist resolves RETRY", async () => {
      vi.useFakeTimers();
      try {
        const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;
        const disposeSpy = vi.spyOn((runner as any).timers, "disposeMatch");
        const ownershipMock = (runner as any).ownership;
        stateMachine.transition(MatchStatus.COUNTDOWN);
        stateMachine.transition(MatchStatus.ROUND_ACTIVE);
        stateMachine.startRound({
          id: "q-gen",
          content: "Q?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "EASY",
        });

        // Snapshot canonical Redis state (ROUND_ACTIVE) before old endRound mutates memory.
        const canonicalBeforeOldEnd = stateMachine.serialize();

        // Hold the old runtime's eval-snapshot persist in flight.
        let resolveStalePersist!: (
          outcome: "APPLIED" | "RETRY" | "BLIND",
        ) => void;
        vi.mocked(matchService.persistStateMachine).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStalePersist = resolve;
            }),
        );
        // Entry assertOwnership succeeds; post-persist disposeIfNotOwner sees lost lease
        // so the generation guard itself is exercised.
        vi.spyOn(ownershipMock, "assertOwnership")
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(false);

        const oldEndRoundPromise = (runner as any).endRound(
          "match-1",
          "room-1",
          server,
        );

        // Wait until old endRound is suspended at persistStateMachine.
        await Promise.resolve();
        await Promise.resolve();

        // Takeover / resumeMatchLoop rebuilds runtime from canonical state and arms a new phase timer.
        const resumedSm = MatchStateMachine.deserialize(canonicalBeforeOldEnd);
        await runner.resumeMatchLoop("match-1", resumedSm, "room-1", server);
        expect((runner as any).timers.hasTimers("match-1")).toBe(true);

        // Stale persist finally returns RETRY — must NOT cancel the new runtime's timer.
        resolveStalePersist("RETRY");
        await oldEndRoundPromise;

        expect(disposeSpy).not.toHaveBeenCalled();
        expect((runner as any).timers.hasTimers("match-1")).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("captures runtime generation when arming countdownTimerCallback so a stale callback cannot dispose a resumed runtime", async () => {
      vi.useFakeTimers();
      try {
        const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;
        const disposeSpy = vi.spyOn((runner as any).timers, "disposeMatch");
        const ownershipMock = (runner as any).ownership;

        stateMachine.transition(MatchStatus.COUNTDOWN);
        const canonicalBeforeResume = stateMachine.serialize();

        (runner as any).timers.beginRuntime("match-1");
        const staleCallback = (runner as any).countdownTimerCallback(
          "match-1",
          "room-1",
          server,
        );

        // resumeMatchLoop bumps runtime generation and arms a new timer.
        const resumedSm = MatchStateMachine.deserialize(canonicalBeforeResume);
        await runner.resumeMatchLoop("match-1", resumedSm, "room-1", server);
        expect((runner as any).timers.hasTimers("match-1")).toBe(true);

        vi.spyOn(ownershipMock, "assertOwnership")
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(false);
        vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce(
          "RETRY",
        );

        await staleCallback();

        expect(disposeSpy).not.toHaveBeenCalled();
        expect((runner as any).timers.hasTimers("match-1")).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("cardOfferExpiryCallback does not evict, deregister, or hand off when runtime generation was superseded", async () => {
      vi.useFakeTimers();
      try {
        const server = { to: () => ({ emit: vi.fn() }) } as unknown as Server;
        const deregisterMock = vi.fn();
        (runner as any).deregisterCommandConsumer = deregisterMock;
        const evictSpy = vi.spyOn(matchService, "evictStateMachine");
        const handoffSpy = vi.spyOn(
          (runner as any).ownership,
          "handoffForRecovery",
        );
        const disposeSpy = vi.spyOn((runner as any).timers, "disposeMatch");

        stateMachine.transition(MatchStatus.COUNTDOWN);
        stateMachine.transition(MatchStatus.ROUND_ACTIVE);
        stateMachine.startRound({
          id: "q-offer-gen",
          content: "Q?",
          options: ["A", "B", "C", "D"],
          correctAnswer: "A",
          difficulty: "EASY",
        });
        stateMachine.classAssignment(["p1", "p2"], "seed-classes-gen");
        stateMachine.pickOffer(
          "p1",
          stateMachine.getCurrentRoundNo(),
          "seed-offer-gen",
          Date.now() + 5_000,
        );

        const oldGen = (runner as any).timers.beginRuntime("match-1");
        const exhaustedCb = (runner as any).cardOfferExpiryCallback(
          "match-1",
          "room-1",
          server,
          stateMachine.getCurrentRoundNo(),
          99,
          undefined,
          oldGen,
        );

        // Superseded by a newer runtime.
        (runner as any).timers.beginRuntime("match-1");
        (runner as any).armPhaseTimer("match-1", vi.fn(), 10_000);

        vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce(
          "RETRY",
        );
        await vi.advanceTimersByTimeAsync(5_000);
        await exhaustedCb();

        expect(disposeSpy).not.toHaveBeenCalled();
        // Called once for the non-APPLIED rollback; NOT a second time by the exhausted branch.
        expect(evictSpy).toHaveBeenCalledTimes(1);
        expect(deregisterMock).not.toHaveBeenCalled();
        expect(handoffSpy).not.toHaveBeenCalled();
        expect((runner as any).timers.hasTimers("match-1")).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("persistBotMutationOrRollback preserves round timers on RETRY/BLIND when lease is still held and disposes only when ownership is lost", async () => {
      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      const round = stateMachine.startRound({
        id: "q-bot-retry",
        content: "Q?",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: "EASY",
      });
      (runner as any).armPhaseTimer("match-1", vi.fn(), 10_000);
      const disposeSpy = vi.spyOn((runner as any).timers, "disposeMatch");
      const ownershipMock = (runner as any).ownership;

      // Case 1: persist returns RETRY while node still owns lease → rollback bot, keep round timer alive.
      vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce(
        "RETRY",
      );
      vi.spyOn(ownershipMock, "assertOwnership").mockResolvedValueOnce(true);

      const resWhileOwned = await (runner as any).persistBotMutationOrRollback(
        "match-1",
        "p1",
        "bot submission callback",
        stateMachine,
        () =>
          stateMachine.submitAnswer(
            "p1",
            "A",
            round.startedAt + 500,
            "bot-sub-1",
          ),
      );

      expect(resWhileOwned).toBeNull();
      expect(stateMachine.getCurrentRound()?.answers.has("p1")).toBe(false);
      expect(disposeSpy).not.toHaveBeenCalled();
      expect((runner as any).timers.hasTimers("match-1")).toBe(true);

      // Case 2: persist returns RETRY and ownership is lost → rollback and dispose timers.
      vi.mocked(matchService.persistStateMachine).mockResolvedValueOnce(
        "RETRY",
      );
      vi.spyOn(ownershipMock, "assertOwnership").mockResolvedValueOnce(false);

      const resWhenLost = await (runner as any).persistBotMutationOrRollback(
        "match-1",
        "p1",
        "bot submission callback",
        stateMachine,
        () =>
          stateMachine.submitAnswer(
            "p1",
            "A",
            round.startedAt + 600,
            "bot-sub-2",
          ),
      );

      expect(resWhenLost).toBeNull();
      expect(disposeSpy).toHaveBeenCalledWith("match-1");
    });

    it("resumeMatchLoop FINISHED calls finishMatch with returnNullOnClaimMiss=true and emits MATCH_FINISHED only when claimed", async () => {
      const emit = vi.fn();
      const server = { to: vi.fn(() => ({ emit })) } as unknown as Server;

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);
      stateMachine.transition(MatchStatus.FINISHED);
      stateMachine.finishMatch();
      const canonicalFinished = stateMachine.serialize();
      const finishedSmClaimed =
        MatchStateMachine.deserialize(canonicalFinished);
      const expectedWinnerId = finishedSmClaimed.getState().winnerId ?? null;

      vi.mocked(matchService.finishMatch).mockResolvedValueOnce({
        id: "match-1",
        winnerId: expectedWinnerId,
      } as never);

      await runner.resumeMatchLoop(
        "match-1",
        finishedSmClaimed,
        "room-1",
        server,
      );

      expect(matchService.finishMatch).toHaveBeenCalledWith(
        "match-1",
        expectedWinnerId,
        "room-1",
        false,
        true,
        expect.any(Function),
      );
      expect(emit).toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.objectContaining({
          matchId: "match-1",
          winnerId: expectedWinnerId,
        }),
      );

      // Claim miss: finishMatch returns null -> must NOT emit MATCH_FINISHED.
      emit.mockClear();
      vi.mocked(matchService.finishMatch).mockResolvedValueOnce(null as never);
      const finishedSmMiss = MatchStateMachine.deserialize(canonicalFinished);

      await runner.resumeMatchLoop("match-1", finishedSmMiss, "room-1", server);

      expect(emit).not.toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.anything(),
      );
    });

    it("finalizePersistedMatch skips duplicate MATCH_FINISHED when finishMatch returns null (claim miss)", async () => {
      const emit = vi.fn();
      const server = { to: vi.fn(() => ({ emit })) } as unknown as Server;

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);
      vi.mocked(matchService.getStateMachine).mockResolvedValue(stateMachine);
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("APPLIED");
      vi.mocked(matchService.finishMatch).mockResolvedValueOnce(null as never);

      await (runner as any).finishMatchLoop("match-1", "room-1", server);

      expect(matchService.finishMatch).toHaveBeenCalledWith(
        "match-1",
        expect.anything(),
        "room-1",
        false,
        true,
        expect.any(Function),
      );
      expect(emit).not.toHaveBeenCalledWith(
        ServerEvent.MATCH_FINISHED,
        expect.anything(),
      );
    });

    it("finalizePersistedMatch emits MATCH_FINISHED once inside onClaimCommitted before finishMatch cleanup settles", async () => {
      const order: string[] = [];
      const emit = vi.fn((event: string) => {
        if (event === ServerEvent.MATCH_FINISHED) {
          order.push("emit");
        }
      });
      const server = { to: vi.fn(() => ({ emit })) } as unknown as Server;

      stateMachine.transition(MatchStatus.COUNTDOWN);
      stateMachine.transition(MatchStatus.ROUND_ACTIVE);
      stateMachine.transition(MatchStatus.ROUND_EVALUATING);
      stateMachine.transition(MatchStatus.ROUND_RESULT);
      vi.mocked(matchService.getStateMachine).mockResolvedValue(stateMachine);
      vi.mocked(matchService.persistStateMachine).mockResolvedValue("APPLIED");
      let resolveFinish!: () => void;
      vi.mocked(matchService.finishMatch).mockImplementationOnce(
        async (
          id,
          winnerId,
          _roomId,
          _isAdmin,
          _returnNull,
          onClaimCommitted,
        ) => {
          onClaimCommitted?.({
            id,
            winnerId,
            endedAt: new Date(1700000000000),
          });
          await new Promise<void>((resolve) => {
            resolveFinish = () => {
              order.push("finishResolved");
              resolve();
            };
          });
          return { id, winnerId, endedAt: new Date(1700000000000) } as never;
        },
      );

      const finishTask = (runner as any).finishMatchLoop(
        "match-1",
        "room-1",
        server,
      );
      await vi.waitFor(() => expect(order).toEqual(["emit"]));
      resolveFinish();
      await finishTask;

      expect(order).toEqual(["emit", "finishResolved"]);
      expect(emit).toHaveBeenCalledTimes(1);
    });

    it("schedulePhaseRetry skips eviction and handoff on retry exhaustion when finish is in flight", () => {
      const runtimeGen = (runner as any).timers.beginRuntime("match-1");
      (runner as any).timers.beginFinish("match-1");
      try {
        const handoffSpy = vi.spyOn(
          (runner as any).ownership,
          "handoffForRecovery",
        );
        const evictSpy = vi.spyOn(matchService, "evictStateMachine");

        (runner as any).schedulePhaseRetry(
          "match-1",
          runtimeGen,
          "countdownTimerCallback",
          () => async () => undefined,
          3,
        );

        expect(handoffSpy).not.toHaveBeenCalled();
        expect(evictSpy).not.toHaveBeenCalled();
        expect((runner as any).timers.getRuntimeGeneration("match-1")).toBe(
          runtimeGen,
        );
      } finally {
        (runner as any).timers.endFinish("match-1");
      }
    });

    it("schedulePhaseRetry skips arming retry timer for attempts below max when finish is in flight", () => {
      const runtimeGen = (runner as any).timers.beginRuntime("match-1");
      (runner as any).timers.beginFinish("match-1");
      try {
        const armSpy = vi.spyOn(runner as any, "armPhaseTimer");

        (runner as any).schedulePhaseRetry(
          "match-1",
          runtimeGen,
          "roundEndTimerCallback",
          () => async () => undefined,
          0,
        );

        expect(armSpy).not.toHaveBeenCalled();
      } finally {
        (runner as any).timers.endFinish("match-1");
      }
    });

    it("phase timer catch swallows assertOwnership errors instead of throwing unhandled rejections", async () => {
      const runtimeGen = (runner as any).timers.beginRuntime("match-1");
      vi.mocked(matchService.getStateMachine).mockRejectedValueOnce(
        new Error("DB blip"),
      );
      vi.spyOn(
        (runner as any).ownership,
        "assertOwnership",
      ).mockRejectedValueOnce(new Error("Redis down"));
      const scheduleSpy = vi.spyOn(runner as any, "schedulePhaseRetry");

      const cb = (runner as any).countdownTimerCallback(
        "match-1",
        "room-1",
        mockServer,
        0,
        runtimeGen,
      );

      await expect(cb()).resolves.toBeUndefined();
      expect(scheduleSpy).not.toHaveBeenCalled();
    });

    it("schedulePhaseRetry still retries for a newer runtime generation when an older runtime finish is still in flight", () => {
      const genA = (runner as any).timers.beginRuntime("match-1");
      (runner as any).timers.beginFinish("match-1", genA);
      const genB = (runner as any).timers.beginRuntime("match-1");
      try {
        const armSpy = vi.spyOn(runner as any, "armPhaseTimer");

        (runner as any).schedulePhaseRetry(
          "match-1",
          genB,
          "roundEndTimerCallback",
          () => async () => undefined,
          0,
        );

        expect(armSpy).toHaveBeenCalledTimes(1);
      } finally {
        (runner as any).timers.endFinish("match-1", genA);
      }
    });

    it("checkMatchEnd and countdownTimerCallback still invoke finishMatchLoop handoff when stateMachine is missing while pending finalize", async () => {
      const genA = (runner as any).timers.beginRuntime("match-1");
      const deregisterSpy = vi.fn();
      (runner as any).deregisterCommandConsumer = deregisterSpy;
      const handoffSpy = vi
        .spyOn((runner as any).ownership, "handoffForRecovery")
        .mockResolvedValue(undefined);
      vi.mocked(matchService.getStateMachine).mockResolvedValue(undefined);

      // Case 1: checkMatchEnd
      (runner as any).timers.markPendingFinalize("match-1", genA);
      await (runner as any).checkMatchEnd("match-1", "room-1", mockServer);

      expect((runner as any).timers.isPendingFinalize("match-1", genA)).toBe(
        false,
      );
      expect(deregisterSpy).toHaveBeenCalledTimes(1);
      expect(handoffSpy).toHaveBeenCalledTimes(1);
      expect(handoffSpy).toHaveBeenCalledWith("match-1");

      // Case 2: countdownTimerCallback
      const genB = (runner as any).timers.beginRuntime("match-1");
      (runner as any).timers.markPendingFinalize("match-1", genB);
      const cb = (runner as any).countdownTimerCallback(
        "match-1",
        "room-1",
        mockServer,
        0,
        genB,
      );
      await cb();

      expect((runner as any).timers.isPendingFinalize("match-1", genB)).toBe(
        false,
      );
      expect(deregisterSpy).toHaveBeenCalledTimes(2);
      expect(handoffSpy).toHaveBeenCalledTimes(2);
    });
  });
});
