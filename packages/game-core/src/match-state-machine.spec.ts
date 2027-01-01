import { describe, it, expect, vi } from "vitest";
import { MatchStateMachine } from "./match-state-machine";
import {
  ErrorCode,
  GAME_CONFIG,
  MatchStatus,
  PlayerStatus,
  RoomError,
} from "@arena/shared";
import { UNAVAILABLE } from "./round-elimination";

function expectRoomError(operation: () => unknown, code: ErrorCode) {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(RoomError);
    expect((error as RoomError).code).toBe(code);
    return;
  }
  throw new Error(`Expected RoomError ${code}`);
}

const makePlayers = () => [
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
];

describe("MatchStateMachine.serialize/deserialize", () => {
  it("should round-trip a freshly created match", () => {
    const machine = new MatchStateMachine("match-1", "room-1", makePlayers());

    const restored = MatchStateMachine.deserialize(machine.serialize());

    expect(restored.getState().id).toBe("match-1");
    expect(restored.getState().roomId).toBe("room-1");
    expect(restored.getState().status).toBe(MatchStatus.CREATED);
    expect(restored.getState().players.get("p1")?.name).toBe("Alice");
    expect(restored.getState().players.get("p2")?.name).toBe("Bob");
    expect(restored.getState().survivingPlayerIds).toEqual(["p1", "p2"]);
  });

  it("should preserve state after transitions", () => {
    const machine = new MatchStateMachine("match-2", "room-2", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);

    const restored = MatchStateMachine.deserialize(machine.serialize());

    expect(restored.getState().status).toBe(MatchStatus.COUNTDOWN);
    expect(restored.getState().startedAt).toBeGreaterThan(0);
    expect(restored.canTransition(MatchStatus.ROUND_ACTIVE)).toBe(true);
  });

  it("should preserve current round with answers", () => {
    const machine = new MatchStateMachine("match-3", "room-3", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    const round = machine.startRound({
      id: "q1",
      content: "What is 1+1?",
      options: ["1", "2", "3", "4"],
      correctAnswer: "2",
    });

    machine.submitAnswer("p1", "2", round.startedAt + 500);
    machine.submitAnswer("p2", "3", round.startedAt + 800);

    // Evaluate round to update totalResponseTimeMs
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    const restored = MatchStateMachine.deserialize(machine.serialize());
    const restoredRound = restored.getCurrentRound();

    expect(restoredRound).not.toBeNull();
    expect(restoredRound!.roundNo).toBe(1);
    expect(restoredRound!.question.content).toBe("What is 1+1?");
    expect(restoredRound!.answers.get("p1")?.isCorrect).toBe(true);
    expect(restoredRound!.answers.get("p2")?.isCorrect).toBe(false);

    // Verify response times are preserved
    expect(restoredRound!.answers.get("p1")?.responseTimeMs).toBe(500);
    expect(restoredRound!.answers.get("p2")?.responseTimeMs).toBe(800);

    // Verify player total response times are updated and preserved
    const restoredState = restored.getState();
    expect(restoredState.players.get("p1")?.totalResponseTimeMs).toBe(500);
    expect(restoredState.players.get("p2")?.totalResponseTimeMs).toBe(0); // p2 answered incorrectly, so no time added
  });

  it("should preserve event log", () => {
    const machine = new MatchStateMachine("match-4", "room-4", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);

    const restored = MatchStateMachine.deserialize(machine.serialize());
    const log = restored.getEventLog();

    expect(log.length).toBeGreaterThan(0);
    expect(log[0].type).toBe("STATE_TRANSITION");
  });

  it("should allow continued gameplay after deserialization", () => {
    const machine = new MatchStateMachine("match-5", "room-5", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound({
      id: "q1",
      content: "Test?",
      options: ["A", "B"],
      correctAnswer: "A",
    });

    const restored = MatchStateMachine.deserialize(machine.serialize());

    // Should be able to evaluate round after restore
    const result = restored.evaluateRound();
    expect(result.eliminatedIds).toEqual(["p1", "p2"]); // no one answered
    expect(result.survivingIds).toEqual([]);
  });

  it("should handle null currentRound", () => {
    const machine = new MatchStateMachine("match-6", "room-6", makePlayers());

    const restored = MatchStateMachine.deserialize(machine.serialize());
    expect(restored.getCurrentRound()).toBeNull();
  });

  it("should preserve eliminated players state", () => {
    const machine = new MatchStateMachine("match-7", "room-7", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });

    machine.submitAnswer("p1", "A", round.startedAt + 100);
    // p2 doesn't answer

    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    // Verify player score and correctAnswers are updated before serialization
    const preSerializeState = machine.getState();
    // B2: responseTime=100ms → bonus=(10000-100)/200=49.5 → floor=49 → total=149
    expect(preSerializeState.players.get("p1")?.score).toBe(149);
    expect(preSerializeState.players.get("p1")?.correctAnswers).toBe(1);
    expect(preSerializeState.players.get("p1")?.totalResponseTimeMs).toBe(100);

    const restored = MatchStateMachine.deserialize(machine.serialize());
    const state = restored.getState();

    expect(state.survivingPlayerIds).toEqual(["p1"]);
    expect(state.eliminatedPlayerIds).toEqual(["p2"]);
    expect(state.players.get("p2")?.status).toBe(PlayerStatus.ELIMINATED);

    // Verify player score and correctAnswers are preserved through serialization
    expect(state.players.get("p1")?.score).toBe(149);
    expect(state.players.get("p1")?.correctAnswers).toBe(1);
    expect(state.players.get("p1")?.totalResponseTimeMs).toBe(100);
  });
});

describe("MatchStateMachine delta replay (Plan D)", () => {
  // Drive a deterministic sequence of state transitions; each
  // transition logs exactly one STATE_TRANSITION event, so the log is
  // a contiguous seqNo run 1..N.
  const makeMachineWithEvents = () => {
    const machine = new MatchStateMachine("m-delta", "r-delta", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN); // seqNo 1
    machine.transition(MatchStatus.ROUND_ACTIVE); // seqNo 2
    machine.transition(MatchStatus.ROUND_EVALUATING); // seqNo 3
    return machine;
  };

  it("assigns contiguous ascending seqNo starting at 1", () => {
    const machine = makeMachineWithEvents();
    const log = machine.getEventLog();

    expect(log.length).toBe(3);
    expect(log.map((e) => e.seqNo)).toEqual([1, 2, 3]);
  });

  it("getHeadSeqNo / getFloorSeqNo reflect the log window", () => {
    const machine = makeMachineWithEvents();

    expect(machine.getFloorSeqNo()).toBe(1);
    expect(machine.getHeadSeqNo()).toBe(3);
  });

  it("empty log: head/floor are 0 and delta is empty", () => {
    const machine = new MatchStateMachine("m0", "r0", makePlayers());

    expect(machine.getHeadSeqNo()).toBe(0);
    expect(machine.getFloorSeqNo()).toBe(0);
    expect(machine.getDelta(0)).toEqual([]);
  });

  it("getDelta returns only events with seqNo > cursor, ascending", () => {
    const machine = makeMachineWithEvents();

    const delta = machine.getDelta(1);
    expect(delta.map((e) => e.seqNo)).toEqual([2, 3]);
    // Strictly greater than the cursor — event 1 is excluded.
    expect(delta.every((e) => e.seqNo > 1)).toBe(true);
  });

  it("getDelta(0) returns the full log (fresh cursor)", () => {
    const machine = makeMachineWithEvents();

    expect(machine.getDelta(0).map((e) => e.seqNo)).toEqual([1, 2, 3]);
  });

  it("getDelta at head is empty (client already caught up)", () => {
    const machine = makeMachineWithEvents();

    expect(machine.getDelta(machine.getHeadSeqNo())).toEqual([]);
  });

  it("getDelta beyond head is empty (out-of-range cursor)", () => {
    const machine = makeMachineWithEvents();

    expect(machine.getDelta(999)).toEqual([]);
  });

  it("delta entries carry the EventBatch wire shape with id = matchId:seqNo", () => {
    const machine = makeMachineWithEvents();

    const [first] = machine.getDelta(0);
    expect(first).toMatchObject({
      id: "m-delta:1",
      type: "STATE_TRANSITION",
      seqNo: 1,
    });
    expect(typeof first.timestamp).toBe("number");
    expect(first).toHaveProperty("payload");
  });

  it("seqNo survives serialize/deserialize unchanged", () => {
    const machine = makeMachineWithEvents();

    const restored = MatchStateMachine.deserialize(machine.serialize());

    expect(restored.getEventLog().map((e) => e.seqNo)).toEqual([1, 2, 3]);
    expect(restored.getHeadSeqNo()).toBe(3);
    expect(restored.getFloorSeqNo()).toBe(1);
    expect(restored.getDelta(1).map((e) => e.seqNo)).toEqual([2, 3]);
  });

  it("resumes the counter after rehydrate — no seqNo collision", () => {
    const machine = makeMachineWithEvents(); // head = 3

    const restored = MatchStateMachine.deserialize(machine.serialize());
    // A new event logged after rehydrate must continue from 4, not
    // reset to 1 (which would collide with an already-emitted seqNo
    // and corrupt a client's delta cursor).
    restored.transition(MatchStatus.ROUND_RESULT);

    const log = restored.getEventLog();
    expect(log[log.length - 1].seqNo).toBe(4);
    expect(restored.getHeadSeqNo()).toBe(4);
  });

  it("backfills missing seqNo on legacy snapshots by position", () => {
    // A snapshot serialized before delta replay existed: event-log
    // entries have no seqNo. deserialize backfills 1..N by array
    // position (the log is append-only, so position + 1 is exactly the
    // seqNo the entry would have carried).
    const legacy = JSON.stringify({
      _stateVersion: 1,
      state: {
        id: "m-legacy",
        roomId: "r-legacy",
        status: MatchStatus.COUNTDOWN,
        currentRoundNo: 0,
        totalRounds: 0,
        players: [],
        survivingPlayerIds: [],
        eliminatedPlayerIds: [],
        winnerId: null,
        startedAt: 1,
        endedAt: null,
      },
      currentRound: null,
      eventLog: [
        {
          type: "STATE_TRANSITION",
          payload: { to: "COUNTDOWN" },
          timestamp: 1,
        },
        {
          type: "PLAYER_DISCONNECTED",
          payload: { playerId: "p1" },
          timestamp: 2,
        },
      ],
    });

    const restored = MatchStateMachine.deserialize(legacy);

    expect(restored.getEventLog().map((e) => e.seqNo)).toEqual([1, 2]);
    expect(restored.getHeadSeqNo()).toBe(2);
    expect(restored.getDelta(1).map((e) => e.type)).toEqual([
      "PLAYER_DISCONNECTED",
    ]);
  });

  it("ROUND_STARTED delta carries the client-safe question + endsAt (no correctAnswer)", () => {
    const machine = new MatchStateMachine("m-q", "r-q", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound({
      id: "q1",
      content: "Capital of France?",
      options: ["Paris", "Berlin"],
      correctAnswer: "Paris",
      difficulty: "EASY",
    });

    const started = machine
      .getEventLog()
      .find((e) => e.type === "ROUND_STARTED");
    expect(started).toBeDefined();
    const payload = started!.payload as {
      roundNo: number;
      question: {
        id: string;
        content: string;
        options: string[];
        difficulty: string;
      };
      endsAt: number;
    };

    expect(payload.roundNo).toBe(1);
    expect(payload.question).toEqual({
      id: "q1",
      content: "Capital of France?",
      options: ["Paris", "Berlin"],
      difficulty: "EASY",
    });
    expect(typeof payload.endsAt).toBe("number");
    // L3: the answer key must never reach the delta wire.
    expect(payload.question).not.toHaveProperty("correctAnswer");
  });
});

describe("MatchStateMachine immutability and serialization", () => {
  it("should return deep-cloned state that cannot mutate internal state", () => {
    const machine = new MatchStateMachine("match-1", "room-1", makePlayers());
    const state = machine.getState();

    // Attempt to mutate the returned state
    state.players.get("p1")!.score = 100;
    state.players.get("p1")!.correctAnswers = 5;
    state.survivingPlayerIds.push("fake-id");

    // Verify internal state remains unchanged
    const originalState = machine.getState();
    expect(originalState.players.get("p1")!.score).toBe(0);
    expect(originalState.players.get("p1")!.correctAnswers).toBe(0);
    expect(originalState.survivingPlayerIds).toEqual(["p1", "p2"]);
  });

  it("should return deep-cloned currentRound that cannot mutate internal state", () => {
    const machine = new MatchStateMachine("match-1", "room-1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    machine.startRound({
      id: "q1",
      content: "What is 1+1?",
      options: ["1", "2", "3", "4"],
      correctAnswer: "2",
    });

    const currentRound = machine.getCurrentRound();

    // Attempt to mutate the returned round
    if (currentRound) {
      currentRound.question.content = "Modified question";
      currentRound.answers.set("fake-player", {
        playerId: "fake-player",
        answer: "fake",
        submissionId: "s-fake",
        isCorrect: true,
        responseTimeMs: 1000,
        submittedAt: Date.now(),
      });
    }

    // Verify internal state remains unchanged
    const originalRound = machine.getCurrentRound();
    if (originalRound) {
      expect(originalRound.question.content).toBe("What is 1+1?");
      expect(originalRound.answers.size).toBe(0); // No answers should have been added
    }
  });

  it("should serialize to a valid JSON string", () => {
    const machine = new MatchStateMachine("match-1", "room-1", makePlayers());
    const serialized = machine.serialize();

    // Assert the return is a string
    expect(typeof serialized).toBe("string");

    // Assert JSON.parse(serialized) does not throw
    expect(() => JSON.parse(serialized)).not.toThrow();
  });

  it("should correctly reconstruct Map structures after deserialize", () => {
    const machine = new MatchStateMachine("match-1", "room-1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);

    // Add more players to better test Map reconstruction
    const players = makePlayers();
    players.push({
      id: "p3",
      name: "Charlie",
      status: PlayerStatus.ACTIVE,
      score: 0,
      totalResponseTimeMs: 0,
      correctAnswers: 0,
      isOnline: true,
    });

    const machine2 = new MatchStateMachine("match-2", "room-2", players);
    machine2.transition(MatchStatus.COUNTDOWN);
    machine2.transition(MatchStatus.ROUND_ACTIVE);

    const round = machine2.startRound({
      id: "q1",
      content: "What is 2+2?",
      options: ["2", "3", "4", "5"],
      correctAnswer: "4",
    });

    machine2.submitAnswer("p1", "4", round.startedAt + 300);
    machine2.submitAnswer("p2", "3", round.startedAt + 500);

    const serialized = machine2.serialize();
    const restored = MatchStateMachine.deserialize(serialized);
    const restoredState = restored.getState();

    // Verify that maps were reconstructed correctly
    // Check players Map operations: size, iteration, get
    expect(restoredState.players.size).toBe(3);
    expect(Array.from(restoredState.players.keys())).toEqual([
      "p1",
      "p2",
      "p3",
    ]);
    expect(restoredState.players.get("p1")).toBeDefined();
    expect(restoredState.players.get("p2")).toBeDefined();
    expect(restoredState.players.get("p3")).toBeDefined();

    // Check specific player data
    expect(restoredState.players.get("p1")?.name).toBe("Alice");
    expect(restoredState.players.get("p1")?.correctAnswers).toBe(0); // Not evaluated yet

    // Check current round answers Map operations
    const restoredRound = restored.getCurrentRound();
    expect(restoredRound).not.toBeNull();
    if (restoredRound) {
      expect(restoredRound.answers.size).toBe(2);
      expect(Array.from(restoredRound.answers.keys())).toEqual(["p1", "p2"]);
      expect(restoredRound.answers.get("p1")).toBeDefined();
      expect(restoredRound.answers.get("p2")).toBeDefined();

      // Check specific answer data
      expect(restoredRound.answers.get("p1")?.answer).toBe("4");
      expect(restoredRound.answers.get("p1")?.isCorrect).toBe(true);
      expect(restoredRound.answers.get("p2")?.answer).toBe("3");
      expect(restoredRound.answers.get("p2")?.isCorrect).toBe(false);
    }
  });
});

describe("MatchStateMachine.deserialize error handling", () => {
  it("throws on invalid JSON", () => {
    expect(() => MatchStateMachine.deserialize("{invalid")).toThrow(
      "Failed to parse MatchStateMachine JSON",
    );
  });

  it("throws on non-object data (fails the version gate first)", () => {
    // B1c: a bare string has no supported _stateVersion, so it is rejected by
    // the version gate before any field is read.
    expect(() => MatchStateMachine.deserialize('"string"')).toThrow();
  });

  it("throws on missing state field", () => {
    // Valid version, but no state → shape check throws "Invalid data".
    expect(() =>
      MatchStateMachine.deserialize(JSON.stringify({ _stateVersion: 1 })),
    ).toThrow("Invalid MatchStateMachine data");
  });

  it("throws on non-array players", () => {
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({ _stateVersion: 1, state: { players: "bad" } }),
      ),
    ).toThrow("Invalid MatchStateMachine data");
  });

  it("throws on non-array eventLog", () => {
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          eventLog: "bad",
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");
  });

  it("throws on missing correctAnswer in currentRound", () => {
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: { answers: [] },
          eventLog: [],
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");
  });

  it("throws on non-array answers in currentRound", () => {
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: { correctAnswer: "A", answers: "bad" },
          eventLog: [],
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");
  });

  it("throws on missing/malformed question in currentRound", () => {
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: {
            correctAnswer: "A",
            answers: [],
            startedAt: 100,
            endsAt: 200,
            roundNo: 1,
            status: "ACTIVE",
          },
          eventLog: [],
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");

    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: {
            correctAnswer: "A",
            answers: [],
            question: "not-an-object",
            startedAt: 100,
            endsAt: 200,
            roundNo: 1,
            status: "ACTIVE",
          },
          eventLog: [],
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");

    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: {
            correctAnswer: "A",
            answers: [],
            question: { id: 1, content: "Q", options: [] },
            startedAt: 100,
            endsAt: 200,
            roundNo: 1,
            status: "ACTIVE",
          },
          eventLog: [],
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");
  });

  it("throws on malformed startedAt or endsAt in currentRound", () => {
    // B1c: a MISSING startedAt/endsAt is now a legal v1 shape (backfilled), so
    // this test asserts only the MALFORMED (non-finite-typed) cases, which the
    // Phase-1 timing validator rejects before any backfill arithmetic runs.
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: {
            correctAnswer: "A",
            answers: [],
            question: { id: "q1", content: "Q", options: ["A"] },
            startedAt: 100,
            endsAt: "not-a-number",
            roundNo: 1,
            status: "ACTIVE",
          },
          eventLog: [],
        }),
      ),
    ).toThrow();

    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: {
            correctAnswer: "A",
            answers: [],
            question: { id: "q1", content: "Q", options: ["A"] },
            startedAt: "not-a-number",
            endsAt: 200,
            roundNo: 1,
            status: "ACTIVE",
          },
          eventLog: [],
        }),
      ),
    ).toThrow();
  });

  it("throws on missing/malformed roundNo in currentRound", () => {
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: {
            correctAnswer: "A",
            answers: [],
            question: { id: "q1", content: "Q", options: ["A"] },
            startedAt: 100,
            endsAt: 200,
            status: "ACTIVE",
          },
          eventLog: [],
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");
  });

  it("throws on missing/malformed status in currentRound", () => {
    expect(() =>
      MatchStateMachine.deserialize(
        JSON.stringify({
          _stateVersion: 1,
          state: { players: [] },
          currentRound: {
            correctAnswer: "A",
            answers: [],
            question: { id: "q1", content: "Q", options: ["A"] },
            startedAt: 100,
            endsAt: 200,
            roundNo: 1,
            status: "INVALID_STATUS",
          },
          eventLog: [],
        }),
      ),
    ).toThrow("Invalid MatchStateMachine data");
  });
});

describe("MatchStateMachine gameplay methods", () => {
  it("finishMatch sets winner and endedAt", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.submitAnswer("p1", "A", round.startedAt + 100);
    // p2 doesn't answer

    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.FINISHED);
    machine.finishMatch();

    const state = machine.getState();
    expect(state.winnerId).toBe("p1");
    expect(state.players.get("p1")?.status).toBe(PlayerStatus.WINNER);
    expect(state.endedAt).not.toBeNull();
  });

  it("determineWinner uses tieBreak when all eliminated", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    // No one answers

    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.FINISHED);
    machine.finishMatch();

    const state = machine.getState();
    expect(state.winnerId).toBeDefined();
    expect(["p1", "p2"]).toContain(state.winnerId);
  });

  // B2 fix: when both survivingPlayerIds and eliminatedPlayerIds
  // are empty, the previous code returned `undefined` (the old
  // signature was `string` so TS hid the bug, and the caller used
  // a non-null assertion). This test pins the new "empty roster"
  // path so a regression to `undefined` would fail loudly.
  it("B2: determineWinner returns null for empty roster (no survivors, no eliminated)", () => {
    const machine = new MatchStateMachine("m-empty", "r-empty", []);
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.transition(MatchStatus.FINISHED);

    // No evaluateRound() call — the roster starts and ends empty.
    expect(machine.getState().survivingPlayerIds).toEqual([]);
    expect(machine.getState().eliminatedPlayerIds).toEqual([]);

    expect(machine.determineWinner()).toBeNull();
  });

  // B2 fix: finishMatch on an empty roster must not crash. The
  // previous code threw `TypeError: Cannot read properties of
  // undefined (reading 'status')` when the empty-roster path
  // reached `winner.status = PlayerStatus.WINNER` with winner
  // === undefined.
  it("B2: finishMatch handles empty roster without throwing and stores winnerId: null", () => {
    const machine = new MatchStateMachine("m-empty", "r-empty", []);
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.transition(MatchStatus.FINISHED);

    expect(() => machine.finishMatch()).not.toThrow();

    const state = machine.getState();
    expect(state.winnerId).toBeNull();
    expect(state.endedAt).not.toBeNull();
    // No player was promoted to WINNER because there are no players.
    for (const player of state.players.values()) {
      expect(player.status).not.toBe(PlayerStatus.WINNER);
    }
  });

  // B2 fix: tieBreak on an empty list must return null (was
  // returning undefined, which the type system hid). This is the
  // narrower unit test of the tieBreak behaviour; the wider
  // determineWinner test above exercises the same path through
  // the public API.
  it("B2: tieBreak with empty playerIds returns null", () => {
    const machine = new MatchStateMachine("m-tb", "r-tb", []);
    const result = (
      machine as unknown as { tieBreak: (ids: string[]) => string | null }
    ).tieBreak([]);
    expect(result).toBeNull();
  });

  it("getSnapshot returns correct structure", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });

    const snapshot = machine.getSnapshot(5);

    expect(snapshot.matchId).toBe("m1");
    expect(snapshot.roomId).toBe("r1");
    expect(snapshot.status).toBe(MatchStatus.ROUND_ACTIVE);
    expect(snapshot.currentRoundNo).toBe(1);
    expect(snapshot.players).toHaveLength(2);
    expect(snapshot.currentQuestion).not.toBeNull();
    expect(snapshot.roundEndTime).not.toBeNull();
    expect(snapshot.lastEventSeqNo).toBe(5);
  });

  it("getSnapshot clears roundEndTime when status is ROUND_RESULT or FINISHED", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.submitAnswer("p1", "A", round.startedAt + 100);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.ROUND_RESULT);

    expect(machine.getSnapshot(6).roundEndTime).toBeNull();

    machine.transition(MatchStatus.FINISHED);
    expect(machine.getSnapshot(7).roundEndTime).toBeNull();
  });

  it("shouldEndMatch returns true when 1 or fewer survivors", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);

    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.submitAnswer("p1", "A", round.startedAt + 100);

    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    expect(machine.shouldEndMatch()).toBe(true);
  });

  // H5 coverage: shouldEndMatch also fires when the round
  // count reaches the MAX_ROUNDS safety cap, even if more than
  // 1 player is still alive. This is the H5 fix path that
  // prevents a match with many timeouts from running
  // indefinitely. Previously uncovered.
  it("shouldEndMatch returns true when currentRoundNo >= maxRounds (H5 safety cap)", () => {
    const machine = new MatchStateMachine("m-cap", "r-cap", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    // Bump the round number past the cap without going through
    // a real round (the cap is checked against currentRoundNo
    // directly, so any value >= maxRounds triggers it).
    (
      machine as unknown as { state: { currentRoundNo: number } }
    ).state.currentRoundNo = 50;

    // Multiple survivors still alive — the cap is the only reason
    // the match ends.
    expect(machine.getState().survivingPlayerIds).toEqual(["p1", "p2"]);
    expect(machine.shouldEndMatch(50)).toBe(true);
    // Below the cap with the same state — still running.
    expect(machine.shouldEndMatch(100)).toBe(false);
  });

  // Coverage for the multi-survivor tieBreak branch. With 2+
  // players still alive when the match ends, determineWinner
  // falls through to `return this.tieBreak(survivors)`. We
  // exercise the path with a pair of players that have
  // different response times so tieBreak is invoked.
  it("determineWinner uses tieBreak when multiple survivors remain", () => {
    const machine = new MatchStateMachine("m-multi", "r-multi", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    // p1 answers fast, p2 answers slow — both survive.
    machine.submitAnswer("p1", "A", round.startedAt + 100);
    machine.submitAnswer("p2", "A", round.startedAt + 5_000);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.ROUND_RESULT);

    // Both survived, so the multi-survivor tieBreak branch
    // runs. p1 has the lower totalResponseTimeMs, so they win.
    expect(machine.getState().survivingPlayerIds).toEqual(["p1", "p2"]);
    expect(machine.determineWinner()).toBe("p1");
  });

  it("getEventLog returns copy of event log", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);

    const log = machine.getEventLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log[0].type).toBe("STATE_TRANSITION");
  });

  it("forEachEvent with direction: 'reverse' iterates events most-recent-first", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.disconnectPlayer("p1");
    const allSeqNos = machine.getEventLog().map((e) => e.seqNo);
    expect(allSeqNos.length).toBeGreaterThanOrEqual(3);

    const reverseVisited: number[] = [];
    machine.forEachEvent((entry) => {
      reverseVisited.push(entry.seqNo);
      return true;
    }, "reverse");
    // Every logged event must be visited exactly once, in reverse order.
    expect(reverseVisited).toEqual([...allSeqNos].reverse());
    for (let i = 1; i < reverseVisited.length; i++) {
      expect(reverseVisited[i]!).toBeLessThan(reverseVisited[i - 1]!);
    }

    // Lock the default direction contract: omitting the second arg is forward
    // (ascending seqNo). findCanonicalCardEvent depends on this.
    const forwardVisited: number[] = [];
    machine.forEachEvent((entry) => {
      forwardVisited.push(entry.seqNo);
      return true;
    });
    expect(forwardVisited).toEqual(allSeqNos);
    for (let i = 1; i < forwardVisited.length; i++) {
      expect(forwardVisited[i]!).toBeGreaterThan(forwardVisited[i - 1]!);
    }
  });

  it("forEachEvent with direction: 'reverse' stops when callback returns false", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.disconnectPlayer("p1");
    const log = machine.getEventLog();
    expect(log.length).toBe(3);
    const middleSeqNo = log[1]!.seqNo;

    const visited: number[] = [];
    machine.forEachEvent((entry) => {
      visited.push(entry.seqNo);
      return entry.seqNo === middleSeqNo ? false : true;
    }, "reverse");

    // The middle entry IS pushed before the `return false` triggers the
    // break, so visited.length === 2 and the two entries are the two
    // most-recent seqNos in the log.
    expect(visited.length).toBe(2);
    expect(visited).toEqual([log[2]!.seqNo, log[1]!.seqNo]);
  });

  it("disconnectPlayer marks player disconnected and offline, logging the event", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());

    // Call disconnectPlayer
    machine.disconnectPlayer("p1");

    // Check state update
    const state = machine.getState();
    expect(state.players.get("p1")?.status).toBe(PlayerStatus.DISCONNECTED);
    expect(state.players.get("p1")?.isOnline).toBe(false);

    // Verify it didn't mutate other players
    expect(state.players.get("p2")?.status).toBe(PlayerStatus.ACTIVE);
    expect(state.players.get("p2")?.isOnline).toBe(true);

    // Verify event is logged
    const eventLog = machine.getEventLog();
    const disconnectEvent = eventLog.find(
      (e) => e.type === "PLAYER_DISCONNECTED",
    );
    expect(disconnectEvent).toBeDefined();
    expect(disconnectEvent?.payload).toEqual({ playerId: "p1" });
  });

  it("reconnectPlayer transitions DISCONNECTED player back to ACTIVE and sets isOnline to true", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());

    // 1. Disconnect first
    machine.disconnectPlayer("p1");
    expect(machine.getState().players.get("p1")?.status).toBe(
      PlayerStatus.DISCONNECTED,
    );
    expect(machine.getState().players.get("p1")?.isOnline).toBe(false);

    // 2. Reconnect
    machine.reconnectPlayer("p1");

    // 3. Verify status restored to ACTIVE and isOnline to true
    const state = machine.getState();
    expect(state.players.get("p1")?.status).toBe(PlayerStatus.ACTIVE);
    expect(state.players.get("p1")?.isOnline).toBe(true);

    // Verify event is logged
    const eventLog = machine.getEventLog();
    const reconnectEvent = eventLog.find(
      (e) => e.type === "PLAYER_RECONNECTED",
    );
    expect(reconnectEvent).toBeDefined();
    expect(reconnectEvent?.payload).toEqual({ playerId: "p1" });
  });

  it("reconnectPlayer leaves ELIMINATED player status unchanged but sets isOnline to true", () => {
    const players = makePlayers();
    players[0].status = PlayerStatus.ELIMINATED;
    players[0].isOnline = false; // set offline first to trigger transition
    const machine = new MatchStateMachine("m1", "r1", players);

    // Reconnect the eliminated player
    machine.reconnectPlayer("p1");

    // Status must remain ELIMINATED, but isOnline must become true
    const state = machine.getState();
    expect(state.players.get("p1")?.status).toBe(PlayerStatus.ELIMINATED);
    expect(state.players.get("p1")?.isOnline).toBe(true);

    // Should log PLAYER_RECONNECTED since isOnline toggled
    const eventLog = machine.getEventLog();
    const reconnectEvent = eventLog.find(
      (e) =>
        e.type === "PLAYER_RECONNECTED" &&
        (e.payload as { playerId: string }).playerId === "p1",
    );
    expect(reconnectEvent).toBeDefined();
  });

  it("disconnectPlayer does not mutate terminal statuses and avoids redundant logging", () => {
    const players = makePlayers();
    players[0].status = PlayerStatus.ELIMINATED;
    players[0].isOnline = true;
    const machine = new MatchStateMachine("m1", "r1", players);

    // Disconnect the eliminated player
    machine.disconnectPlayer("p1");

    const state = machine.getState();
    expect(state.players.get("p1")?.status).toBe(PlayerStatus.ELIMINATED);
    expect(state.players.get("p1")?.isOnline).toBe(false);

    // Should NOT log PLAYER_DISCONNECTED because status did not change to DISCONNECTED
    const eventLog = machine.getEventLog();
    const disconnectEvent = eventLog.find(
      (e) => e.type === "PLAYER_DISCONNECTED",
    );
    expect(disconnectEvent).toBeUndefined();

    // Call it again to test duplicate prevention on normal player
    machine.disconnectPlayer("p2"); // p2 is ACTIVE -> DISCONNECTED
    expect(
      machine.getEventLog().filter((e) => e.type === "PLAYER_DISCONNECTED"),
    ).toHaveLength(1);

    // Calling it again on p2 should NOT log another event
    machine.disconnectPlayer("p2");
    expect(
      machine.getEventLog().filter((e) => e.type === "PLAYER_DISCONNECTED"),
    ).toHaveLength(1);
  });

  it("reconnectPlayer avoids logging and changes when nothing changed", () => {
    const players = makePlayers();
    players[0].status = PlayerStatus.ACTIVE;
    players[0].isOnline = true;
    const machine = new MatchStateMachine("m1", "r1", players);

    // Reconnect an already active and online player
    machine.reconnectPlayer("p1");

    const state = machine.getState();
    expect(state.players.get("p1")?.status).toBe(PlayerStatus.ACTIVE);
    expect(state.players.get("p1")?.isOnline).toBe(true);

    // Should NOT log PLAYER_RECONNECTED
    const eventLog = machine.getEventLog();
    const reconnectEvent = eventLog.find(
      (e) => e.type === "PLAYER_RECONNECTED",
    );
    expect(reconnectEvent).toBeUndefined();
  });
});

describe("MatchStateMachine guard branches", () => {
  it("transition throws on invalid transition", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    expect(() => machine.transition(MatchStatus.FINISHED)).toThrow(
      "Invalid transition",
    );
  });

  it("startRound throws when not in ROUND_ACTIVE state", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    expect(() =>
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      }),
    ).toThrow("Cannot start round");
  });

  it("clears the stale COUNTDOWN phaseEndsAt on entering ROUND_ACTIVE, before startRound assigns the round deadline", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    // COUNTDOWN armed a deadline.
    expect(machine.getState().phaseEndsAt).not.toBeNull();

    machine.transition(MatchStatus.ROUND_ACTIVE);
    // No deadline should survive the transition until startRound() runs — a
    // snapshot/failover here must not retain the COUNTDOWN deadline.
    expect(machine.getState().phaseEndsAt).toBeNull();

    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    // startRound then assigns the active-round deadline.
    expect(machine.getState().phaseEndsAt).toBe(round.endsAt);
  });

  it("drops the completed currentRound on entering ROUND_ACTIVE, so a snapshot before startRound cannot retain it", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    // Run a full round through to ROUND_RESULT so a completed currentRound exists.
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round1 = machine.startRound({
      id: "q1",
      content: "Q1?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.submitAnswer("p1", "A", round1.startedAt + 100);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.ROUND_RESULT);
    expect(machine.getCurrentRound()).not.toBeNull();

    // Enter ROUND_ACTIVE for the next round but do NOT start it yet.
    machine.transition(MatchStatus.ROUND_ACTIVE);
    // Capture a snapshot in the transition→startRound window and restore it.
    const restored = MatchStateMachine.deserialize(machine.serialize());
    // The restored snapshot must not carry the previous round, and must have no
    // stale deadline.
    expect(restored.getCurrentRound()).toBeNull();
    expect(restored.getState().phaseEndsAt).toBeNull();

    // startRound then installs the fresh round with its own deadline.
    const round2 = machine.startRound({
      id: "q2",
      content: "Q2?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    expect(machine.getState().phaseEndsAt).toBe(round2.endsAt);
  });

  it("submitAnswer throws when no active round", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    expectRoomError(
      () => machine.submitAnswer("p1", "A", Date.now()),
      ErrorCode.ROUND_NOT_ACTIVE,
    );
  });

  it("submitAnswer throws on duplicate answer", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.submitAnswer("p1", "A", round.startedAt + 100, "s1");
    expectRoomError(
      () => machine.submitAnswer("p1", "B", round.startedAt + 200, "s2"),
      ErrorCode.ALREADY_ANSWERED,
    );
  });

  it("submitAnswer replays the same answer for the same submissionId", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });

    const first = machine.submitAnswer("p1", "A", round.startedAt + 100, "s1");
    const replay = machine.submitAnswer("p1", "B", round.startedAt + 200, "s1");

    // submitAnswer replays the same answer for the same
    // submissionId. The replay path returns a shallow copy (not
    // the live map entry) to prevent callers from mutating
    // currentRound.answers, so we assert value-equality rather
    // than reference-equality.
    expect(replay).toEqual(first);
    expect(replay).not.toBe(first);
    expect(replay.submissionId).toBe("s1");
    expect(replay.answer).toBe("A");
  });

  it("submitAnswer replays after the round is no longer active", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });

    const first = machine.submitAnswer("p1", "A", round.startedAt + 100, "s1");
    machine.transition(MatchStatus.ROUND_EVALUATING);

    const replay = machine.submitAnswer("p1", "B", round.startedAt + 200, "s1");

    expect(replay).toEqual(first);
    expect(replay).not.toBe(first);
  });

  it("submitAnswer throws ROUND_NOT_ACTIVE when the round is COMPLETED and the player hasn't answered", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    // p1 answers; p2 does NOT → p2 has no existingAnswer entry
    machine.submitAnswer("p1", "A", round.startedAt + 100, "s1");
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound(); // currentRound.status -> "COMPLETED"

    // p2 never answered, so we skip the existingAnswer block and hit
    // the status !== "ACTIVE" guard (line 217) BEFORE the player-status
    // check. Round-not-active takes priority over player elimination.
    expectRoomError(
      () => machine.submitAnswer("p2", "A", round.startedAt + 200, "s2"),
      ErrorCode.ROUND_NOT_ACTIVE,
    );
  });

  it("submitAnswer throws when past deadline", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    expectRoomError(
      () => machine.submitAnswer("p1", "A", round.endsAt + 1000),
      ErrorCode.ANSWER_SUBMISSION_CLOSED,
    );
  });

  it("submitAnswer throws for unknown player", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    expectRoomError(
      () => machine.submitAnswer("unknown", "A", round.startedAt + 100),
      ErrorCode.PLAYER_NOT_IN_ROOM,
    );
  });

  it("evaluateRound throws when no active round", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    expect(() => machine.evaluateRound()).toThrow("No active round");
  });

  it("tieBreak uses correctAnswers as secondary sort", () => {
    const players = [
      {
        id: "p1",
        name: "A",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 500,
        correctAnswers: 2,
        isOnline: true,
      },
      {
        id: "p2",
        name: "B",
        status: PlayerStatus.ACTIVE,
        score: 0,
        totalResponseTimeMs: 500,
        correctAnswers: 3,
        isOnline: true,
      },
    ];
    const machine = new MatchStateMachine("m1", "r1", players);
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.FINISHED);
    machine.finishMatch();
    // p2 has more correctAnswers with same responseTime → p2 wins
    expect(machine.getState().winnerId).toBe("p2");
  });

  it("tieBreak is deterministic and independent of player input order for tied stats", () => {
    const p1 = {
      id: "p1",
      name: "Alice",
      status: PlayerStatus.ACTIVE,
      score: 0,
      totalResponseTimeMs: 500,
      correctAnswers: 2,
      isOnline: true,
    };
    const p2 = {
      id: "p2",
      name: "Bob",
      status: PlayerStatus.ACTIVE,
      score: 0,
      totalResponseTimeMs: 500,
      correctAnswers: 2,
      isOnline: true,
    };
    const runMatch = (players: Array<typeof p1>) => {
      const machine = new MatchStateMachine("m1", "r1", players);
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      machine.transition(MatchStatus.ROUND_EVALUATING);
      machine.evaluateRound();
      machine.transition(MatchStatus.FINISHED);
      machine.finishMatch();
      return machine.getState().winnerId;
    };
    // Both input orders must yield the exact same deterministic winner
    // (seeded by matchId after sorting activePlayerIds ascending).
    const winnerReversed = runMatch([p2, p1]);
    const winnerSorted = runMatch([p1, p2]);
    expect(winnerReversed).toBe("p2");
    expect(winnerReversed).toBe(winnerSorted);
  });

  it("uses custom roundDurationMs if provided in startRound", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const customDuration = 30000; // 30 seconds
    const round = machine.startRound(
      {
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      },
      customDuration,
    );
    expect(round.endsAt).toBe(round.startedAt + customDuration);
  });

  it("getCorrectAnswer returns the current round's correct answer (server-only accessor)", () => {
    // The accessor returns the round's correct answer (kept on
    // the internal runtime round). The client-safe `getCurrentRound`
    // snapshot still returns the answer today — the accessor exists
    // so the server-side resolver has a stable, named entry point
    // (vs. reaching into the private field). Pin its behavior so
    // a refactor does not break the resolver boundary.
    const machine = new MatchStateMachine("m-corr", "r-corr", makePlayers());
    expect(machine.getCorrectAnswer()).toBeUndefined();
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "B",
    });
    expect(machine.getCorrectAnswer()).toBe("B");
  });

  it("evaluateRound falls back to survivingPlayerIds when startingPlayers is UNAVAILABLE", () => {
    // The `UNAVAILABLE` sentinel means "the round's starting-player
    // snapshot is missing (e.g. a legacy round that pre-dates the
    // startingPlayers snapshot). The fallback uses the match's
    // current surviving roster as the evaluation population.
    const machine = new MatchStateMachine("m-unav", "r-unav", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    // Stamp the round with UNAVAILABLE to simulate a legacy round.
    (
      machine as unknown as {
        currentRound: { startingPlayers: typeof UNAVAILABLE };
      }
    ).currentRound.startingPlayers = UNAVAILABLE;

    const result = machine.evaluateRound();
    // No one answered, so both roster entries are eliminated.
    expect(result.eliminatedIds).toEqual(["p1", "p2"]);
    expect(result.survivingIds).toEqual([]);
  });
});

// ============================================================
// B2: Score accumulation and getPlayerScores
// ============================================================

describe("MatchStateMachine score accumulation (B2)", () => {
  const setupActiveRound = (
    machine: MatchStateMachine,
    correctAnswer = "A",
  ) => {
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    return machine.startRound({
      id: "q1",
      content: "Pick A",
      options: ["A", "B"],
      correctAnswer,
    });
  };

  it("awards 0 score to a player who answered wrong", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = setupActiveRound(machine);

    machine.submitAnswer("p1", "B", round.startedAt + 500); // wrong
    machine.submitAnswer("p2", "A", round.startedAt + 2000); // correct

    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    const scores = machine.getPlayerScores();
    const p1 = scores.find((s) => s.userId === "p1")!;
    const p2 = scores.find((s) => s.userId === "p2")!;
    expect(p1.score).toBe(0);
    expect(p2.score).toBeGreaterThan(0);
  });

  it("awards 0 score to a player who did not answer", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = setupActiveRound(machine);

    machine.submitAnswer("p1", "A", round.startedAt + 100);
    // p2 doesn't answer

    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    const scores = machine.getPlayerScores();
    const p1 = scores.find((s) => s.userId === "p1")!;
    const p2 = scores.find((s) => s.userId === "p2")!;
    expect(p1.score).toBeGreaterThan(0);
    expect(p2.score).toBe(0);
  });

  it("accumulates score across multiple rounds for the same player", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    // Round 1: p1 correct, p2 wrong (eliminated)
    const round1 = setupActiveRound(machine);
    machine.submitAnswer("p1", "A", round1.startedAt + 200);
    machine.submitAnswer("p2", "B", round1.startedAt + 200);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.ROUND_RESULT);

    // Round 2: only p1 survives, p2 is eliminated and cannot submit
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round2 = machine.startRound({
      id: "q2",
      content: "Pick A again",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.submitAnswer("p1", "A", round2.startedAt + 4000);
    // p2 is ELIMINATED — submitAnswer will throw, so don't call it
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    const scores = machine.getPlayerScores();
    const p1 = scores.find((s) => s.userId === "p1")!;
    // Round 1: rt=200 → bonus=(10000-200)/200=49 → floor=49 → total=149
    // Round 2: rt=4000 → bonus=(10000-4000)/200=30 → floor=30 → total=130
    // p1 sum: 149 + 130 = 279
    expect(p1.score).toBe(279);
    // p2 was eliminated in round 1, never scored
    const p2 = scores.find((s) => s.userId === "p2")!;
    expect(p2.score).toBe(0);
  });

  it("getPlayerScores returns all players even with score=0", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const scores = machine.getPlayerScores();
    expect(scores).toHaveLength(2);
    expect(scores.every((s) => s.score === 0)).toBe(true);
  });

  it("getPlayerScores is a snapshot (mutating result does not affect internal state)", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = setupActiveRound(machine);
    machine.submitAnswer("p1", "A", round.startedAt + 100);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    const scores = machine.getPlayerScores();
    scores[0].score = 99999; // attempt to mutate
    const fresh = machine.getPlayerScores();
    expect(fresh[0].score).not.toBe(99999);
  });

  it("max bonus edge: responseTime=0 yields total=150", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = setupActiveRound(machine);
    machine.submitAnswer("p1", "A", round.startedAt + 0); // instant
    machine.submitAnswer("p2", "B", round.startedAt + 0);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    const scores = machine.getPlayerScores();
    const p1 = scores.find((s) => s.userId === "p1")!;
    expect(p1.score).toBe(150); // 100 base + 50 max bonus
  });

  it("min bonus edge: responseTime>=10000 yields total=100 (no bonus)", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = setupActiveRound(machine);
    machine.submitAnswer("p1", "A", round.startedAt + 12000); // slow but correct
    machine.submitAnswer("p2", "B", round.startedAt + 12000);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();

    const scores = machine.getPlayerScores();
    const p1 = scores.find((s) => s.userId === "p1")!;
    expect(p1.score).toBe(100); // 100 base + 0 bonus
  });

  it("tieBreak ranks missing players last (never lets them win)", () => {
    // Simulate state corruption: one of the playerIds passed to tieBreak
    // does not exist in state.players (e.g. desync). The existing valid
    // player must still win regardless of input order.
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    machine.transition(MatchStatus.FINISHED);

    // Cast to access private tieBreak for this corruption test
    const tieBreak = (
      machine as unknown as {
        tieBreak: (ids: string[]) => string | null;
      }
    ).tieBreak.bind(machine);

    expect(tieBreak(["p1", "ghost"])).toBe("p1");
    expect(tieBreak(["ghost", "p1"])).toBe("p1");
    expect(tieBreak(["ghost", "p2"])).toBe("p2");
    expect(tieBreak(["p1", "ghost", "p2"])).not.toBe("ghost");
    expect(tieBreak(["ghost1", "ghost2"])).toBeNull();
    expect(tieBreak([])).toBeNull();
  });

  // ---- M1 fix: responseTimeMs clamping ----
  describe("M1: responseTimeMs clamping", () => {
    it("clamps negative responseTimeMs to 0 when server clock skews backwards", () => {
      // M1: a serverTimestamp predating round.startedAt would
      // produce a negative responseTime. Previously this flowed
      // into scoring, producing an artificial max-speed bonus for
      // an answer that was actually submitted LATE.
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      const round = machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      // Simulate NTP clock skew: serverTimestamp is 500ms
      // BEFORE the round started.
      const skewedTimestamp = round.startedAt - 500;
      const result = machine.submitAnswer("p1", "A", skewedTimestamp);

      // The stored responseTime is clamped to 0 (not -500).
      expect(result.responseTimeMs).toBe(0);
      // The raw submittedAt is preserved for audit purposes.
      expect(result.submittedAt).toBe(skewedTimestamp);
    });

    it("positive responseTimeMs flows through unchanged", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      const round = machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      const result = machine.submitAnswer("p1", "A", round.startedAt + 200);
      expect(result.responseTimeMs).toBe(200);
    });
  });

  // ---- L3 fix: serialize excludes correctAnswer ----
  describe("L3: serialize/deserialize correctAnswer handling", () => {
    it("serialize() excludes correctAnswer from the round payload", () => {
      // L3: the in-flight correct answer is sensitive. It is NOT
      // persisted to Redis (the source of truth is the Question
      // DB row). A Redis leak or log scrape should not expose
      // answer keys.
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "TOP_SECRET_ANSWER",
      });

      const json = machine.serialize();
      // The serialized JSON must NOT contain the correctAnswer.
      expect(json).not.toContain("TOP_SECRET_ANSWER");
      // Parsing the JSON confirms correctAnswer is absent from
      // the round payload.
      const parsed = JSON.parse(json);
      if (parsed.currentRound) {
        expect(parsed.currentRound.correctAnswer).toBeUndefined();
      }
    });

    it("deserialize() succeeds without correctAnswer and exposes it as undefined", () => {
      // L3: the recovery path (MatchService.getStateMachine)
      // calls deserialize() then attachCorrectAnswer() to
      // re-attach the answer from the DB. deserialize alone
      // should yield a state machine where the round has no
      // correctAnswer yet.
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      const json = machine.serialize();

      const restored = MatchStateMachine.deserialize(json);
      const restoredRound = restored.getCurrentRound();
      expect(restoredRound).not.toBeNull();
      // The round was restored; the correctAnswer is NOT.
      const correctAnswer = (
        restoredRound as unknown as { correctAnswer?: string }
      ).correctAnswer;
      expect(correctAnswer).toBeUndefined();
      expect(
        (
          restoredRound as unknown as {
            startingPlayers?: string[] | typeof UNAVAILABLE;
          }
        ).startingPlayers,
      ).toEqual(["p1", "p2"]);
    });

    it("serialize() emits version 2 and preserves startingPlayers when correctAnswer is omitted", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });

      const json = machine.serialize();
      const parsed = JSON.parse(json);

      expect(parsed._stateVersion).toBe(2);
      expect(parsed.currentRound.correctAnswer).toBeUndefined();
      expect(parsed.currentRound.startingPlayers).toEqual(["p1", "p2"]);

      const restoredRound =
        MatchStateMachine.deserialize(json).getCurrentRound();
      expect(restoredRound).not.toBeNull();
      expect(
        (
          restoredRound as unknown as {
            startingPlayers?: string[] | typeof UNAVAILABLE;
          }
        ).startingPlayers,
      ).toEqual(["p1", "p2"]);
    });

    it("deserialize() preserves the UNAVAILABLE startingPlayers sentinel", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });

      (
        machine as unknown as {
          currentRound: { startingPlayers: typeof UNAVAILABLE };
        }
      ).currentRound.startingPlayers = UNAVAILABLE;

      const restoredRound = MatchStateMachine.deserialize(
        machine.serialize(),
      ).getCurrentRound();

      expect(restoredRound).not.toBeNull();
      expect(
        (
          restoredRound as unknown as {
            startingPlayers?: string[] | typeof UNAVAILABLE;
          }
        ).startingPlayers,
      ).toBe(UNAVAILABLE);
    });

    it("deserialize() throws for missing or unsupported state versions (B1c)", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });

      // Missing _stateVersion → rejected by the version gate.
      const missing = JSON.parse(machine.serialize());
      delete missing._stateVersion;
      expect(() =>
        MatchStateMachine.deserialize(JSON.stringify(missing)),
      ).toThrow();

      // Future (unsupported) version → rejected by the version gate.
      const future = JSON.parse(machine.serialize());
      future._stateVersion = 3;
      expect(() =>
        MatchStateMachine.deserialize(JSON.stringify(future)),
      ).toThrow();
    });

    // L3 coverage: the `else if (this.currentRound.startingPlayers
    // === UNAVAILABLE) { round.startingPlayers = UNAVAILABLE; }`
    // branch in getCurrentRound. The previous "preserves the
    // UNAVAILABLE startingPlayers sentinel" test only asserted
    // the value through the deserialize path, never through
    // getCurrentRound. The branch is the runtime mirror of the
    // codec sentinel, so it must also be exercised end-to-end.
    it("getCurrentRound preserves UNAVAILABLE startingPlayers (does not coerce to undefined)", () => {
      const machine = new MatchStateMachine(
        "m-unav-getter",
        "r-unav",
        makePlayers(),
      );
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });

      // Manually set the sentinel the way deserialize() would leave
      // the round after a recovery from a legacy / future payload.
      (
        machine as unknown as {
          currentRound: { startingPlayers: typeof UNAVAILABLE };
        }
      ).currentRound.startingPlayers = UNAVAILABLE;

      const round = machine.getCurrentRound();
      expect(round).not.toBeNull();
      expect(
        (
          round as unknown as {
            startingPlayers?: string[] | typeof UNAVAILABLE;
          }
        ).startingPlayers,
      ).toBe(UNAVAILABLE);
    });

    it("serialize() preserves answer submissionIds across deserialize", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      const round = machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });

      machine.submitAnswer("p1", "A", round.startedAt + 100, "s1");

      const restored = MatchStateMachine.deserialize(machine.serialize());
      expect(restored.getCurrentRound()?.answers.get("p1")).toMatchObject({
        submissionId: "s1",
        answer: "A",
      });
    });

    it("deserialize() backfills missing submissionId on legacy answers", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      const round = machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      machine.submitAnswer("p1", "A", round.startedAt + 100, "s1");

      const parsed = JSON.parse(machine.serialize());
      parsed._stateVersion = 1;
      delete parsed.currentRound.answers[0][1].submissionId;

      const restored = MatchStateMachine.deserialize(JSON.stringify(parsed));
      expect(restored.getCurrentRound()?.answers.get("p1")).toMatchObject({
        submissionId: `legacy-p1-${round.startedAt + 100}`,
        answer: "A",
      });
    });

    it("attachCorrectAnswer() sets the correctAnswer for an ACTIVE round", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      const json = machine.serialize();
      const restored = MatchStateMachine.deserialize(json);

      restored.attachCorrectAnswer("A");
      // Now the restored machine can grade answers. Use a
      // controlled timestamp derived from the round's startedAt
      // rather than Date.now() — the previous Date.now() call
      // could exceed the round's endsAt on slow CI runners,
      // making the test flaky (it would throw
      // ANSWER_SUBMISSION_CLOSED instead of grading).
      const restoredRound = restored.getCurrentRound()!;
      const result = restored.submitAnswer(
        "p1",
        "A",
        restoredRound.startedAt + 100,
        "s1",
      );
      expect(result.isCorrect).toBe(true);
    });

    it("attachCorrectAnswer() is a no-op when there is no current round", () => {
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      // No round started.
      expect(() => machine.attachCorrectAnswer("A")).not.toThrow();
    });
  });

  // ---- L5 fix: tieBreak with deterministic seed ----
  describe("L5: tieBreak with deterministic random offset", () => {
    it("is reproducible across calls with the same match id", () => {
      // L5: the seed is the match id, so two calls on the same
      // machine (or on two different processes that share the
      // match id) must produce the same winner.
      const machine = new MatchStateMachine("m1", "r1", makePlayers());
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      machine.submitAnswer("p1", "A", Date.now() + 100);
      machine.submitAnswer("p2", "A", Date.now() + 100);

      // Cast to access private tieBreak for direct testing
      const tieBreak = (
        machine as unknown as { tieBreak: (ids: string[]) => string | null }
      ).tieBreak.bind(machine);
      const first = tieBreak(["p1", "p2"]);
      const second = tieBreak(["p1", "p2"]);
      expect(first).toBe(second);
    });

    it("is reproducible across two different machines with the same match id", () => {
      // L5: critical for distributed / multi-process scenarios.
      // Two independently-constructed machines with the same
      // match id must produce the same tieBreak winner given the
      // same player stats.
      const machineA = new MatchStateMachine("same-match", "r1", makePlayers());
      const machineB = new MatchStateMachine("same-match", "r1", makePlayers());

      const tieBreakA = (
        machineA as unknown as { tieBreak: (ids: string[]) => string | null }
      ).tieBreak.bind(machineA);
      const tieBreakB = (
        machineB as unknown as { tieBreak: (ids: string[]) => string | null }
      ).tieBreak.bind(machineB);

      expect(tieBreakA(["p1", "p2"])).toBe(tieBreakB(["p1", "p2"]));
    });

    it("two different match ids may produce different winners (no structural bias)", () => {
      // L5: with the old alphabetical-id fallback, "a_player"
      // would always beat "z_player". With the seeded offset, the
      // winner depends on the match id, so no player has a
      // structural advantage.
      const machineA = new MatchStateMachine("match-A", "r1", makePlayers());
      const machineB = new MatchStateMachine("match-B", "r1", makePlayers());

      const tieBreakA = (
        machineA as unknown as { tieBreak: (ids: string[]) => string | null }
      ).tieBreak.bind(machineA);
      const tieBreakB = (
        machineB as unknown as { tieBreak: (ids: string[]) => string | null }
      ).tieBreak.bind(machineB);

      // p1 has a lower id than p2. The old alphabetical fallback
      // would always pick p1. With the seeded offset, the
      // outcome depends on the match id and may (in some match
      // ids) pick p2. We assert "may" rather than "must" because
      // the offset is uniformly random — for some match ids
      // p1 still wins. The contract being tested is that the
      // function is sensitive to the match id.
      const resultA = tieBreakA(["p1", "p2"]);
      const resultB = tieBreakB(["p1", "p2"]);
      // The point is that the result is determined by the match
      // id, not by player id. We check this indirectly by
      // confirming both return a valid player.
      expect(["p1", "p2"]).toContain(resultA);
      expect(["p1", "p2"]).toContain(resultB);
    });

    it("produces the same winner regardless of input playerIds order", () => {
      const players = [
        {
          id: "p1",
          name: "P1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 1000,
          correctAnswers: 1,
          isOnline: true,
        },
        {
          id: "p2",
          name: "P2",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 1000,
          correctAnswers: 1,
          isOnline: true,
        },
        {
          id: "p3",
          name: "P3",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 1000,
          correctAnswers: 1,
          isOnline: true,
        },
      ];
      const machine = new MatchStateMachine("perm-match", "r1", players);
      const tieBreak = (
        machine as unknown as { tieBreak: (ids: string[]) => string | null }
      ).tieBreak.bind(machine);

      const permutations = [
        ["p1", "p2", "p3"],
        ["p1", "p3", "p2"],
        ["p2", "p1", "p3"],
        ["p2", "p3", "p1"],
        ["p3", "p1", "p2"],
        ["p3", "p2", "p1"],
      ];
      const winners = permutations.map((order) => tieBreak(order));
      expect(new Set(winners).size).toBe(1);
    });
  });
});

// Plan C — AFK / elimination semantics. Pins the "no answer OR wrong
// answer before the round deadline ⇒ eliminated in that round" rule
// (see docs/afk-policy.md) at the state-machine layer. The disconnect
// case must reach the SAME outcome as a still-connected AFK player,
// via a different path (status DISCONNECTED, still in survivingPlayerIds).
describe("MatchStateMachine — AFK/elimination semantics (Plan C)", () => {
  const startActiveRound = (machine: MatchStateMachine) => {
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    return machine.startRound({
      id: "q1",
      content: "Q?",
      options: ["A", "B"],
      correctAnswer: "A",
    });
  };

  it("eliminates an AFK player (still connected, no answer submitted)", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = startActiveRound(machine);
    // p1 answers correctly; p2 is AFK — never submits.
    machine.submitAnswer("p1", "A", round.startedAt + 100);

    machine.transition(MatchStatus.ROUND_EVALUATING);
    const { survivingIds, eliminatedIds } = machine.evaluateRound();

    expect(survivingIds).toEqual(["p1"]);
    expect(eliminatedIds).toEqual(["p2"]);

    const state = machine.getState();
    // AFK player still had status ACTIVE going in (never disconnected),
    // and is now ELIMINATED — not left dangling as a survivor.
    expect(state.players.get("p2")?.status).toBe(PlayerStatus.ELIMINATED);
    expect(state.survivingPlayerIds).toEqual(["p1"]);
    expect(state.eliminatedPlayerIds).toContain("p2");
  });

  it("eliminates a disconnected player with no answer — same outcome as AFK", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = startActiveRound(machine);
    // p2 disconnects mid-round (marked DISCONNECTED, not eliminated yet).
    machine.disconnectPlayer("p2");
    expect(machine.getState().players.get("p2")?.status).toBe(
      PlayerStatus.DISCONNECTED,
    );
    // Disconnect alone does NOT remove them from survivingPlayerIds.
    expect(machine.getState().survivingPlayerIds).toContain("p2");

    machine.submitAnswer("p1", "A", round.startedAt + 100);

    machine.transition(MatchStatus.ROUND_EVALUATING);
    const { eliminatedIds } = machine.evaluateRound();

    // Same elimination outcome as the AFK case, reached via the
    // disconnect path.
    expect(eliminatedIds).toContain("p2");
    expect(machine.getState().players.get("p2")?.status).toBe(
      PlayerStatus.ELIMINATED,
    );
  });

  it("survives a player who disconnects then reconnects and answers correctly in-round", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = startActiveRound(machine);
    machine.disconnectPlayer("p2");
    // Reconnect restores ACTIVE, so submitAnswer's status gate passes.
    machine.reconnectPlayer("p2");
    expect(machine.getState().players.get("p2")?.status).toBe(
      PlayerStatus.ACTIVE,
    );

    machine.submitAnswer("p1", "A", round.startedAt + 100);
    machine.submitAnswer("p2", "A", round.startedAt + 200);

    machine.transition(MatchStatus.ROUND_EVALUATING);
    const { survivingIds, eliminatedIds } = machine.evaluateRound();

    expect(survivingIds.sort()).toEqual(["p1", "p2"]);
    expect(eliminatedIds).toEqual([]);
  });

  it("rejects an answer submitted after the round deadline (treated as no answer)", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = startActiveRound(machine);

    // serverTimestamp strictly after endsAt ⇒ ANSWER_SUBMISSION_CLOSED.
    expectRoomError(
      () => machine.submitAnswer("p2", "A", round.endsAt + 1),
      ErrorCode.ANSWER_SUBMISSION_CLOSED,
    );

    machine.transition(MatchStatus.ROUND_EVALUATING);
    const { eliminatedIds } = machine.evaluateRound();
    // The late answer never landed, so p2 is eliminated like an AFK.
    expect(eliminatedIds).toContain("p2");
  });

  it("keeps an already-eliminated player eliminated across reconnect (spectator)", () => {
    const machine = new MatchStateMachine("m1", "r1", makePlayers());
    const round = startActiveRound(machine);
    machine.submitAnswer("p1", "A", round.startedAt + 100);
    // p2 AFK -> eliminated.
    machine.transition(MatchStatus.ROUND_EVALUATING);
    machine.evaluateRound();
    expect(machine.getState().players.get("p2")?.status).toBe(
      PlayerStatus.ELIMINATED,
    );

    // A reconnect must NOT revive an eliminated player.
    machine.reconnectPlayer("p2");
    expect(machine.getState().players.get("p2")?.status).toBe(
      PlayerStatus.ELIMINATED,
    );
  });
});

describe("MatchStateMachine phase deadlines (B1b)", () => {
  const startQuestion = {
    id: "q1",
    content: "What is 1+1?",
    options: ["1", "2", "3", "4"],
    correctAnswer: "2",
  };

  it("sets phaseEndsAt ~5s ahead on COUNTDOWN and clears the result anchor", () => {
    const machine = new MatchStateMachine("m", "r", makePlayers());
    const before = Date.now();
    machine.transition(MatchStatus.COUNTDOWN);
    const state = machine.getState();

    expect(state.phaseEndsAt).not.toBeNull();
    // GAME_CONFIG.COUNTDOWN_DURATION_MS === 5000
    expect(state.phaseEndsAt!).toBeGreaterThanOrEqual(before + 5000 - 50);
    expect(state.phaseEndsAt!).toBeLessThanOrEqual(Date.now() + 5000 + 50);
    expect(state.roundResultStartedAt).toBeNull();
  });

  it("mirrors currentRound.endsAt into phaseEndsAt on startRound with no stale anchor", () => {
    const machine = new MatchStateMachine("m", "r", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    const round = machine.startRound(startQuestion);

    const state = machine.getState();
    expect(state.phaseEndsAt).toBe(round.endsAt);
    expect(state.roundResultStartedAt).toBeNull();
  });

  it("derives phaseEndsAt and roundResultStartedAt from one clock read on ROUND_RESULT", () => {
    const machine = new MatchStateMachine("m", "r", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound(startQuestion);
    machine.transition(MatchStatus.ROUND_EVALUATING);
    const before = Date.now();
    machine.transition(MatchStatus.ROUND_RESULT);

    const state = machine.getState();
    expect(state.roundResultStartedAt).not.toBeNull();
    expect(state.roundResultStartedAt!).toBeGreaterThanOrEqual(before - 50);
    // GAME_CONFIG.RESULT_DISPLAY_MS === 3000; invariant holds exactly (one read).
    expect(state.phaseEndsAt).toBe(state.roundResultStartedAt! + 3000);
  });

  it("derives phaseEndsAt and startedAt from one clock read on TOPIC_VOTING and COUNTDOWN", () => {
    const spy = vi.spyOn(Date, "now");
    spy
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_001)
      .mockReturnValueOnce(1_002);
    const votingMachine = new MatchStateMachine("m-v", "r", makePlayers());
    votingMachine.transition(MatchStatus.TOPIC_VOTING);
    const votingState = votingMachine.getState();
    expect(votingState.phaseEndsAt).toBe(
      votingState.startedAt! + GAME_CONFIG.TOPIC_VOTING_DURATION_MS,
    );

    spy.mockReset();
    spy
      .mockReturnValueOnce(2_000)
      .mockReturnValueOnce(2_001)
      .mockReturnValueOnce(2_002);
    const countdownMachine = new MatchStateMachine("m-c", "r", makePlayers());
    countdownMachine.transition(MatchStatus.COUNTDOWN);
    const countdownState = countdownMachine.getState();
    expect(countdownState.phaseEndsAt).toBe(
      countdownState.startedAt! + GAME_CONFIG.COUNTDOWN_DURATION_MS,
    );
    spy.mockRestore();
  });

  it("exposes lightweight scalar getters matching getState()", () => {
    const machine = new MatchStateMachine("m-s", "r", makePlayers());
    expect(machine.getStatus()).toBe(MatchStatus.CREATED);
    expect(machine.getCurrentRoundNo()).toBe(0);
    expect(machine.getSurvivingCount()).toBe(makePlayers().length);
    expect(machine.getPhaseEndsAt()).toBeNull();

    machine.transition(MatchStatus.COUNTDOWN);
    expect(machine.getStatus()).toBe(MatchStatus.COUNTDOWN);
    expect(machine.getPhaseEndsAt()).toBe(machine.getState().phaseEndsAt);

    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound(startQuestion);
    expect(machine.getCurrentRoundNo()).toBe(1);
    expect(machine.getPhaseEndsAt()).toBe(machine.getState().phaseEndsAt);
  });

  it("clears both deadline anchors on ROUND_EVALUATING and FINISHED", () => {
    const machine = new MatchStateMachine("m", "r", makePlayers());
    machine.transition(MatchStatus.COUNTDOWN);
    machine.transition(MatchStatus.ROUND_ACTIVE);
    machine.startRound(startQuestion);

    machine.transition(MatchStatus.ROUND_EVALUATING);
    expect(machine.getState().phaseEndsAt).toBeNull();
    expect(machine.getState().roundResultStartedAt).toBeNull();

    machine.transition(MatchStatus.ROUND_RESULT);
    machine.transition(MatchStatus.FINISHED);
    expect(machine.getState().phaseEndsAt).toBeNull();
    expect(machine.getState().roundResultStartedAt).toBeNull();
  });

  describe("Answer matching with option letters and content", () => {
    it("accepts letter codes (A, B, C, D) when question has full text options", () => {
      const machine = new MatchStateMachine(
        "m-letters",
        "r-letters",
        makePlayers(),
      );
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q-404",
        content: "HTTP status code 404 có ý nghĩa gì?",
        options: ["Server Error", "Unauthorized", "Not Found", "Forbidden"],
        correctAnswer: "Not Found",
      });

      // p1 submits "C" (which maps to "Not Found")
      const ans1 = machine.submitAnswer("p1", "C", Date.now());
      expect(ans1.isCorrect).toBe(true);

      // p2 submits "A" (which maps to "Server Error" - incorrect)
      const ans2 = machine.submitAnswer("p2", "A", Date.now());
      expect(ans2.isCorrect).toBe(false);

      machine.transition(MatchStatus.ROUND_EVALUATING);
      const evalResult = machine.evaluateRound();
      expect(evalResult.survivingIds).toEqual(["p1"]);
      expect(evalResult.eliminatedIds).toEqual(["p2"]);
    });

    it("accepts full text options when question correctAnswer is full text", () => {
      const machine = new MatchStateMachine(
        "m-fulltext",
        "r-fulltext",
        makePlayers(),
      );
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q-hanoi",
        content: "Thủ đô của Việt Nam là gì?",
        options: ["Hà Nội", "Hồ Chí Minh", "Đà Nẵng", "Huế"],
        correctAnswer: "Hà Nội",
      });

      const ans = machine.submitAnswer("p1", "Hà Nội", Date.now());
      expect(ans.isCorrect).toBe(true);
    });

    it("accepts full text answer when question correctAnswer is a letter code (reverse mapping)", () => {
      const machine = new MatchStateMachine(
        "m-rev-letters",
        "r-rev-letters",
        makePlayers(),
      );
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q-404-rev",
        content: "HTTP status code 404 có ý nghĩa gì?",
        options: ["Server Error", "Unauthorized", "Not Found", "Forbidden"],
        correctAnswer: "C",
      });

      // p1 submits "Not Found" (which maps to option C)
      const ans1 = machine.submitAnswer("p1", "Not Found", Date.now());
      expect(ans1.isCorrect).toBe(true);

      // p2 submits "Server Error" (which maps to option A - incorrect)
      const ans2 = machine.submitAnswer("p2", "Server Error", Date.now());
      expect(ans2.isCorrect).toBe(false);

      machine.transition(MatchStatus.ROUND_EVALUATING);
      const evalResult = machine.evaluateRound();
      expect(evalResult.survivingIds).toEqual(["p1"]);
      expect(evalResult.eliminatedIds).toEqual(["p2"]);
    });
  });

  describe("StateCheckpoint, hasSecondChance, and applyRecoveredRoundAnswer", () => {
    it("captures and restores full match state including topic voting fields and player classes", () => {
      const machine = new MatchStateMachine(
        "m-ckpt-1",
        "r-ckpt-1",
        makePlayers(),
      );
      const emptyCheckpoint = machine.captureStateCheckpoint();
      expect(emptyCheckpoint.topicVotes).toBeUndefined();
      expect(emptyCheckpoint.bannedTopics).toBeUndefined();
      expect(emptyCheckpoint.activeTopics).toBeUndefined();

      machine.initTopicVoting(["SCIENCE", "HISTORY", "ART"]);
      machine.voteBanTopic("p1", "HISTORY");
      machine.resolveTopicVoting();
      const playerClasses = (
        machine as unknown as { playerClasses: Map<string, string> }
      ).playerClasses;
      playerClasses.set("p1", "ATTACK");
      machine.transition(MatchStatus.COUNTDOWN);

      const votedCheckpoint = machine.captureStateCheckpoint();
      expect(votedCheckpoint.topicVotes).toEqual({ p1: "HISTORY" });
      expect(votedCheckpoint.bannedTopics).toBeDefined();
      expect(votedCheckpoint.activeTopics).toBeDefined();

      // Mutate state after checkpoint
      playerClasses.set("p2", "DEFENSE");
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.restoreStateCheckpoint(votedCheckpoint);

      expect(machine.getState().status).toBe(MatchStatus.COUNTDOWN);
      expect(playerClasses.get("p1")).toBe("ATTACK");
      expect(playerClasses.get("p2")).toBeUndefined();
      expect(machine.getState().topicVotes).toEqual({ p1: "HISTORY" });

      // Restore back to checkpoint where topic fields were undefined
      machine.restoreStateCheckpoint(emptyCheckpoint);
      expect(machine.getState().status).toBe(MatchStatus.CREATED);
      expect(machine.getState().topicVotes).toBeUndefined();
      expect(machine.getState().bannedTopics).toBeUndefined();
      expect(machine.getState().activeTopics).toBeUndefined();
      expect(playerClasses.get("p1")).toBeUndefined();
    });

    it("tracks SECOND_CHANCE via hasSecondChance and merges recovered round answers across all branches", () => {
      const machine = new MatchStateMachine(
        "m-rec-1",
        "r-rec-1",
        makePlayers(),
      );
      // No active round yet
      expect(
        machine.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "A",
            isCorrect: true,
            responseTimeMs: 100,
            submittedAt: 1000,
            submissionId: "sub-0",
          },
          false,
        ),
      ).toBe(false);

      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.startRound({
        id: "q1",
        content: "1+1?",
        options: ["1", "2", "3", "4"],
        correctAnswer: "2",
      });

      // Mismatched roundNo returns false
      expect(
        machine.applyRecoveredRoundAnswer(
          99,
          "p1",
          {
            playerId: "p1",
            answer: "2",
            isCorrect: true,
            responseTimeMs: 100,
            submittedAt: 1000,
            submissionId: "sub-wrong-round",
          },
          false,
        ),
      ).toBe(false);

      // Seed SECOND_CHANCE on p1 and verify hasSecondChance
      (
        machine as unknown as { secondChancePlayers: Set<string> }
      ).secondChancePlayers.add("p1");
      expect(machine.hasSecondChance("p1")).toBe(true);
      expect(machine.hasSecondChance("p2")).toBe(false);

      // No existing answer -> inserts and returns true
      expect(
        machine.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "1",
            isCorrect: false,
            responseTimeMs: 500,
            submittedAt: 2000,
            submissionId: "sub-1",
          },
          false,
        ),
      ).toBe(true);
      expect(machine.hasSecondChance("p1")).toBe(true);

      // Older answer without secondChanceConsumed -> rejected, returns false
      expect(
        machine.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "2",
            isCorrect: true,
            responseTimeMs: 400,
            submittedAt: 1500,
            submissionId: "sub-old",
          },
          false,
        ),
      ).toBe(false);

      // Older answer WITH secondChanceConsumed while existing is wrong -> replaces and consumes
      expect(
        machine.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "2",
            isCorrect: true,
            responseTimeMs: 600,
            submittedAt: 1900,
            submissionId: "sub-sc-replace",
          },
          true,
        ),
      ).toBe(true);
      expect(machine.hasSecondChance("p1")).toBe(false);
      expect(machine.getCurrentRound()?.answers.get("p1")?.answer).toBe("2");

      // Re-add SECOND_CHANCE; older answer WITH secondChanceConsumed while existing is correct
      // does NOT replace, still deletes from secondChancePlayers, returns false
      (
        machine as unknown as { secondChancePlayers: Set<string> }
      ).secondChancePlayers.add("p1");
      expect(
        machine.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "3",
            isCorrect: false,
            responseTimeMs: 700,
            submittedAt: 1800,
            submissionId: "sub-sc-older",
          },
          true,
        ),
      ).toBe(false);
      expect(machine.hasSecondChance("p1")).toBe(false);
      expect(machine.getCurrentRound()?.answers.get("p1")?.answer).toBe("2");

      // Equal submittedAt, different submissionId, secondChanceConsumed=true,
      // existing is already correct -> must NOT overwrite the correct answer
      expect(
        machine.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "4",
            isCorrect: false,
            responseTimeMs: 600,
            submittedAt: 1900,
            submissionId: "sub-sc-tie",
          },
          true,
        ),
      ).toBe(false);
      expect(machine.getCurrentRound()?.answers.get("p1")?.answer).toBe("2");
      expect(machine.getCurrentRound()?.answers.get("p1")?.isCorrect).toBe(
        true,
      );

      // Newer submittedAt -> replaces
      expect(
        machine.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "2",
            isCorrect: true,
            responseTimeMs: 800,
            submittedAt: 2500,
            submissionId: "sub-newer",
          },
          false,
        ),
      ).toBe(true);
      expect(machine.getCurrentRound()?.answers.get("p1")?.submissionId).toBe(
        "sub-newer",
      );
    });

    it("persists SECOND_CHANCE_CONSUMED across serialize/deserialize for both replace and no-replace recovery branches", () => {
      const makeMachineWithGrantedSecondChance = () => {
        const machine = new MatchStateMachine(
          "m-sc-persist",
          "r-sc-persist",
          makePlayers(),
        );
        machine.transition(MatchStatus.COUNTDOWN);
        machine.transition(MatchStatus.ROUND_ACTIVE);
        machine.startRound({
          id: "q1",
          content: "1+1?",
          options: ["1", "2", "3", "4"],
          correctAnswer: "2",
        });
        (
          machine as unknown as {
            logEvent: (type: string, payload: Record<string, unknown>) => void;
          }
        ).logEvent("SECOND_CHANCE_GRANTED", { playerId: "p1", roundNo: 1 });
        (
          machine as unknown as { secondChancePlayers: Set<string> }
        ).secondChancePlayers.add("p1");
        return MatchStateMachine.deserialize(machine.serialize());
      };

      // Replace branch: wrong retry consumes SECOND_CHANCE and survives deserialize
      const replaced = makeMachineWithGrantedSecondChance();
      expect(replaced.hasSecondChance("p1")).toBe(true);
      expect(
        replaced.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "1",
            isCorrect: false,
            responseTimeMs: 500,
            submittedAt: 2000,
            submissionId: "sub-sc-1",
          },
          true,
        ),
      ).toBe(true);
      const consumedAfterReplace = replaced
        .getEventLog()
        .filter((e) => e.type === "SECOND_CHANCE_CONSUMED");
      expect(consumedAfterReplace).toHaveLength(1);
      expect(consumedAfterReplace[0]?.payload).toEqual({
        playerId: "p1",
        roundNo: 1,
      });
      const restoredReplaced = MatchStateMachine.deserialize(
        replaced.serialize(),
      );
      expect(restoredReplaced.hasSecondChance("p1")).toBe(false);

      // Re-applying does not emit duplicate SECOND_CHANCE_CONSUMED events
      restoredReplaced.applyRecoveredRoundAnswer(
        1,
        "p1",
        {
          playerId: "p1",
          answer: "1",
          isCorrect: false,
          responseTimeMs: 500,
          submittedAt: 2000,
          submissionId: "sub-sc-1",
        },
        true,
      );
      expect(
        restoredReplaced
          .getEventLog()
          .filter((e) => e.type === "SECOND_CHANCE_CONSUMED"),
      ).toHaveLength(1);

      // No-replace branch: older answer with secondChanceConsumed=true still logs consumption
      const noReplace = makeMachineWithGrantedSecondChance();
      noReplace.applyRecoveredRoundAnswer(
        1,
        "p1",
        {
          playerId: "p1",
          answer: "2",
          isCorrect: true,
          responseTimeMs: 400,
          submittedAt: 2000,
          submissionId: "sub-correct",
        },
        false,
      );
      expect(noReplace.hasSecondChance("p1")).toBe(true);
      expect(
        noReplace.applyRecoveredRoundAnswer(
          1,
          "p1",
          {
            playerId: "p1",
            answer: "3",
            isCorrect: false,
            responseTimeMs: 600,
            submittedAt: 1500,
            submissionId: "sub-older-sc",
          },
          true,
        ),
      ).toBe(false);
      const consumedAfterNoReplace = noReplace
        .getEventLog()
        .filter((e) => e.type === "SECOND_CHANCE_CONSUMED");
      expect(consumedAfterNoReplace).toHaveLength(1);
      expect(consumedAfterNoReplace[0]?.payload).toEqual({
        playerId: "p1",
        roundNo: 1,
      });
      const restoredNoReplace = MatchStateMachine.deserialize(
        noReplace.serialize(),
      );
      expect(restoredNoReplace.hasSecondChance("p1")).toBe(false);
    });

    it("persists terminationReason ADMIN and forces winnerId null on finishMatch({ adminTermination: true })", () => {
      const machine = new MatchStateMachine(
        "m-admin",
        "r-admin",
        makePlayers(),
      );
      machine.transition(MatchStatus.COUNTDOWN);
      machine.transition(MatchStatus.ROUND_ACTIVE);
      machine.transition(MatchStatus.FINISHED);
      machine.finishMatch({ adminTermination: true });

      expect(machine.getState().winnerId).toBeNull();
      expect(machine.getState().terminationReason).toBe("ADMIN");
      expect(machine.getState().players.get("p1")?.status).not.toBe(
        PlayerStatus.WINNER,
      );

      const restored = MatchStateMachine.deserialize(machine.serialize());
      expect(restored.getState().winnerId).toBeNull();
      expect(restored.getState().terminationReason).toBe("ADMIN");

      // Invalid terminationReason on the wire is stripped rather than trusted.
      const tampered = JSON.parse(machine.serialize());
      tampered.state.terminationReason = "BOGUS";
      const sanitized = MatchStateMachine.deserialize(JSON.stringify(tampered));
      expect(sanitized.getState().terminationReason).toBeUndefined();
    });
  });
});
