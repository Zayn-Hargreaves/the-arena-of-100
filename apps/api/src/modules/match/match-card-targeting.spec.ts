import { describe, expect, it } from "vitest";
import { PlayerStatus } from "@arena/shared";
import type { MatchStateMachine } from "@arena/game-core";
import { expandCardTargets } from "./match-card-targeting";

type PseudoPlayer = { status: PlayerStatus };

function player(status: PlayerStatus): PseudoPlayer {
  return { status };
}

function buildStubStateMachine(
  roster: Record<string, PseudoPlayer>,
): MatchStateMachine {
  return {
    getState: () => ({
      players: new Map(
        Object.entries(roster).map(([id, p]) => [id, p as unknown]),
      ),
    }),
  } as unknown as MatchStateMachine;
}

describe("expandCardTargets", () => {
  it("returns [] when an explicit single-target is ineligible (DISCONNECTED)", () => {
    const sm = buildStubStateMachine({
      p1: player(PlayerStatus.ACTIVE),
      p2: player(PlayerStatus.DISCONNECTED),
    });
    const result = expandCardTargets(
      "m1",
      "CB-1" as never,
      "p1",
      "p2",
      1,
      1,
      sm,
    );
    expect(result).toEqual([]);
  });

  it("AOE path applies the shared eligibility predicate (ELIMINATED/WINNER excluded, playedBy excluded)", () => {
    const sm = buildStubStateMachine({
      p1: player(PlayerStatus.ACTIVE),
      p2: player(PlayerStatus.ELIMINATED),
      p3: player(PlayerStatus.ACTIVE),
      p4: player(PlayerStatus.WINNER),
    });
    const result = expandCardTargets(
      "m1",
      "CB-8" as never,
      "p1",
      undefined,
      1,
      1,
      sm,
    );
    expect(result.every((id) => id !== "p1")).toBe(true);
    expect(result).toContain("p3");
    expect(result).not.toContain("p2");
    expect(result).not.toContain("p4");
  });

  it("AOE path deterministically sorts unsorted eligible player ids", () => {
    const sm1 = buildStubStateMachine({
      p1: player(PlayerStatus.ACTIVE),
      p9: player(PlayerStatus.ACTIVE),
      p3: player(PlayerStatus.ACTIVE),
      p5: player(PlayerStatus.ACTIVE),
      p2: player(PlayerStatus.ACTIVE),
    });
    const sm2 = buildStubStateMachine({
      p1: player(PlayerStatus.ACTIVE),
      p2: player(PlayerStatus.ACTIVE),
      p3: player(PlayerStatus.ACTIVE),
      p5: player(PlayerStatus.ACTIVE),
      p9: player(PlayerStatus.ACTIVE),
    });

    const result1 = expandCardTargets(
      "m1",
      "CB-8" as never,
      "p1",
      undefined,
      1,
      1,
      sm1,
    );
    const result2 = expandCardTargets(
      "m1",
      "CB-8" as never,
      "p1",
      undefined,
      1,
      1,
      sm2,
    );

    expect(result1).toEqual(result2);
    expect(result1.every((id) => id !== "p1")).toBe(true);
  });

  it("handles descending and duplicate player id comparisons deterministically", () => {
    const entries: Array<[string, PseudoPlayer]> = [
      ["p9", player(PlayerStatus.ACTIVE)],
      ["p2", player(PlayerStatus.ACTIVE)],
      ["p2", player(PlayerStatus.ACTIVE)],
      ["p5", player(PlayerStatus.ACTIVE)],
      ["p1", player(PlayerStatus.ACTIVE)],
    ];
    const lookup = new Map(entries);
    const duplicateRoster = {
      getState: () => ({
        players: {
          entries: () => entries,
          get: (id: string) => lookup.get(id),
        },
      }),
    } as unknown as MatchStateMachine;

    const result = expandCardTargets(
      "m1",
      "CB-8" as never,
      "p1",
      undefined,
      1,
      1,
      duplicateRoster,
    );
    expect(result.length).toBeGreaterThan(0);
    expect(result.every((id) => ["p2", "p5", "p9"].includes(id))).toBe(true);
    expect(result).not.toContain("p1");
  });
});
