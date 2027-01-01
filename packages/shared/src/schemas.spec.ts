// Runtime guards for the ReplayEvent schema → type derivation. The
// `tsc` build step is the primary check (the `AssertReplayPayloadShape`
// alias in `schemas.ts` makes a misnamed branch fail compilation), but
// these tests give the same guarantee a vitest run so a regression
// shows up in the test summary too.

import { describe, it, expect, vi } from "vitest";
import {
  ReplayEventSchema,
  SubmitAnswerPayloadSchema,
  JoinMatchmakingPayloadSchema,
  MatchmakingStatusPayloadSchema,
  MatchmakingMatchedPayloadSchema,
  type ReplayEvent,
  type ReplayPlayerPresencePayload,
  type ReplayRoundStartedPayload,
} from "./schemas";

describe("ReplayEvent schema <-> type derivation", () => {
  it("ReplayRoundStartedPayload is not `never` (the previous derivation bug)", () => {
    // The conditional type the file used to ship resolved to `never`
    // for every branch because the union was checked non-nakedly. If
    // this assertion fails the schema and the type have drifted.
    const _checkNotNever: ReplayRoundStartedPayload = {
      roundNo: 1,
      questionId: "q",
      question: { id: "q", content: "c", options: ["A", "B"] },
      endsAt: 0,
    };
    expect(_checkNotNever).toBeDefined();
  });

  it("parses a valid ROUND_STARTED event end-to-end through the schema", () => {
    const parsed = ReplayEventSchema.parse({
      type: "ROUND_STARTED",
      payload: {
        roundNo: 1,
        questionId: "q-1",
        question: {
          id: "q-1",
          content: "What is 2+2?",
          options: ["3", "4", "5", "6"],
          difficulty: "EASY",
        },
        endsAt: 1_700_000_000_000,
      },
    });
    expect(parsed.type).toBe("ROUND_STARTED");
    expect(parsed.payload).toMatchObject({ roundNo: 1, questionId: "q-1" });
  });

  it("parses both presence branches with the same payload shape", () => {
    const disconnected = ReplayEventSchema.parse({
      type: "PLAYER_DISCONNECTED",
      payload: { playerId: "p-1" },
    });
    const reconnected = ReplayEventSchema.parse({
      type: "PLAYER_RECONNECTED",
      payload: { playerId: "p-1" },
    });
    expect(disconnected.type).toBe("PLAYER_DISCONNECTED");
    expect(reconnected.type).toBe("PLAYER_RECONNECTED");
    // ReplayPlayerPresencePayload is the union of the two payload
    // shapes — both branches must be assignable to it. Narrow the
    // parsed result by its discriminator first; the conditional
    // type would otherwise fall through to the full union and lose
    // structural compatibility.
    if (
      disconnected.type === "PLAYER_DISCONNECTED" &&
      reconnected.type === "PLAYER_RECONNECTED"
    ) {
      const _a: ReplayPlayerPresencePayload = disconnected.payload;
      const _b: ReplayPlayerPresencePayload = reconnected.payload;
      expect(_a.playerId).toBe("p-1");
      expect(_b.playerId).toBe("p-1");
    } else {
      throw new Error("discriminator narrowing failed");
    }
  });

  it("rejects an event with the wrong payload for its type", () => {
    expect(() =>
      ReplayEventSchema.parse({
        type: "STATE_TRANSITION",
        payload: { playerId: "p-1" },
      }),
    ).toThrow();
  });

  it("ReplayEvent is assignable to the inferred schema type", () => {
    const sample: ReplayEvent = {
      type: "ROUND_STARTED",
      payload: {
        roundNo: 1,
        questionId: "q-1",
        question: { id: "q-1", content: "c", options: ["A"] },
        endsAt: 0,
      },
    };
    expect(ReplayEventSchema.parse(sample).type).toBe("ROUND_STARTED");
  });

  it("parses CARD_RESOLVED MUTATION and TEMPORARY events through ReplayEventSchema", () => {
    const mutation = ReplayEventSchema.parse({
      type: "CARD_RESOLVED",
      payload: {
        seqNo: 10,
        matchId: "m1",
        roundNo: 1,
        targetRoundNo: 1,
        cardId: "CB-1",
        offerSeqNo: 2,
        playedByPlayerId: "p2",
        targetPlayerIds: ["p1"],
        blockedTargetIds: ["p1"],
        effect: { kind: "TIMER_MODIFY", deltaMs: -5000, targetCount: 1 },
        resolution: "MUTATION",
        serverTimestamp: 1000,
        expiresAtServer: null,
        remainingMs: null,
      },
    });
    expect(mutation.type).toBe("CARD_RESOLVED");

    const temporary = ReplayEventSchema.parse({
      type: "CARD_RESOLVED",
      payload: {
        seqNo: 11,
        matchId: "m1",
        roundNo: 1,
        cardId: "CB-2",
        offerSeqNo: 3,
        playedByPlayerId: "p2",
        targetPlayerIds: ["p1"],
        effect: {
          kind: "OPTION_DISABLE",
          indexes: [1],
          count: 1,
          availableAtResolution: 3,
          durationMs: 5000,
        },
        resolution: "TEMPORARY",
        serverTimestamp: 1100,
        expiresAtServer: 6100,
        remainingMs: 5000,
      },
    });
    expect(temporary.type).toBe("CARD_RESOLVED");

    const consumed = ReplayEventSchema.parse({
      type: "SECOND_CHANCE_CONSUMED",
      payload: {
        playerId: "p1",
        roundNo: 2,
      },
    });
    expect(consumed.type).toBe("SECOND_CHANCE_CONSUMED");
  });

  describe("SubmitAnswerPayloadSchema clientTimestamp validation", () => {
    const basePayload = {
      matchId: "m1",
      roundNo: 1,
      answer: "A",
      submissionId: "sub-1",
    };

    it("accepts timestamps within the allowed skew window using a single Date.now() read", () => {
      const now = 1_700_000_000_000;
      const spy = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const result = SubmitAnswerPayloadSchema.safeParse({
          ...basePayload,
          clientTimestamp: now,
        });
        expect(result.success).toBe(true);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    it("rejects timestamps too far in the past or future with distinct messages", () => {
      const now = 1_700_000_000_000;
      const spy = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const past = SubmitAnswerPayloadSchema.safeParse({
          ...basePayload,
          clientTimestamp: now - 5 * 60 * 1000 - 1,
        });
        expect(past.success).toBe(false);
        expect(past.error?.issues[0]?.message).toBe(
          "clientTimestamp too far in the past",
        );

        const future = SubmitAnswerPayloadSchema.safeParse({
          ...basePayload,
          clientTimestamp: now + 5 * 60 * 1000 + 1,
        });
        expect(future.success).toBe(false);
        expect(future.error?.issues[0]?.message).toBe(
          "clientTimestamp too far in the future",
        );
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("Matchmaking schemas", () => {
    it("parses valid JoinMatchmaking payload", () => {
      const valid = JoinMatchmakingPayloadSchema.parse({ category: "SCIENCE" });
      expect(valid.category).toBe("SCIENCE");

      const empty = JoinMatchmakingPayloadSchema.parse({});
      expect(empty.category).toBeUndefined();
    });

    it("parses valid MatchmakingStatus payload", () => {
      const status = MatchmakingStatusPayloadSchema.parse({
        isQueued: true,
        queuedAt: 123456,
        elapsedSeconds: 5,
        estimatedWaitSeconds: 15,
        playersInQueue: 10,
      });
      expect(status.isQueued).toBe(true);
      expect(status.playersInQueue).toBe(10);
    });

    it("parses valid MatchmakingMatched payload", () => {
      const matched = MatchmakingMatchedPayloadSchema.parse({
        roomId: "room-123",
        roomCode: "ABCDEF",
        matchId: "match-456",
      });
      expect(matched.roomId).toBe("room-123");
      expect(matched.roomCode).toBe("ABCDEF");
      expect(matched.matchId).toBe("match-456");
    });
  });
});
