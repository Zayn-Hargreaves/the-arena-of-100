import "@testing-library/jest-dom/vitest";
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import { ProfessorAvatar } from "./professor-avatar";
import { ProfessorDialogueBox } from "./professor-dialogue-box";
import { ProfessorHudWidget } from "./professor-hud-widget";
import {
  getRandomProfessorDialogue,
  getDeterministicProfessorDialogue,
  PROFESSOR_DIALOGUES,
} from "./professor-roast-engine";
import * as roastEngine from "./professor-roast-engine";
import enMessages from "../../../messages/en.json";
import viMessages from "../../../messages/vi.json";

describe("ProfessorAvatar", () => {
  it("renders SVG with aria-hidden and focusable attributes", () => {
    const { container } = render(<ProfessorAvatar mood="idle" size="md" />);
    const svg = container.querySelector("svg.overflow-visible");
    expect(svg).toBeInTheDocument();
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).toHaveAttribute("focusable", "false");
  });

  it("renders nameplate when showNameplate is true", () => {
    render(<ProfessorAvatar showNameplate={true} />);
    expect(screen.getByText("name")).toBeInTheDocument();
  });
});

describe("ProfessorDialogueBox", () => {
  it("renders dialogue text and variant correctly without hardcoded text-candy-ink on paragraph", () => {
    render(
      <ProfessorDialogueBox
        text="Hello Student!"
        variant="chalkboard"
        tailPosition="top"
      />,
    );
    expect(screen.getByText(/Hello Student!/)).toBeInTheDocument();
    const p = screen.getByText(/Hello Student!/);
    expect(p).not.toHaveClass("text-candy-ink");
  });

  it("calls onDismiss when close button is clicked", () => {
    const onDismiss = vi.fn();
    render(<ProfessorDialogueBox text="Test" onDismiss={onDismiss} />);
    const closeBtn = screen.getByRole("button", { name: "closeDialogue" });
    fireEvent.click(closeBtn);
    expect(onDismiss).toHaveBeenCalled();
  });
});

describe("professor-roast-engine", () => {
  it("returns a valid DialogueData with key and mood", () => {
    const result = getRandomProfessorDialogue("home_greeting");
    expect(result).toHaveProperty("key");
    expect(result).toHaveProperty("mood");
    expect(result.key).toMatch(/^dialogues\.home_greeting\.\d+$/);
  });

  it("returns deterministic DialogueData for the same seed with codePointAt hashing", () => {
    const seed = "player-seed-🔥";
    const result1 = getDeterministicProfessorDialogue(
      "game_correct_answer",
      seed,
    );
    const result2 = getDeterministicProfessorDialogue(
      "game_correct_answer",
      seed,
    );
    expect(result1).toEqual(result2);
    expect(result1).toHaveProperty("key");
    expect(result1).toHaveProperty("mood");
  });

  it("ensures all dialogue keys in PROFESSOR_DIALOGUES exist in both message catalogs", () => {
    const allDialogueKeys = Object.values(PROFESSOR_DIALOGUES)
      .flat()
      .map((d) => d.key);

    for (const key of allDialogueKeys) {
      const parts = key.split(".");
      expect(parts).toHaveLength(3);
      expect(parts[0]).toBe("dialogues");
      const context = parts[1] as keyof typeof enMessages.Professor.dialogues;
      const index = parts[2];

      expect(index).toBeDefined();
      expect(index).toMatch(/^\d+$/);

      // Check en.json
      expect(enMessages.Professor.dialogues).toHaveProperty(context);
      expect(
        (enMessages.Professor.dialogues[context] as Record<string, string>)[
          index
        ],
      ).toBeDefined();

      // Check vi.json
      expect(viMessages.Professor.dialogues).toHaveProperty(context);
      expect(
        (viMessages.Professor.dialogues[context] as Record<string, string>)[
          index
        ],
      ).toBeDefined();
    }
  });

  it("ensures Professor namespace has identical non-empty keys across en/vi catalogs and no orphaned dialogue keys", () => {
    const collectLeafEntries = (
      obj: Record<string, unknown>,
      prefix = "",
    ): Array<[string, string]> => {
      const entries: Array<[string, string]> = [];
      for (const [key, value] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (
          value !== null &&
          typeof value === "object" &&
          !Array.isArray(value)
        ) {
          entries.push(
            ...collectLeafEntries(value as Record<string, unknown>, path),
          );
        } else {
          expect(typeof value).toBe("string");
          expect((value as string).trim().length).toBeGreaterThan(0);
          entries.push([path, value as string]);
        }
      }
      return entries;
    };

    const enKeys = collectLeafEntries(enMessages.Professor)
      .map(([k]) => k)
      .sort();
    const viKeys = collectLeafEntries(viMessages.Professor)
      .map(([k]) => k)
      .sort();
    expect(enKeys).toEqual(viKeys);

    const tsDialogueKeys = new Set<string>(
      Object.values(PROFESSOR_DIALOGUES)
        .flat()
        .map((d) => d.key),
    );
    const jsonDialogueKeys = enKeys
      .filter((k) => k.startsWith("dialogues."))
      .sort();
    expect(jsonDialogueKeys).toEqual([...tsDialogueKeys].sort());
  });
});

describe("ProfessorHudWidget", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders widget with simplified aria-label", () => {
    render(<ProfessorHudWidget timeLeft={10} />);
    const aside = screen.getByRole("complementary", {
      name: "professorSupervisorLabel",
    });
    expect(aside).toBeInTheDocument();
    expect(screen.getByText("supervisorTitle")).toBeInTheDocument();
  });

  it("does not overwrite manual poke immediately on timeLeft tick", async () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={10} hasAnswered={false} />,
    );

    // Poke the professor
    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    act(() => {
      pokeButton.click();
    });

    const pokedDialogue = screen.getByText(/dialogues\.game_round_start/);
    expect(pokedDialogue).toBeInTheDocument();

    // Advance 1 second and rerender with timeLeft=9
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender(<ProfessorHudWidget timeLeft={9} hasAnswered={false} />);

    // Dialogue should still be the poked dialogue, not overwritten by defaultRoundHint
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();
  });

  it("does not overwrite manual poke during last seconds until poke cooldown passes, then triggers panic", () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={10} hasAnswered={false} />,
    );

    // Poke the professor
    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    act(() => {
      pokeButton.click();
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // Rerender with timeLeft=4 (isLastSeconds=true) after 1s (cooldown still active)
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender(<ProfessorHudWidget timeLeft={4} hasAnswered={false} />);
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // Advance beyond 4000ms poke cooldown and rerender with timeLeft=3
    act(() => {
      vi.advanceTimersByTime(3500);
    });
    rerender(<ProfessorHudWidget timeLeft={3} hasAnswered={false} />);
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();
  });

  it("displays game_eliminated dialogue when isEliminated is true", () => {
    render(<ProfessorHudWidget timeLeft={10} isEliminated={true} />);
    expect(screen.getByText(/dialogues\.game_eliminated/)).toBeInTheDocument();
  });

  it("displays game_correct_answer dialogue when hasAnswered is true and isCorrect is true", () => {
    render(
      <ProfessorHudWidget timeLeft={10} hasAnswered={true} isCorrect={true} />,
    );
    expect(
      screen.getByText(/dialogues\.game_correct_answer/),
    ).toBeInTheDocument();
  });

  it("displays game_wrong_answer dialogue when hasAnswered is true and isCorrect is false", () => {
    render(
      <ProfessorHudWidget timeLeft={10} hasAnswered={true} isCorrect={false} />,
    );
    expect(
      screen.getByText(/dialogues\.game_wrong_answer/),
    ).toBeInTheDocument();
  });

  it("restores default dialogue when transitioning out of countdown state", () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={3} hasAnswered={false} />,
    );
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();

    // Transition to next round (timeLeft=10, isLastSeconds becomes false)
    rerender(<ProfessorHudWidget timeLeft={10} hasAnswered={false} />);
    expect(screen.getByText(/defaultRoundHint/)).toBeInTheDocument();
  });

  it("selects game_last_seconds dialogue once during countdown 4 -> 3 -> 2 and allows reselection in new cycle", () => {
    const spy = vi.spyOn(roastEngine, "getRandomProfessorDialogue");

    // Countdown starts at timeLeft = 4
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={4} hasAnswered={false} />,
    );

    const initialCalls = spy.mock.calls.filter(
      (call) => call[0] === "game_last_seconds",
    ).length;
    expect(initialCalls).toBe(1);
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();
    const firstDialogueText = screen.getByText(
      /dialogues\.game_last_seconds/,
    ).textContent;

    // Countdown advances to 3
    rerender(<ProfessorHudWidget timeLeft={3} hasAnswered={false} />);
    const callsAt3 = spy.mock.calls.filter(
      (call) => call[0] === "game_last_seconds",
    ).length;
    expect(callsAt3).toBe(1);
    expect(screen.getByText(/dialogues\.game_last_seconds/).textContent).toBe(
      firstDialogueText,
    );

    // Countdown advances to 2
    rerender(<ProfessorHudWidget timeLeft={2} hasAnswered={false} />);
    const callsAt2 = spy.mock.calls.filter(
      (call) => call[0] === "game_last_seconds",
    ).length;
    expect(callsAt2).toBe(1);
    expect(screen.getByText(/dialogues\.game_last_seconds/).textContent).toBe(
      firstDialogueText,
    );

    // Countdown ends and new cycle starts (timeLeft = 10)
    rerender(<ProfessorHudWidget timeLeft={10} hasAnswered={false} />);
    expect(screen.getByText(/defaultRoundHint/)).toBeInTheDocument();

    // New countdown cycle reaches <= 4 (timeLeft = 4)
    rerender(<ProfessorHudWidget timeLeft={4} hasAnswered={false} />);
    const callsInNewCycle = spy.mock.calls.filter(
      (call) => call[0] === "game_last_seconds",
    ).length;
    expect(callsInNewCycle).toBe(2);

    spy.mockRestore();
  });

  it("re-triggers poke timer when poked while timeLeft is at most 4", () => {
    render(<ProfessorHudWidget timeLeft={3} hasAnswered={false} />);

    // Initially in panic state because timeLeft=3 (<= 4)
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();

    // Poke the professor while already in last seconds
    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    act(() => {
      pokeButton.click();
    });

    // Dialogue immediately updates to poked round start dialogue
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // Advance 2000ms - poke dialogue persists and is not prematurely overwritten
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // Advance remaining 2000ms (total 4000ms) - timer fires and transitions back to last seconds
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();
  });

  it("restores default dialogue when transitioning from timeLeft=3 to timeLeft=10 during active poke cooldown", () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={3} hasAnswered={false} />,
    );

    // Poke professor at timeLeft=3
    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    act(() => {
      pokeButton.click();
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // Advance 1000ms (3000ms remaining in cooldown)
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    // Next round starts (timeLeft=10)
    rerender(<ProfessorHudWidget timeLeft={10} hasAnswered={false} />);

    // Poked dialogue is still maintained during the remaining cooldown
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // Advance remaining 3000ms cooldown
    act(() => {
      vi.advanceTimersByTime(3000);
    });

    // Default round hint dialogue is restored
    expect(screen.getByText(/defaultRoundHint/)).toBeInTheDocument();
  });

  it("resets at t=4 when poked once before countdown without a second poke", () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={10} hasAnswered={false} />,
    );

    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    act(() => {
      pokeButton.click();
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // t=1s: enters countdown (isLastSeconds=true)
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender(<ProfessorHudWidget timeLeft={4} hasAnswered={false} />);
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // t=3.9s: still within initial 4s cooldown
    act(() => {
      vi.advanceTimersByTime(2900);
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // t=4s: original reset time fires panic dialogue
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();
  });

  it("cancels effect countdown timer when poked a second time during active cooldown", () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={10} hasAnswered={false} />,
    );

    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });

    // t=0s: first poke
    act(() => {
      pokeButton.click();
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // t=1s: enters countdown -> effect schedules remaining 3s timer (for t=4s)
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    rerender(<ProfessorHudWidget timeLeft={4} hasAnswered={false} />);
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // t=2s: second poke -> must cancel the t=4s effect timer and reset to t=6s
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => {
      pokeButton.click();
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // t=4s: old t=4s timer must NOT overwrite the second poke's dialogue
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // t=6s (4s after second poke): transitions to panic dialogue
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();
  });

  it("clears poke dialogue when leaving a result state into a new round", () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={8} hasAnswered={true} isCorrect={true} />,
    );

    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    act(() => {
      pokeButton.click();
    });
    expect(
      screen.getByText(/dialogues\.game_correct_answer/),
    ).toBeInTheDocument();

    // New round starts (hasAnswered=false, isCorrect=null, timeLeft=15)
    rerender(
      <ProfessorHudWidget timeLeft={15} hasAnswered={false} isCorrect={null} />,
    );
    expect(screen.getByText(/defaultRoundHint/)).toBeInTheDocument();

    // Countdown in the new round should also show panic dialogue
    rerender(
      <ProfessorHudWidget timeLeft={3} hasAnswered={false} isCorrect={null} />,
    );
    expect(
      screen.getByText(/dialogues\.game_last_seconds/),
    ).toBeInTheDocument();
  });

  it("clears poke dialogue when a pending answer is rejected (hasAnswered reverts true -> false)", () => {
    const { rerender } = render(
      <ProfessorHudWidget timeLeft={10} hasAnswered={true} isCorrect={null} />,
    );

    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    act(() => {
      pokeButton.click();
    });
    expect(screen.getByText(/dialogues\.game_round_start/)).toBeInTheDocument();

    // Server rejects pending answer: hasAnswered reverts to false while isCorrect stays null
    rerender(
      <ProfessorHudWidget timeLeft={9} hasAnswered={false} isCorrect={null} />,
    );
    expect(screen.getByText(/defaultRoundHint/)).toBeInTheDocument();
  });

  it("uses game_wrong_answer dialogue when poked after a wrong answer", () => {
    const spy = vi.spyOn(roastEngine, "getRandomProfessorDialogue");
    render(
      <ProfessorHudWidget
        timeLeft={10}
        hasAnswered={true}
        isCorrect={false}
        isEliminated={false}
      />,
    );

    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    spy.mockClear();
    act(() => {
      pokeButton.click();
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("game_wrong_answer");
    expect(
      screen.getByText(/dialogues\.game_wrong_answer/),
    ).toBeInTheDocument();

    spy.mockRestore();
  });

  it("uses game_eliminated dialogue when poked while eliminated regardless of hasAnswered", () => {
    const spy = vi.spyOn(roastEngine, "getRandomProfessorDialogue");
    const { rerender } = render(
      <ProfessorHudWidget
        timeLeft={10}
        isEliminated={true}
        hasAnswered={false}
      />,
    );

    const pokeButton = screen.getByRole("button", { name: "pokeGameTitle" });
    spy.mockClear();
    act(() => {
      pokeButton.click();
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("game_eliminated");
    expect(screen.getByText(/dialogues\.game_eliminated/)).toBeInTheDocument();

    rerender(
      <ProfessorHudWidget
        timeLeft={10}
        isEliminated={true}
        hasAnswered={true}
      />,
    );
    spy.mockClear();
    act(() => {
      pokeButton.click();
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("game_eliminated");
    expect(screen.getByText(/dialogues\.game_eliminated/)).toBeInTheDocument();

    spy.mockRestore();
  });
});
