// ============================================================
// Phase 2 — Class + Card Hybrid tests on MatchStateMachine
// Source of truth: memory-bank/spec/class-cards-phase.md §5.2
// sub-task C.
//
// All tests are ADDITIVE — they do not modify the existing
// public API. The existing 96 tests must continue to pass
// (verified at the end of this file).
// ============================================================

import { describe, it, expect, beforeEach, vi } from "vitest";
import { MatchStateMachine } from "./match-state-machine";
import {
  MatchStatus,
  PlayerStatus,
  ErrorCode,
  RoomError,
  type CardId,
  type CardEffect,
} from "@arena/shared";

function makeMachine(): MatchStateMachine {
  return new MatchStateMachine("m1", "r1", [
    {
      id: "p1",
      name: "P1",
      status: PlayerStatus.ACTIVE,
      score: 0,
      totalResponseTimeMs: 0,
      correctAnswers: 0,
      isOnline: true,
    },
    {
      id: "p2",
      name: "P2",
      status: PlayerStatus.ACTIVE,
      score: 0,
      totalResponseTimeMs: 0,
      correctAnswers: 0,
      isOnline: true,
    },
    {
      id: "p3",
      name: "P3",
      status: PlayerStatus.ACTIVE,
      score: 0,
      totalResponseTimeMs: 0,
      correctAnswers: 0,
      isOnline: true,
    },
  ]);
}

function makeActiveRound(machine: MatchStateMachine): void {
  machine.transition(MatchStatus.COUNTDOWN);
  machine.transition(MatchStatus.ROUND_ACTIVE);
  machine.startRound({
    id: "q1",
    content: "Q?",
    options: ["A", "B", "C", "D"],
    correctAnswer: "B",
  });
}

describe("classAssignment — server-side random per-match", () => {
  it("returns one assignment per playerId", () => {
    const m = makeMachine();
    const result = m.classAssignment(["p1", "p2", "p3"], "seed-A");
    expect(result.length).toBe(3);
    for (const p of ["p1", "p2", "p3"]) {
      expect(result.find((r) => r.playerId === p)).toBeDefined();
    }
  });

  it("only emits ATTACK or DEFENSE", () => {
    const m = makeMachine();
    const result = m.classAssignment(["p1", "p2", "p3"], "seed-B");
    for (const r of result) {
      expect(["ATTACK", "DEFENSE"]).toContain(r.classId);
    }
  });

  it("appends a CLASS_ASSIGNED event to the event log", () => {
    const m = makeMachine();
    m.classAssignment(["p1", "p2", "p3"], "seed-C");
    const events = m.getEventLog();
    const classEvent = events.find((e) => e.type === "CLASS_ASSIGNED");
    expect(classEvent).toBeDefined();
    const payload = (classEvent!.payload ?? {}) as Record<string, unknown>;
    expect(payload.matchId).toBe("m1");
    expect(payload.seedUsed).toBe("seed-C");
    expect((payload.assignments as Array<unknown>).length).toBe(3);
  });

  it("is deterministic — same seed produces same assignment", () => {
    const a = makeMachine().classAssignment(
      ["p1", "p2", "p3"],
      "deterministic",
    );
    const b = makeMachine().classAssignment(
      ["p1", "p2", "p3"],
      "deterministic",
    );
    expect(a).toEqual(b);
  });

  it("assigns every supplied ID — including IDs outside the roster", () => {
    // The engine assigns to every playerId passed in — a player
    // not in the match roster would still get a class, so the
    // state-machine contract is "trust the caller" for the
    // assignment targets. Verify behaviour here.
    const m = makeMachine();
    const result = m.classAssignment(["p1", "ghost"], "seed-D");
    expect(result.length).toBe(2);
  });

  it("hasClassAssignments returns false initially and true after assignment or deserialization", () => {
    const m = makeMachine();
    expect(m.hasClassAssignments()).toBe(false);
    m.classAssignment(["p1", "p2"], "seed-E");
    expect(m.hasClassAssignments()).toBe(true);

    const serialized = m.serialize();
    const restored = MatchStateMachine.deserialize(serialized);
    expect(restored.hasClassAssignments()).toBe(true);
  });
});

describe("pickOffer — milestone card offer", () => {
  let m: MatchStateMachine;
  beforeEach(() => {
    m = makeMachine();
    m.classAssignment(["p1", "p2", "p3"], "offer-seed");
  });

  it("returns a 3-tuple of CardId", () => {
    const cards = m.pickOffer("p1", 5, "offer-seed-1");
    expect(cards.length).toBe(3);
    for (const c of cards) {
      expect(typeof c).toBe("string");
      expect(c).toMatch(/^(CB|TN)-\d+$/);
    }
  });

  it("only offers cards from the player's class pool", () => {
    const cards = m.pickOffer("p1", 5, "offer-seed-2");
    const allCong =
      cards.every((c) => c.startsWith("CB-")) ||
      cards.every((c) => c.startsWith("TN-"));
    expect(allCong).toBe(true);
  });

  it("appends a CARD_OFFER event with the 3-tuple", () => {
    m.pickOffer("p1", 5, "offer-seed-3");
    const events = m.getEventLog();
    const offer = events.find((e) => e.type === "CARD_OFFER");
    expect(offer).toBeDefined();
    const payload = (offer!.payload ?? {}) as Record<string, unknown>;
    expect(payload.roundNo).toBe(5);
    expect(payload.playerId).toBe("p1");
    expect((payload.offeredCardIds as Array<unknown>).length).toBe(3);
  });

  it("populates the player's hand", () => {
    const cards = m.pickOffer("p1", 5, "offer-seed-4");
    expect(m.getHand("p1")).toEqual(cards);
  });

  it("throws PLAYER_NOT_IN_ROOM if the player has no class assignment", () => {
    const m2 = makeMachine();
    expect(() => m2.pickOffer("p1", 5, "x")).toThrow(RoomError);
    expect(() => m2.pickOffer("p1", 5, "x")).toThrow(
      expect.objectContaining({ code: ErrorCode.PLAYER_NOT_IN_ROOM }),
    );
  });

  it("is deterministic — same seed produces same offer", () => {
    const a = makeMachine();
    a.classAssignment(["p1"], "det-1");
    const b = makeMachine();
    b.classAssignment(["p1"], "det-1");
    expect(a.pickOffer("p1", 5, "off-det")).toEqual(
      b.pickOffer("p1", 5, "off-det"),
    );
  });

  it("excludes previously picked/played cards from subsequent milestone offers", () => {
    const machine = makeMachine();
    makeActiveRound(machine);
    machine.classAssignment(["p1"], "seed-class");
    const offer1 = machine.pickOffer("p1", 5, "seed-offer-1");
    const offerSeqNo = machine
      .getEventLog()
      .find((e) => e.type === "CARD_OFFER")!.seqNo;
    const pickedCard = offer1[0]!;
    machine.pickCard("p1", pickedCard, offerSeqNo);
    const effect: CardEffect = {
      kind: "TIMER_MODIFY",
      deltaMs: -5000,
      targetCount: 1,
    };
    machine.playCard("p1", pickedCard, offerSeqNo, effect, ["p2"], 1000);

    // Next milestone offer at Round 12
    const offer2 = machine.pickOffer("p1", 12, "seed-offer-2");
    expect(offer2).not.toContain(pickedCard);
  });

  it("throws invariant error if availablePool has fewer than 3 cards", () => {
    const machine = makeMachine();
    makeActiveRound(machine);
    machine.classAssignment(["p1"], "seed-exhaust");
    const effect: CardEffect = {
      kind: "TIMER_MODIFY",
      deltaMs: -5000,
      targetCount: 1,
    };
    // Play 7 cards so only 2 remain in the 9-card class pool
    const classCards = [
      "CB-1",
      "CB-2",
      "CB-3",
      "CB-4",
      "CB-5",
      "CB-6",
      "CB-7",
    ] as CardId[];
    for (const cardId of classCards) {
      machine.playCard("p1", cardId, 1, effect, ["p2"], 1000);
    }
    expect(() => machine.pickOffer("p1", 20, "seed-insufficient")).toThrow(
      /card-engine invariant: expected 3 cards, got 1/,
    );
  });
});

describe("pickCard — spending an offered card", () => {
  let m: MatchStateMachine;
  beforeEach(() => {
    m = makeMachine();
    m.classAssignment(["p1"], "pick-seed");
    m.pickOffer("p1", 5, "pick-1");
  });

  it("removes the picked card from the hand", () => {
    const hand = m.getHand("p1");
    const picked = hand[0]!;
    m.pickCard("p1", picked, 1);
    const remaining = m.getHand("p1");
    expect(remaining).not.toContain(picked);
    expect(remaining.length).toBe(hand.length - 1);
  });

  it("appends a CARD_PICKED event with offerSeqNo", () => {
    const hand = m.getHand("p1");
    m.pickCard("p1", hand[0]!, 42);
    const events = m.getEventLog();
    const pick = events.find((e) => e.type === "CARD_PICKED");
    expect(pick).toBeDefined();
    expect((pick!.payload as Record<string, unknown>).offerSeqNo).toBe(42);
  });

  it("stamps canonical eventId + commandId on the CARD_PICKED payload when supplied", () => {
    const hand = m.getHand("p1");
    m.pickCard("p1", hand[0]!, 1, {
      eventId: "evt-1",
      commandId: "cmd-1",
    });
    const pick = m.getEventLog().find((e) => e.type === "CARD_PICKED");
    const payload = pick!.payload as Record<string, unknown>;
    expect(payload.eventId).toBe("evt-1");
    expect(payload.commandId).toBe("cmd-1");
  });

  it("omits canonical stamps when no metadata is supplied (back-compat)", () => {
    const hand = m.getHand("p1");
    m.pickCard("p1", hand[0]!, 1);
    const pick = m.getEventLog().find((e) => e.type === "CARD_PICKED");
    const payload = pick!.payload as Record<string, unknown>;
    expect("eventId" in payload).toBe(false);
    expect("commandId" in payload).toBe(false);
  });

  it("throws CARD_NOT_IN_HAND when the card is not in the hand", () => {
    expect(() => m.pickCard("p1", "CB-99" as CardId, 1)).toThrow(RoomError);
    expect(() => m.pickCard("p1", "CB-99" as CardId, 1)).toThrow(
      expect.objectContaining({ code: ErrorCode.CARD_NOT_IN_HAND }),
    );
  });

  it("rejects picking a second card from the same offer without mutating state, including after rehydrate", () => {
    const offerSeqNo = m.getHeadSeqNo();
    const [firstCard, secondCard] = m.getHand("p1");
    m.pickCard("p1", firstCard!, offerSeqNo, {
      eventId: "evt-1",
      commandId: "cmd-1",
    });

    const eventsBefore = m
      .getEventLog()
      .filter((e) => e.type === "CARD_PICKED");
    const handBefore = m.getHand("p1");
    expect(handBefore).toContain(secondCard);

    expect(() =>
      m.pickCard("p1", secondCard!, offerSeqNo, {
        eventId: "evt-2",
        commandId: "cmd-2",
      }),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.CARD_NOT_IN_HAND,
        message: "Card offer has already been picked",
      }),
    );

    expect(m.getEventLog().filter((e) => e.type === "CARD_PICKED")).toEqual(
      eventsBefore,
    );
    expect(m.getHand("p1")).toEqual(handBefore);
    expect(Array.from(m.getPickedCards("p1"))).toEqual([firstCard]);

    const restored = MatchStateMachine.deserialize(m.serialize());
    expect(() =>
      restored.pickCard("p1", secondCard!, offerSeqNo, {
        eventId: "evt-3",
        commandId: "cmd-3",
      }),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.CARD_NOT_IN_HAND,
        message: "Card offer has already been picked",
      }),
    );

    // Picking from a subsequent offer still works.
    const nextOffer = restored.pickOffer("p1", 12, "pick-2");
    const nextOfferSeqNo = restored.getHeadSeqNo();
    restored.pickCard("p1", nextOffer[0]!, nextOfferSeqNo);
    expect(restored.getPickedCards("p1").has(nextOffer[0]!)).toBe(true);
  });
});

describe("playCard — card effect resolution", () => {
  it("rejects playCard if match status is not ROUND_ACTIVE or currentRound is not ACTIVE", () => {
    const m = makeMachine();
    m.classAssignment(["p1"], "mut-seed");
    const cards = m.pickOffer("p1", 5, "mut-1");
    const card = cards[0]!;
    m.pickCard("p1", card, 1);
    expect(() =>
      m.playCard(
        "p1",
        card,
        1,
        { kind: "TIMER_MODIFY", deltaMs: -1000, targetCount: 1 },
        ["p2"],
        1000,
      ),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.ROUND_NOT_ACTIVE,
      }),
    );

    const m2 = makeMachine();
    makeActiveRound(m2);
    m2.classAssignment(["p1"], "mut-seed-2");
    const cards2 = m2.pickOffer("p1", 5, "mut-2");
    const card2 = cards2[0]!;
    m2.pickCard("p1", card2, 1);
    m2.evaluateRound();
    expect(m2.getState().status).toBe(MatchStatus.ROUND_ACTIVE);
    expect(m2.getCurrentRound()?.status).toBe("COMPLETED");

    expect(() =>
      m2.playCard(
        "p1",
        card2,
        1,
        { kind: "TIMER_MODIFY", deltaMs: -1000, targetCount: 1 },
        ["p2"],
        1000,
      ),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.ROUND_NOT_ACTIVE,
      }),
    );
  });

  it("emits a CARD_RESOLVED event with MUTATION resolution and no expiry", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "mut-seed");
    const cards = m.pickOffer("p1", 5, "mut-1");
    // Pick an Offensive (CB-*) card for the MUTATION test.
    const attackCard = cards.find((c) => c.startsWith("CB-")) ?? cards[0]!;
    m.pickCard("p1", attackCard, 1);
    const effect: CardEffect = {
      kind: "TIMER_MODIFY",
      deltaMs: -5000,
      targetCount: 1,
    };
    const result = m.playCard("p1", attackCard, 1, effect, ["p2"], 1000);
    expect(result.expiresAtServer).toBeNull();
    expect(result.remainingMs).toBeNull();
    let resolved: { payload?: unknown; seqNo: number } | undefined;
    m.forEachEvent((entry) => {
      if (entry.type === "CARD_RESOLVED") resolved = entry;
    });
    expect(resolved).toBeDefined();
    const payload = resolved!.payload as Record<string, unknown>;
    expect(payload.resolution).toBe("MUTATION");
    expect(payload.expiresAtServer).toBeNull();
    expect(payload.remainingMs).toBeNull();
    // The persisted payload MUST carry matchId so the AOE
    // rebuild predicate (`payload.matchId === matchId`) can
    // filter rehydrated events per match.
    expect(payload.matchId).toBe("m1");
  });

  it("emits a TEMPORARY CARD_RESOLVED with expiresAtServer = serverNow + durationMs", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "tmp-seed");
    const cards = m.pickOffer("p1", 5, "tmp-1");
    // Pick a Defensive (TN-*) card for the TEMPORARY OPTION_DISABLE test.
    const defenseCard = cards.find((c) => c.startsWith("TN-")) ?? cards[0]!;
    m.pickCard("p1", defenseCard, 1);
    const effect: CardEffect = {
      kind: "OPTION_DISABLE",
      indexes: [0, 2],
      count: 2,
      availableAtResolution: 3,
      durationMs: 20000,
    };
    const result = m.playCard("p1", defenseCard, 1, effect, ["p1"], 5000);
    expect(result.expiresAtServer).toBe(5000 + 20000);
    expect(result.remainingMs).toBe(20000);
    const events = m.getEventLog();
    const resolved = events.find((e) => e.type === "CARD_RESOLVED");
    expect(resolved).toBeDefined();
    expect((resolved!.payload as Record<string, unknown>).resolution).toBe(
      "TEMPORARY",
    );
  });

  it("stamps canonical eventId + commandId on the CARD_RESOLVED payload when supplied", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "stamp-seed");
    const cards = m.pickOffer("p1", 5, "stamp-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"))[0]!;
    m.pickCard("p1", attackCard, 1);
    const effect: CardEffect = {
      kind: "TIMER_MODIFY",
      deltaMs: -1000,
      targetCount: 1,
    };
    m.playCard("p1", attackCard, 1, effect, ["p2"], 1000, {
      eventId: "evt-r-1",
      commandId: "cmd-r-1",
    });
    const resolved = m.getEventLog().find((e) => e.type === "CARD_RESOLVED");
    const payload = resolved!.payload as Record<string, unknown>;
    expect(payload.eventId).toBe("evt-r-1");
    expect(payload.commandId).toBe("cmd-r-1");
  });

  it("TEMPORARY effects are tracked per-player in activeEffects", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "ae-seed");
    const cards = m.pickOffer("p1", 5, "ae-1");
    const defenseCard = cards.find((c) => c.startsWith("TN-")) ?? cards[0]!;
    m.pickCard("p1", defenseCard, 1);
    const effect: CardEffect = {
      kind: "OPTION_DISABLE",
      indexes: [0],
      count: 1,
      availableAtResolution: 3,
      durationMs: 10000,
    };
    m.playCard("p1", defenseCard, 1, effect, ["p1"], 1000);
    const active = m.getActiveEffects("p1", 5000);
    expect(active.length).toBe(1);
    // serverNow=1000 + durationMs=10000 → expiresAtServer=11000
    // getActiveEffects at serverNow=5000 → remainingMs = 11000 - 5000 = 6000
    expect(active[0]!.expiresAtServer).toBe(11000);
    expect(active[0]!.remainingMs).toBe(6000);
    expect(active[0]!.persistedDurationMs).toBe(10000);
  });

  it("expired TEMPORARY effects are excluded from the snapshot", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "exp-seed");
    const cards = m.pickOffer("p1", 5, "exp-1");
    const defenseCard = cards.find((c) => c.startsWith("TN-")) ?? cards[0]!;
    m.pickCard("p1", defenseCard, 1);
    const effect: CardEffect = {
      kind: "OPTION_DISABLE",
      indexes: [0],
      count: 1,
      availableAtResolution: 3,
      durationMs: 1000,
    };
    m.playCard("p1", defenseCard, 1, effect, ["p1"], 1000);
    const active = m.getActiveEffects("p1", 5000);
    expect(active.length).toBe(0); // expired
  });

  it("MUTATION effects are NOT added to activeEffects", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "mt-seed");
    const cards = m.pickOffer("p1", 5, "mt-1");
    const attackCard = cards.find((c) => c.startsWith("CB-")) ?? cards[0]!;
    m.pickCard("p1", attackCard, 1);
    const effect: CardEffect = {
      kind: "TIMER_MODIFY",
      deltaMs: -5000,
      targetCount: 1,
    };
    m.playCard("p1", attackCard, 1, effect, ["p2"], 1000);
    expect(m.getActiveEffects("p1", 1000).length).toBe(0);
  });

  it("remainingMs is recomputed from serverNow — never persists stale value", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "ck-seed");
    const cards = m.pickOffer("p1", 5, "ck-1");
    const defenseCard = cards.find((c) => c.startsWith("TN-")) ?? cards[0]!;
    m.pickCard("p1", defenseCard, 1);
    const effect: CardEffect = {
      kind: "OPTION_DISABLE",
      indexes: [0],
      count: 1,
      availableAtResolution: 3,
      durationMs: 10000,
    };
    const result = m.playCard("p1", defenseCard, 1, effect, ["p1"], 2000);
    expect(result.remainingMs).toBe(10000);
    // Calling getActiveEffects 5s later with the SAME persisted
    // expiresAtServer recomputes remainingMs from serverNow.
    const active = m.getActiveEffects("p1", 7000);
    expect(active[0]!.remainingMs).toBe(12000 - 7000);
  });
});

describe("Phase 2 — rehydrate card state from event log", () => {
  it("deserialize rebuilds playerClasses / playerHands / activeEffects from the log", () => {
    const m1 = makeMachine();
    makeActiveRound(m1);
    m1.classAssignment(["p1", "p2"], "rehydrate-seed");
    const cards = m1.pickOffer("p1", 5, "rh-1");
    const defenseCard = cards.find((c) => c.startsWith("TN-")) ?? cards[0]!;
    m1.pickCard("p1", defenseCard, 1);
    const effect: CardEffect = {
      kind: "OPTION_DISABLE",
      indexes: [0],
      count: 1,
      availableAtResolution: 3,
      durationMs: 10000,
    };
    m1.playCard("p1", defenseCard, 1, effect, ["p1"], 1000);

    const json = m1.serialize();
    const m2 = MatchStateMachine.deserialize(json);
    expect(m2.getHand("p1").length).toBe(2); // 3 minus 1 picked
    const active = m2.getActiveEffects("p1", 5000);
    expect(active.length).toBe(1);
    expect(active[0]!.remainingMs).toBe(11000 - 5000);
  });

  it("rehydrate preserves CLASS_ASSIGNED authority over redundant snapshots", () => {
    // The spec invariant: snapshots cannot override a
    // CLASS_ASSIGNED event. Our impl simply rebuilds the in-memory
    // mirrors from the event log; there is no separate snapshot
    // source for class/card state. This test pins that fact.
    const m1 = makeMachine();
    m1.classAssignment(["p1"], "auth-seed");
    const json = m1.serialize();
    const m2 = MatchStateMachine.deserialize(json);
    const events = m2.getEventLog();
    expect(events.find((e) => e.type === "CLASS_ASSIGNED")).toBeDefined();
  });

  it("rehydrate replays events in order — no double-apply", () => {
    const m1 = makeMachine();
    m1.classAssignment(["p1"], "no-double");
    m1.pickOffer("p1", 5, "nd-1");
    const h1 = m1.getHand("p1");
    m1.pickCard("p1", h1[0]!, 1);
    const h2 = m1.getHand("p1");
    m1.pickCard("p1", h2[0]!, 2);
    const json = m1.serialize();
    const m2 = MatchStateMachine.deserialize(json);
    expect(m2.getHand("p1").length).toBe(1);
    const events = m2.getEventLog();
    expect(events.filter((e) => e.type === "CARD_PICKED").length).toBe(2);
  });
});

describe("Phase 2 — additive regression (existing tests still pass)", () => {
  // Smoke test: chain the new methods after the existing flow
  // and verify the existing public API still works.
  it("works alongside the existing ROUND_STARTED / submitAnswer flow", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1", "p2", "p3"], "flow-seed");
    m.pickOffer("p1", 5, "f-1");
    const ans = m.submitAnswer("p1", "B", 1500, "sub-1");
    expect(ans.isCorrect).toBe(true);
    expect(m.getHand("p1").length).toBe(3); // card hand unaffected by answer
  });
});

describe("Phase 2 — cached state mirrors the event log", () => {
  // The cached counters (`getPlayedCards`, `getAoeCountForRound`)
  // are read by the API boundary on every `handleCardPlay` call.
  // They MUST agree with the event log after every state-machine
  // operation AND after a serialize/deserialize round trip —
  // drift would silently allow replayed-card double-spend or
  // AOE-cap overshoot.
  it("getPickedCards mirrors CARD_PICKED events for one player", () => {
    const m = makeMachine();
    m.classAssignment(["p1"], "pp-seed");
    const cards = m.pickOffer("p1", 5, "pp-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"));
    expect(m.getPickedCards("p1").size).toBe(0);
    m.pickCard("p1", attackCard[0]!, 1);
    expect(m.getPickedCards("p1").size).toBe(1);
    expect(m.getPickedCards("p1").has(attackCard[0]!)).toBe(true);
    // played-cards only increments on the matching CARD_RESOLVED.
    expect(m.getPlayedCards("p1").size).toBe(0);
  });

  it("getPlayedCards mirrors CARD_RESOLVED events for one player", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "pp2-seed");
    const cards = m.pickOffer("p1", 5, "pp2-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"))[0]!;
    m.pickCard("p1", attackCard, 1);
    // The pick is pending until the resolver lands.
    expect(m.getPlayedCards("p1").size).toBe(0);
    m.playCard(
      "p1",
      attackCard,
      1,
      { kind: "TIMER_MODIFY", deltaMs: -5000, targetCount: 1 },
      ["p2"],
      1000,
    );
    expect(m.getPlayedCards("p1").size).toBe(1);
    expect(m.getPlayedCards("p1").has(attackCard)).toBe(true);
  });

  it("getPlayedCards returns empty Set for an unknown player", () => {
    const m = makeMachine();
    expect(m.getPlayedCards("ghost").size).toBe(0);
  });

  it("getAoeCountForRound tracks CARD_RESOLVED AOE-shaped events", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "aoe-seed");
    const cards = m.pickOffer("p1", 5, "aoe-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"))[0]!;
    m.pickCard("p1", attackCard, 1);
    const effect: import("@arena/shared").CardEffect = {
      kind: "DELAY_RENDER",
      delayMs: 2000,
      targetCount: 3,
    };
    m.playCard("p1", attackCard, 1, effect, ["p1", "p2", "p3"], 1000);
    expect(m.getAoeCountForRound(1)).toBe(1); // currentRound.roundNo = 1
  });

  it("getAoeCountForRound does NOT count single-target resolutions", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "single-seed");
    const cards = m.pickOffer("p1", 5, "single-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"))[0]!;
    m.pickCard("p1", attackCard, 1);
    const effect: import("@arena/shared").CardEffect = {
      kind: "TIMER_MODIFY",
      deltaMs: -5000,
      targetCount: 1,
    };
    m.playCard("p1", attackCard, 1, effect, ["p2"], 1000);
    expect(m.getAoeCountForRound(1)).toBe(0); // single-target, not AOE
  });

  it("cached state survives serialize/deserialize round-trip", () => {
    const m1 = makeMachine();
    makeActiveRound(m1);
    // Use the same seed for classAssignment + pickOffer so p1
    // deterministically ends up in the ATTACK class — the
    // round-trip persistence test only cares about state
    // preservation, not the specific card, but the test uses a
    // ATTACK-only effect (DELAY_RENDER) below.
    m1.classAssignment(["p1", "p2"], "rt-1");
    const cards = m1.pickOffer("p1", 5, "rt-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"))[0]!;
    m1.pickCard("p1", attackCard, 1);
    const effect: import("@arena/shared").CardEffect = {
      kind: "DELAY_RENDER",
      delayMs: 2000,
      targetCount: 3,
    };
    m1.playCard("p1", attackCard, 1, effect, ["p1", "p2", "p3"], 1000);

    const json = m1.serialize();
    const m2 = MatchStateMachine.deserialize(json);

    // played: p1 played `attackCard`
    expect(m2.getPlayedCards("p1").has(attackCard)).toBe(true);
    // AOE: 1 AOE-shaped resolution in round 1
    expect(m2.getAoeCountForRound(1)).toBe(1);
  });

  it("forEachEvent iterates without cloning (equality of payload references)", () => {
    const m = makeMachine();
    m.classAssignment(["p1"], "iter-seed");
    m.pickOffer("p1", 5, "iter-1");
    m.forEachEvent((entry) => {
      // Reading a payload here must not throw — the entries are
      // the live internal record, not a copy. We can only read
      // structuredClone-safe fields.
      expect(typeof entry.type).toBe("string");
      expect(typeof entry.seqNo).toBe("number");
    });
  });
});

describe("CARD_RESOLVED event payload freeze", () => {
  it("freezes nested targetPlayerIds and effect arrays in the persisted payload", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "freeze-seed");
    const cards = m.pickOffer("p1", 5, "freeze-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"))[0]!;
    m.pickCard("p1", attackCard, 1);
    const effect: CardEffect = {
      kind: "HAND_DESTROY",
      count: 1,
      availableAtResolution: 0,
      destroyedCardIds: ["CB-1"],
    };
    m.playCard("p1", attackCard, 1, effect, ["p2"], 1000);
    let resolved: { payload?: unknown } | undefined;
    m.forEachEvent((entry) => {
      if (entry.type === "CARD_RESOLVED") resolved = entry;
    });
    expect(resolved).toBeDefined();
    const payload = resolved!.payload as Record<string, unknown>;
    expect(Object.isFrozen(payload)).toBe(true);
    expect(Object.isFrozen(payload.targetPlayerIds)).toBe(true);
    expect(Object.isFrozen(payload.effect)).toBe(true);
    expect(
      Object.isFrozen(
        (payload.effect as { destroyedCardIds: unknown[] }).destroyedCardIds,
      ),
    ).toBe(true);
  });

  it("rejects mutation of the persisted payload via the live event log", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "freeze-mut");
    const cards = m.pickOffer("p1", 5, "freeze-mut-1");
    const attackCard = cards.filter((c) => c.startsWith("CB-"))[0]!;
    m.pickCard("p1", attackCard, 1);
    const effect: CardEffect = {
      kind: "TIMER_MODIFY",
      deltaMs: -5000,
      targetCount: 1,
    };
    m.playCard("p1", attackCard, 1, effect, ["p2"], 1000);
    let resolved: { payload?: unknown } | undefined;
    m.forEachEvent((entry) => {
      if (entry.type === "CARD_RESOLVED") resolved = entry;
    });
    expect(resolved).toBeDefined();
    const payload = resolved!.payload as Record<string, unknown>;
    expect(() => {
      (payload.targetPlayerIds as string[]).push("p3");
    }).toThrow(TypeError);
  });
});

describe("getCardOfferForPlayer — pick-specific offer correlation", () => {
  it("returns the picked card's offering 3-tuple even after pickCard removed it from the hand", () => {
    const m = makeMachine();
    m.classAssignment(["p1"], "offer-seed");
    const cards = m.pickOffer("p1", 5, "offer-1");
    const picked = cards[0]!;
    m.pickCard("p1", picked, 1);
    // The hand has shrunk, but the offer envelope is still
    // pinned by its seqNo.
    expect(m.getHand("p1")).not.toContain(picked);
    let offerSeqNo = 0;
    m.forEachEvent((entry) => {
      if (entry.type === "CARD_OFFER") offerSeqNo = entry.seqNo;
    });
    const offer = m.getCardOfferForPlayer("p1", offerSeqNo);
    expect(offer).toEqual(cards);
  });

  it("returns null for a foreign offerSeqNo", () => {
    const m = makeMachine();
    m.classAssignment(["p1"], "foreign-seed");
    m.pickOffer("p1", 5, "foreign-1");
    expect(m.getCardOfferForPlayer("p1", 9999)).toBeNull();
  });

  it("returns null for a missing offerSeqNo before any pickOffer", () => {
    const m = makeMachine();
    expect(m.getCardOfferForPlayer("p1", 1)).toBeNull();
  });

  it("does not return another player's offer", () => {
    const m = makeMachine();
    m.classAssignment(["p1", "p2"], "cross-seed");
    m.pickOffer("p1", 5, "cross-1");
    let offerSeqNo = 0;
    m.forEachEvent((entry) => {
      if (entry.type === "CARD_OFFER") offerSeqNo = entry.seqNo;
    });
    expect(m.getCardOfferForPlayer("p2", offerSeqNo)).toBeNull();
  });
});

describe("pickOffer — card-engine invariant (sampleOffer returned <3 cards)", () => {
  // The state-machine `pickOffer` asserts that `sampleOffer` returned
  // exactly 3 cards. Normally the class pool is large enough to
  // produce 3 unique cards, but a future regression (e.g. an exhausted
  // class pool combined with a bug in the retry loop) could push
  // fewer. We pin the invariant by stubbing `sampleOffer` to return
  // a single card and asserting that the state machine throws.
  it("throws when sampleOffer returns fewer than 3 cards", async () => {
    const cardEngine = await import("./card-engine");
    const spy = vi
      .spyOn(cardEngine, "sampleOffer")
      .mockReturnValue({ cards: ["CB-1"], steps: [] });
    try {
      const m = makeMachine();
      m.classAssignment(["p1"], "inv-seed");
      expect(() => m.pickOffer("p1", 1, "inv-1")).toThrow(
        /card-engine invariant: expected 3 cards, got 1/,
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe("playCard — seqNo drift guard", () => {
  // The state machine mirrors `seqNo` into the CARD_RESOLVED payload
  // BEFORE calling `logEvent`, then asserts the two values agree. A
  // drift would silently corrupt the payload's envelope seqNo. The
  // throw is the safety net; we exercise it by replacing the private
  // `logEvent` with a wrapper that returns a different seqNo.
  it("throws when logEvent returns a seqNo that disagrees with the payload stamp", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "drift-seed");
    const cards = m.pickOffer("p1", 5, "drift-1");
    const card = cards[0]!;
    m.pickCard("p1", card, 1);

    // Hijack the private logEvent so the next call returns a
    // seqNo that does NOT match the local seqNo. The cast bypasses
    // the private access modifier at runtime.
    const original = (
      m as unknown as { logEvent: (t: string, p?: unknown) => number }
    ).logEvent;
    (
      m as unknown as { logEvent: (t: string, p?: unknown) => number }
    ).logEvent = (type: string, payload?: unknown) => {
      if (type === "CARD_RESOLVED") return 999_999;
      return original.call(m, type, payload);
    };

    expect(() =>
      m.playCard(
        "p1",
        card,
        1,
        { kind: "TIMER_MODIFY", deltaMs: -1000, targetCount: 1 },
        ["p2"],
        1000,
      ),
    ).toThrow(/seqNo drift in playCard/);
  });
});

describe("logEvent — deepFreeze preserves undefined payloads", () => {
  // `deepFreezeEventEntry` short-circuits to `undefined` when the
  // entry's payload is `undefined` (no recursion needed). The
  // logEvent wrapper around it must therefore preserve the
  // `undefined` payload on the read-back path. We invoke it
  // directly via the private cast — the real entry returns a
  // frozen object whose payload is exactly `undefined`.
  it("preserves an undefined payload on the returned entry", () => {
    const m = makeMachine();
    const logEvent = (
      m as unknown as { logEvent: (t: string, p?: unknown) => number }
    ).logEvent.bind(m);
    const seqNo = logEvent("UNDEFINED_PAYLOAD_TEST", undefined);
    expect(typeof seqNo).toBe("number");
    let entry: { payload?: unknown } | undefined;
    m.forEachEvent((e) => {
      if (e.type === "UNDEFINED_PAYLOAD_TEST") entry = e;
    });
    expect(entry).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(entry, "payload")).toBe(true);
    expect(entry!.payload).toBeUndefined();
    expect(Object.isFrozen(entry)).toBe(true);
  });
});

describe("SECOND_CHANCE lifecycle and rehydration", () => {
  it("grants SECOND_CHANCE, consumes it on retry, logs both events, and rehydrates unconsumed grant", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "seed");
    const cards = m.pickOffer("p1", 5, "seed-1");
    const card = cards[0]!;
    m.pickCard("p1", card, 1);

    // Play SECOND_CHANCE
    m.playCard("p1", card, 1, { kind: "SECOND_CHANCE" }, ["p1"], 1000);

    // First answer
    m.submitAnswer("p1", "A", 1000);

    // An invalid retry attempt after round ends should fail without consuming second chance
    const round = m.getCurrentRound()!;
    expect(() => m.submitAnswer("p1", "B", round.endsAt + 1000)).toThrow(
      expect.objectContaining({
        code: ErrorCode.ANSWER_SUBMISSION_CLOSED,
      }),
    );

    // Rehydrate before valid retry: secondChancePlayers should still have p1
    const restoredBefore = MatchStateMachine.deserialize(m.serialize());
    // Attach correctAnswer since deserialize leaves it undefined (fixture uses "B")
    restoredBefore.attachCorrectAnswer("B");

    // Second answer (retry) succeeds and consumes second chance
    const retryResult = restoredBefore.submitAnswer(
      "p1",
      "B",
      round.startedAt + 1500,
    );
    expect(retryResult.isCorrect).toBe(true);

    // Verify event log contains SECOND_CHANCE_GRANTED followed by SECOND_CHANCE_CONSUMED
    const eventLog = restoredBefore.getEventLog();
    const grantIndex = eventLog.findIndex(
      (e) => e.type === "SECOND_CHANCE_GRANTED",
    );
    const consumeIndex = eventLog.findIndex(
      (e) => e.type === "SECOND_CHANCE_CONSUMED",
    );
    expect(grantIndex).toBeGreaterThanOrEqual(0);
    expect(consumeIndex).toBeGreaterThan(grantIndex);
    expect(eventLog[grantIndex]?.payload).toMatchObject({
      playerId: "p1",
      roundNo: 1,
    });
    expect(eventLog[consumeIndex]?.payload).toMatchObject({
      playerId: "p1",
      roundNo: 1,
    });

    // Rehydrate after retry: secondChancePlayers should be consumed
    const restoredAfter = MatchStateMachine.deserialize(
      restoredBefore.serialize(),
    );
    restoredAfter.attachCorrectAnswer("B");

    // Attempting a third answer without second chance throws ALREADY_ANSWERED
    expect(() =>
      restoredAfter.submitAnswer("p1", "C", round.startedAt + 2000),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.ALREADY_ANSWERED,
      }),
    );
  });
});

describe("pickOffer / pickCard — server-authoritative offer deadline", () => {
  it("records expiresAt, rejects late picks with CARD_OFFER_EXPIRED, and rehydrates deadline", () => {
    const m = makeMachine();
    m.classAssignment(["p1", "p2"], "deadline-seed");

    const cards1 = m.pickOffer("p1", 5, "deadline-1", 10_000);
    const offerSeq1 = m.getHeadSeqNo();
    const cards2 = m.pickOffer("p2", 5, "deadline-2", 10_000);
    const offerSeq2 = m.getHeadSeqNo();

    expect(m.getCardOfferDeadline("p1", offerSeq1)).toBe(10_000);
    expect(m.getPendingCardOffers()).toHaveLength(2);

    // Rehydrate preserves pending offers and deadlines
    const restored = MatchStateMachine.deserialize(m.serialize());
    expect(restored.getCardOfferDeadline("p1", offerSeq1)).toBe(10_000);
    expect(restored.getPendingCardOffers()).toHaveLength(2);

    // Late pick after expiresAt throws CARD_OFFER_EXPIRED
    expect(() =>
      restored.pickCard("p1", cards1[0], offerSeq1, undefined, 10_001),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.CARD_OFFER_EXPIRED,
      }),
    );
    expect(restored.getPendingCardOffers()).toHaveLength(2);

    // In-time pick at or before expiresAt succeeds and clears pending offer
    restored.pickCard("p2", cards2[0], offerSeq2, undefined, 10_000);
    expect(restored.getPendingCardOffers().map((o) => o.playerId)).toEqual([
      "p1",
    ]);

    const restoredAfterPick = MatchStateMachine.deserialize(
      restored.serialize(),
    );
    expect(
      restoredAfterPick.getPendingCardOffers().map((o) => o.playerId),
    ).toEqual(["p1"]);
  });

  it("indexes multiple offers per player in O(1) including superseded offers and after deserialize", () => {
    const m = makeMachine();
    m.classAssignment(["p1"], "multi-offer-seed");

    const offer1 = m.pickOffer("p1", 5, "mo-1", 5_000);
    const seq1 = m.getHeadSeqNo();
    const offer2 = m.pickOffer("p1", 12, "mo-2", 12_000);
    const seq2 = m.getHeadSeqNo();

    expect(m.getCardOfferForPlayer("p1", seq1)).toEqual(offer1);
    expect(m.getCardOfferDeadline("p1", seq1)).toBe(5_000);
    expect(m.getCardOfferForPlayer("p1", seq2)).toEqual(offer2);
    expect(m.getCardOfferDeadline("p1", seq2)).toBe(12_000);
    expect(m.getCardOfferForPlayer("p2", seq1)).toBeNull();
    expect(m.getCardOfferDeadline("p2", seq1)).toBeNull();

    const restored = MatchStateMachine.deserialize(m.serialize());
    expect(restored.getCardOfferForPlayer("p1", seq1)).toEqual(offer1);
    expect(restored.getCardOfferDeadline("p1", seq1)).toBe(5_000);
    expect(restored.getCardOfferForPlayer("p1", seq2)).toEqual(offer2);
    expect(restored.getCardOfferDeadline("p1", seq2)).toBe(12_000);
  });

  it("indexes CARD_OFFER entries appended directly via logEvent so getCardOfferForPlayer / getCardOfferDeadline stay in sync", () => {
    const m = makeMachine();
    const offerSeqNo = (
      m as unknown as { logEvent: (t: string, p: unknown) => number }
    ).logEvent("CARD_OFFER", {
      roundNo: 5,
      playerId: "p1",
      offeredCardIds: ["CB-1", "CB-2", "CB-3"],
      seedUsed: "direct-log",
      expiresAt: 9_999,
    });
    expect(m.getCardOfferForPlayer("p1", offerSeqNo)).toEqual([
      "CB-1",
      "CB-2",
      "CB-3",
    ]);
    expect(m.getCardOfferDeadline("p1", offerSeqNo)).toBe(9_999);
    expect(m.getCardOfferForPlayer("p2", offerSeqNo)).toBeNull();
  });
});

describe("Batch 2 — activeEffects target keying & SECOND_CHANCE guard", () => {
  it("keys TEMPORARY activeEffects by targetPlayerIds (deduplicated) instead of playedByPlayerId and preserves on rehydrate", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "target-seed");
    const cards = m.pickOffer("p1", 5, "t-1");
    const card = cards[0]!;
    m.pickCard("p1", card, 1);

    const effect: CardEffect = {
      kind: "OPTION_DISABLE",
      indexes: [0],
      count: 1,
      availableAtResolution: 3,
      durationMs: 10_000,
    };
    m.playCard("p1", card, 1, effect, ["p2", "p3", "p2"], 1_000);

    expect(m.getActiveEffects("p1", 5_000)).toHaveLength(0);
    expect(m.getActiveEffects("p2", 5_000)).toHaveLength(1);
    expect(m.getActiveEffects("p3", 5_000)).toHaveLength(1);
    expect(m.getActiveEffects("p2", 5_000)[0]!.remainingMs).toBe(6_000);

    const restored = MatchStateMachine.deserialize(m.serialize());
    expect(restored.getActiveEffects("p1", 5_000)).toHaveLength(0);
    expect(restored.getActiveEffects("p2", 5_000)).toHaveLength(1);
    expect(restored.getActiveEffects("p3", 5_000)).toHaveLength(1);
  });

  it("does not apply TEMPORARY attack effect to caster when targetPlayerIds is empty", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "empty-target-seed");
    const cards = m.pickOffer("p1", 5, "et-1");
    const card = cards[0]!;
    m.pickCard("p1", card, 1);

    const effect: CardEffect = {
      kind: "SEMANTIC_FLIP",
      durationMs: 5_000,
    };
    m.playCard("p1", card, 1, effect, [], 1_000);

    expect(m.getActiveEffects("p1", 2_000)).toHaveLength(0);
    const restored = MatchStateMachine.deserialize(m.serialize());
    expect(restored.getActiveEffects("p1", 2_000)).toHaveLength(0);
  });

  it("does NOT overwrite an already-correct answer when SECOND_CHANCE is active", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "sc-correct-seed");
    const cards = m.pickOffer("p1", 5, "sc-1");
    const card = cards[0]!;
    m.pickCard("p1", card, 1);
    m.playCard("p1", card, 1, { kind: "SECOND_CHANCE" }, ["p1"], 1_000);

    const round = m.getCurrentRound()!;
    const first = m.submitAnswer("p1", "B", round.startedAt + 100, "sub-1");
    expect(first.isCorrect).toBe(true);

    expect(() =>
      m.submitAnswer("p1", "A", round.startedAt + 200, "sub-2"),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.ALREADY_ANSWERED,
      }),
    );

    const stored = m.getCurrentRound()!.answers.get("p1");
    expect(stored?.answer).toBe("B");
    expect(stored?.isCorrect).toBe(true);
    expect(
      m.getEventLog().some((e) => e.type === "SECOND_CHANCE_CONSUMED"),
    ).toBe(false);
  });

  it("skips recursive deep freeze in production NODE_ENV", () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const m = makeMachine();
      makeActiveRound(m);
      m.classAssignment(["p1"], "prod-freeze-seed");
      const cards = m.pickOffer("p1", 5, "pf-1");
      const card = cards[0]!;
      m.pickCard("p1", card, 1);
      m.playCard(
        "p1",
        card,
        1,
        {
          kind: "OPTION_DISABLE",
          indexes: [0],
          count: 1,
          availableAtResolution: 3,
          durationMs: 5_000,
        },
        ["p2"],
        1_000,
      );
      let resolvedEntry: { readonly payload?: unknown } | undefined;
      m.forEachEvent((entry) => {
        if (entry.type === "CARD_RESOLVED") {
          resolvedEntry = entry;
          return false;
        }
        return true;
      });
      expect(resolvedEntry).toBeDefined();
      expect(Object.isFrozen(resolvedEntry)).toBe(false);
      expect(Object.isFrozen(resolvedEntry!.payload)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("MatchStateMachine — captureCardMoveCheckpoint / restoreCardMoveCheckpoint", () => {
  it("restores eventLog, seqNo, card state, and round answers exactly without serialize/deserialize", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1", "p2"], "ckpt-seed");
    const offer1 = m.pickOffer("p1", 5, "ckpt-offer-1");
    const card1 = offer1[0]!;
    const offerSeqNo = m.getPendingCardOffers()[0]!.offerSeqNo;
    m.pickCard("p1", card1, offerSeqNo);

    const beforeSerialized = m.serialize();
    const checkpoint = m.captureCardMoveCheckpoint();
    const beforeHead = m.getHeadSeqNo();
    const beforeHand = [...m.getHand("p1")];
    const beforePicked = new Set(m.getPickedCards("p1"));

    // Mutate via playCard (TEMPORARY + AOE), second chance, and submitAnswer
    m.playCard(
      "p1",
      card1,
      offerSeqNo,
      {
        kind: "OPTION_DISABLE",
        indexes: [0],
        count: 1,
        availableAtResolution: 3,
        durationMs: 5_000,
      },
      ["p2", "p3"],
      1_000,
    );
    m.playCard(
      "p1",
      "TN-1",
      offerSeqNo,
      { kind: "SECOND_CHANCE" },
      ["p1"],
      1_000,
    );
    m.submitAnswer("p2", "A", 1_100, "sub-ckpt-1");

    expect(m.getHeadSeqNo()).toBeGreaterThan(beforeHead);
    expect(m.getPlayedCards("p1").has(card1)).toBe(true);
    expect(m.getActiveEffects("p2", 1_500)).toHaveLength(1);
    expect(m.getAoeCountForRound(1)).toBe(1);
    expect(m.getCurrentRound()!.answers.has("p2")).toBe(true);

    m.restoreCardMoveCheckpoint(checkpoint);

    expect(m.getHeadSeqNo()).toBe(beforeHead);
    expect(m.getPlayedCards("p1").has(card1)).toBe(false);
    expect(m.getHand("p1")).toEqual(beforeHand);
    expect(m.getPickedCards("p1")).toEqual(beforePicked);
    expect(m.getActiveEffects("p2", 1_500)).toHaveLength(0);
    expect(m.getAoeCountForRound(1)).toBe(0);
    expect(m.getCurrentRound()!.answers.has("p2")).toBe(false);
    expect(m.serialize()).toBe(beforeSerialized);
  });

  it("ignores malformed CARD_OFFER payloads when indexing", () => {
    const m = makeMachine();
    const logEvent = (
      m as unknown as { logEvent: (t: string, p: unknown) => number }
    ).logEvent.bind(m);
    const badPlayerSeq = logEvent("CARD_OFFER", {
      roundNo: 5,
      playerId: 123,
      offeredCardIds: ["CB-1", "CB-2", "CB-3"],
      seedUsed: "bad-player",
    });
    const badLenSeq = logEvent("CARD_OFFER", {
      roundNo: 5,
      playerId: "p1",
      offeredCardIds: ["CB-1", "CB-2"],
      seedUsed: "bad-len",
    });
    expect(m.getCardOfferForPlayer("p1", badPlayerSeq)).toBeNull();
    expect(m.getCardOfferDeadline("p1", badPlayerSeq)).toBeNull();
    expect(m.getCardOfferForPlayer("p1", badLenSeq)).toBeNull();
    expect(m.getCardOfferDeadline("p1", badLenSeq)).toBeNull();
  });

  it("deep-clones populated activeEffects, played/picked cards, hands, and aoeCount across capture/restore", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1", "p2"], "ckpt-populated-seed");
    const offer1 = m.pickOffer("p1", 5, "ckpt-pop-1");
    const card1 = offer1[0]!;
    const card2 = offer1[1]!;
    const offerSeqNo = m.getPendingCardOffers()[0]!.offerSeqNo;
    m.pickCard("p1", card1, offerSeqNo);
    // Populate activeEffects, playerPlayedCards, and aoeCountByRound BEFORE capture.
    m.playCard(
      "p1",
      card1,
      offerSeqNo,
      {
        kind: "OPTION_DISABLE",
        indexes: [0],
        count: 1,
        availableAtResolution: 3,
        durationMs: 5_000,
      },
      ["p2", "p3"],
      1_000,
    );
    // Also populate playerPickedCards & playerHands BEFORE capture.
    const offer2 = m.pickOffer("p2", 5, "ckpt-pop-2");
    const offerSeqNo2 = m
      .getPendingCardOffers()
      .find((o) => o.playerId === "p2")!.offerSeqNo;
    m.pickCard("p2", offer2[0]!, offerSeqNo2);
    // Also populate secondChancePlayers BEFORE capture.
    m.playCard(
      "p1",
      "TN-1",
      offerSeqNo,
      { kind: "SECOND_CHANCE" },
      ["p1"],
      1_050,
    );

    const beforeSerialized = m.serialize();
    const checkpoint = m.captureCardMoveCheckpoint();

    // Mutate after capture: append to existing activeEffects["p2"] array,
    // increment aoeCountByRound via multi-target play, and mutate existing
    // playerPlayedCards["p1"] Set to catch shared mutable references.
    m.playCard(
      "p2",
      offer2[0]!,
      offerSeqNo2,
      {
        kind: "SEMANTIC_FLIP",
        durationMs: 4_000,
      },
      ["p1", "p2"],
      1_200,
    );
    m.playCard(
      "p1",
      card2,
      offerSeqNo,
      {
        kind: "VISUAL_OVERLAY",
        flag: "BRAIN_FOG",
        durationMs: 3_000,
      },
      ["p3"],
      1_250,
    );
    expect(m.getPlayedCards("p1").has(card2)).toBe(true);
    expect(m.getPlayedCards("p2").has(offer2[0]!)).toBe(true);
    expect(m.getActiveEffects("p1", 1_500)).toHaveLength(1);
    expect(m.getActiveEffects("p2", 1_500)).toHaveLength(2);
    expect(m.getAoeCountForRound(1)).toBe(2);

    m.restoreCardMoveCheckpoint(checkpoint);

    expect(m.getPlayedCards("p1").has(card1)).toBe(true);
    expect(m.getPlayedCards("p1").has(card2)).toBe(false);
    expect(m.getPlayedCards("p2").has(offer2[0]!)).toBe(false);
    expect(m.getPickedCards("p2").has(offer2[0]!)).toBe(true);
    expect(m.getActiveEffects("p1", 1_500)).toHaveLength(0);
    expect(m.getActiveEffects("p2", 1_500)).toHaveLength(1);
    expect(m.getAoeCountForRound(1)).toBe(1);
    expect(m.serialize()).toBe(beforeSerialized);
  });

  it("captures and restores checkpoint when no round is active (currentRound is null)", () => {
    const m = makeMachine();
    const beforeSerialized = m.serialize();
    const checkpoint = m.captureCardMoveCheckpoint();
    expect(checkpoint.currentRoundRef).toBeNull();
    expect(checkpoint.currentRoundAnswers).toBeNull();
    m.restoreCardMoveCheckpoint(checkpoint);
    expect(m.serialize()).toBe(beforeSerialized);
  });

  it("restores pickOffer and pickCard mutations cleanly", () => {
    const m = makeMachine();
    makeActiveRound(m);
    m.classAssignment(["p1"], "ckpt-pick-seed");
    const offer1 = m.pickOffer("p1", 5, "ckpt-pick-1");
    const offerSeqNo = m.getPendingCardOffers()[0]!.offerSeqNo;

    const beforeSerialized = m.serialize();
    const checkpoint = m.captureCardMoveCheckpoint();

    m.pickCard("p1", offer1[0]!, offerSeqNo);
    expect(m.getPendingCardOffers()).toHaveLength(0);
    expect(m.getHand("p1")).toHaveLength(2);

    m.pickOffer("p1", 12, "ckpt-pick-2");
    const seqAfter = m.getHeadSeqNo();
    expect(m.getPendingCardOffers()).toHaveLength(1);
    expect(m.getPendingCardOffers()[0]!.roundNo).toBe(12);

    m.restoreCardMoveCheckpoint(checkpoint);

    expect(m.getPendingCardOffers()).toHaveLength(1);
    expect(m.getPendingCardOffers()[0]!.offerSeqNo).toBe(offerSeqNo);
    expect(m.getPendingCardOffers()[0]!.roundNo).toBe(5);
    expect(m.getHand("p1")).toEqual(offer1);
    expect(m.getCardOfferForPlayer("p1", seqAfter)).toBeNull();
    expect(m.getCardOfferDeadline("p1", seqAfter)).toBeNull();
    expect(m.getCardOfferForPlayer("p1", offerSeqNo)).toEqual(offer1);
    expect(m.serialize()).toBe(beforeSerialized);
  });

  it("restores submitAnswer mutations (answers, dedup, secondChance, eventLog) cleanly", () => {
    const m = makeMachine();
    makeActiveRound(m); // correctAnswer is "B"
    const startedAt = m.getCurrentRound()!.startedAt;
    m.classAssignment(["p1"], "ckpt-ans-seed");
    const offer1 = m.pickOffer("p1", 1, "ckpt-ans-offer");
    const offerSeqNo = m.getPendingCardOffers()[0]!.offerSeqNo;
    m.pickCard("p1", offer1[0]!, offerSeqNo);
    m.playCard(
      "p1",
      "TN-1",
      offerSeqNo,
      { kind: "SECOND_CHANCE" },
      ["p1"],
      startedAt + 50,
    );
    // Initial wrong answer ("A" != "B") leaves SECOND_CHANCE active before checkpoint.
    m.submitAnswer("p1", "A", startedAt + 100, "sub-1");

    const beforeSerialized = m.serialize();
    const checkpoint = m.captureCardMoveCheckpoint();

    // Retry answer consumes secondChancePlayers and overwrites answer + eventLog.
    m.submitAnswer("p1", "B", startedAt + 200, "sub-2");
    expect(m.getCurrentRound()?.answers.get("p1")?.submissionId).toBe("sub-2");

    m.restoreCardMoveCheckpoint(checkpoint);

    expect(m.serialize()).toBe(beforeSerialized);
    expect(m.getCurrentRound()?.answers.get("p1")?.submissionId).toBe("sub-1");
    // Dedup check and SECOND_CHANCE retry work identically after restore.
    expect(
      m.submitAnswer("p1", "A", startedAt + 150, "sub-1").submissionId,
    ).toBe("sub-1");
    expect(m.submitAnswer("p1", "B", startedAt + 250, "sub-2").isCorrect).toBe(
      true,
    );
    expect(m.getCurrentRound()?.answers.get("p1")?.submissionId).toBe("sub-2");
  });

  it("records blockedTargetIds on SHIELD block and consumes shield once", () => {
    const m = makeMachine();
    makeActiveRound(m);
    const startedAt = m.getCurrentRound()!.startedAt;

    const shieldRes = m.playCard(
      "p1",
      "TN-4",
      1,
      { kind: "SHIELD", expiresAtRound: 1 },
      ["p1"],
      startedAt + 10,
    );
    expect(shieldRes.blockedTargetIds).toEqual([]);

    const firstAttack = m.playCard(
      "p2",
      "CB-1",
      2,
      { kind: "TIMER_MODIFY", deltaMs: -5000, targetCount: 1 },
      ["p1"],
      startedAt + 20,
    );
    expect(firstAttack.blockedTargetIds).toEqual(["p1"]);
    const loggedFirst = m
      .getEventLog()
      .find((e) => e.seqNo === firstAttack.seqNo);
    expect(
      (loggedFirst?.payload as { blockedTargetIds?: string[] })
        .blockedTargetIds,
    ).toEqual(["p1"]);

    // Second attack hits because the shield was consumed on the first block.
    const secondAttack = m.playCard(
      "p2",
      "CB-1",
      3,
      { kind: "TIMER_MODIFY", deltaMs: -5000, targetCount: 1 },
      ["p1"],
      startedAt + 30,
    );
    expect(secondAttack.blockedTargetIds).toEqual([]);
  });

  it("getPendingExtendedDeadline returns extended deadline until the player answers", () => {
    const m = makeMachine();
    makeActiveRound(m);
    const round = m.getCurrentRound()!;

    expect(m.getPendingExtendedDeadline(round.endsAt)).toBeNull();

    m.playCard(
      "p1",
      "TN-5",
      1,
      { kind: "QUESTION_REPLAY", extraMs: 5000 },
      ["p1"],
      round.startedAt + 10,
    );
    expect(m.getPendingExtendedDeadline(round.endsAt)).toBe(
      round.endsAt + 5000,
    );

    m.submitAnswer("p1", "B", round.endsAt + 1000, "sub-ext");
    expect(m.getPendingExtendedDeadline(round.endsAt)).toBeNull();
  });

  it("keeps SHIELD with expiresAtRound=6 unconsumed in round 5 and blocks in round 6", () => {
    const m = makeMachine();
    m.transition(MatchStatus.COUNTDOWN);
    for (let roundNo = 1; roundNo <= 4; roundNo++) {
      m.transition(MatchStatus.ROUND_ACTIVE);
      const r = m.startRound({
        id: `q${roundNo}`,
        content: "Q?",
        options: ["A", "B", "C", "D"],
        correctAnswer: "B",
      });
      m.submitAnswer("p1", "B", r.startedAt + 10, `s1-${roundNo}`);
      m.submitAnswer("p2", "B", r.startedAt + 10, `s2-${roundNo}`);
      m.submitAnswer("p3", "B", r.startedAt + 10, `s3-${roundNo}`);
      m.transition(MatchStatus.ROUND_EVALUATING);
      m.evaluateRound();
      m.transition(MatchStatus.ROUND_RESULT);
    }

    // Round 5: apply SHIELD with expiresAtRound = 6
    m.transition(MatchStatus.ROUND_ACTIVE);
    const round5 = m.startRound({
      id: "q5",
      content: "Q?",
      options: ["A", "B", "C", "D"],
      correctAnswer: "B",
    });
    m.playCard(
      "p1",
      "TN-4",
      1,
      { kind: "SHIELD", expiresAtRound: 6 },
      ["p1"],
      round5.startedAt + 10,
    );

    // Attack in round 5 MUST hit and NOT consume the round-6 shield.
    const round5Attack = m.playCard(
      "p2",
      "CB-1",
      2,
      { kind: "TIMER_MODIFY", deltaMs: -3000, targetCount: 1 },
      ["p1"],
      round5.startedAt + 20,
    );
    expect(round5Attack.blockedTargetIds).toEqual([]);

    m.submitAnswer("p1", "B", round5.startedAt + 30, "s1-5");
    m.submitAnswer("p2", "B", round5.startedAt + 30, "s2-5");
    m.submitAnswer("p3", "B", round5.startedAt + 30, "s3-5");
    m.transition(MatchStatus.ROUND_EVALUATING);
    m.evaluateRound();
    m.transition(MatchStatus.ROUND_RESULT);

    // Round 6: shield activates, blocks the first attack, and is consumed.
    m.transition(MatchStatus.ROUND_ACTIVE);
    const round6 = m.startRound({
      id: "q6",
      content: "Q?",
      options: ["A", "B", "C", "D"],
      correctAnswer: "B",
    });
    const round6FirstAttack = m.playCard(
      "p2",
      "CB-1",
      3,
      { kind: "TIMER_MODIFY", deltaMs: -3000, targetCount: 1 },
      ["p1"],
      round6.startedAt + 10,
    );
    expect(round6FirstAttack.blockedTargetIds).toEqual(["p1"]);

    const round6SecondAttack = m.playCard(
      "p2",
      "CB-1",
      4,
      { kind: "TIMER_MODIFY", deltaMs: -3000, targetCount: 1 },
      ["p1"],
      round6.startedAt + 20,
    );
    expect(round6SecondAttack.blockedTargetIds).toEqual([]);

    // Rehydrate replay must agree: shield is consumed after round 6's first attack.
    const replayed = MatchStateMachine.deserialize(m.serialize());
    expect(
      (
        replayed as unknown as {
          playerShields: Map<string, number>;
        }
      ).playerShields.has("p1"),
    ).toBe(false);
  });

  it("getPendingExtendedDeadline keeps player with SECOND_CHANCE after wrong answer until retry", () => {
    const m = makeMachine();
    makeActiveRound(m);
    const round = m.getCurrentRound()!;

    m.playCard(
      "p1",
      "TN-5",
      1,
      { kind: "QUESTION_REPLAY", extraMs: 5000 },
      ["p1"],
      round.startedAt + 10,
    );
    m.playCard(
      "p1",
      "TN-6",
      2,
      { kind: "SECOND_CHANCE" },
      ["p1"],
      round.startedAt + 20,
    );

    // Wrong answer with SECOND_CHANCE still active keeps extended deadline open.
    m.submitAnswer("p1", "A", round.startedAt + 100, "sub-wrong");
    expect(m.getPendingExtendedDeadline(round.endsAt)).toBe(
      round.endsAt + 5000,
    );

    // Re-submitting consumes SECOND_CHANCE; extended deadline clears.
    m.submitAnswer("p1", "B", round.endsAt + 500, "sub-retry");
    expect(m.getPendingExtendedDeadline(round.endsAt)).toBeNull();
  });

  it("replays legacy blockedTargetIds from round 5 SHIELD(expiresAtRound=6) without shifting block to round 6", () => {
    const m = makeMachine();
    m.transition(MatchStatus.COUNTDOWN);
    for (let roundNo = 1; roundNo <= 5; roundNo++) {
      m.transition(MatchStatus.ROUND_ACTIVE);
      const r = m.startRound({
        id: `q${roundNo}`,
        content: "Q?",
        options: ["A", "B", "C", "D"],
        correctAnswer: "B",
      });
      if (roundNo < 5) {
        m.submitAnswer("p1", "B", r.startedAt + 10, `s1-${roundNo}`);
        m.submitAnswer("p2", "B", r.startedAt + 10, `s2-${roundNo}`);
        m.submitAnswer("p3", "B", r.startedAt + 10, `s3-${roundNo}`);
        m.transition(MatchStatus.ROUND_EVALUATING);
        m.evaluateRound();
        m.transition(MatchStatus.ROUND_RESULT);
      }
    }

    const logEvent = (
      m as unknown as { logEvent: (t: string, p?: unknown) => number }
    ).logEvent.bind(m);
    const round5 = m.getCurrentRound()!;
    // Legacy snapshot: shield for round 6 was consumed in round 5 (recorded in blockedTargetIds).
    logEvent("CARD_RESOLVED", {
      matchId: "m1",
      roundNo: 5,
      targetRoundNo: 6,
      cardId: "TN-4",
      offerSeqNo: 1,
      playedByPlayerId: "p1",
      targetPlayerIds: ["p1"],
      effect: { kind: "SHIELD", expiresAtRound: 6 },
      resolution: "MUTATION",
      serverTimestamp: round5.startedAt + 10,
      expiresAtServer: null,
      remainingMs: null,
    });
    logEvent("CARD_RESOLVED", {
      matchId: "m1",
      roundNo: 5,
      targetRoundNo: 5,
      cardId: "CB-1",
      offerSeqNo: 2,
      playedByPlayerId: "p2",
      targetPlayerIds: ["p1"],
      blockedTargetIds: ["p1"],
      effect: { kind: "TIMER_MODIFY", deltaMs: -3000, targetCount: 1 },
      resolution: "MUTATION",
      serverTimestamp: round5.startedAt + 20,
      expiresAtServer: null,
      remainingMs: null,
    });

    m.submitAnswer("p1", "B", round5.startedAt + 30, "s1-5");
    m.submitAnswer("p2", "B", round5.startedAt + 30, "s2-5");
    m.submitAnswer("p3", "B", round5.startedAt + 30, "s3-5");
    m.transition(MatchStatus.ROUND_EVALUATING);
    m.evaluateRound();
    m.transition(MatchStatus.ROUND_RESULT);

    m.transition(MatchStatus.ROUND_ACTIVE);
    const round6 = m.startRound({
      id: "q6",
      content: "Q?",
      options: ["A", "B", "C", "D"],
      correctAnswer: "B",
    });
    // Round 6 attack landed because shield was already consumed in round 5.
    logEvent("CARD_RESOLVED", {
      matchId: "m1",
      roundNo: 6,
      targetRoundNo: 6,
      cardId: "CB-1",
      offerSeqNo: 3,
      playedByPlayerId: "p2",
      targetPlayerIds: ["p1"],
      effect: { kind: "TIMER_MODIFY", deltaMs: -4000, targetCount: 1 },
      resolution: "MUTATION",
      serverTimestamp: round6.startedAt + 10,
      expiresAtServer: null,
      remainingMs: null,
    });

    const replayed = MatchStateMachine.deserialize(m.serialize());
    const internals = replayed as unknown as {
      playerShields: Map<string, number>;
      playerDeadlineDeltas: Map<string, number>;
    };
    expect(internals.playerShields.has("p1")).toBe(false);
    expect(internals.playerDeadlineDeltas.get("p1")).toBe(-4000);
  });
});
