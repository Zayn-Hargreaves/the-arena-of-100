"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import { useTranslations } from "next-intl";
import { ProfessorAvatar } from "./professor-avatar";
import {
  getRandomProfessorDialogue,
  type ProfessorMood,
  type ProfessorDialogueKey,
} from "./professor-roast-engine";

export interface ProfessorHudWidgetProps {
  timeLeft?: number;
  hasAnswered?: boolean;
  isCorrect?: boolean | null;
  isEliminated?: boolean;
}

export const ProfessorHudWidget: React.FC<ProfessorHudWidgetProps> = ({
  timeLeft,
  hasAnswered = false,
  isCorrect = null,
  isEliminated = false,
}) => {
  const t = useTranslations("Game");
  const tProf = useTranslations("Professor");

  const [mood, setMood] = useState<ProfessorMood>("teaching");
  const [dialogueKey, setDialogueKey] = useState<
    ProfessorDialogueKey | "defaultRoundHint"
  >("defaultRoundHint");
  const lastPokeTimeRef = useRef<number | null>(null);
  const pokeResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isLastSeconds = typeof timeLeft === "number" && timeLeft <= 4;
  const stateRef = useRef({ hasAnswered, isEliminated, isLastSeconds });
  stateRef.current = { hasAnswered, isEliminated, isLastSeconds };

  const clearResetTimer = useCallback(() => {
    if (pokeResetTimerRef.current !== null) {
      clearTimeout(pokeResetTimerRef.current);
      pokeResetTimerRef.current = null;
    }
  }, []);

  const applySteadyStateDialogue = useCallback(() => {
    const {
      hasAnswered: answered,
      isEliminated: eliminated,
      isLastSeconds: lastSecs,
    } = stateRef.current;
    if (answered || eliminated) return;
    if (lastSecs) {
      const panic = getRandomProfessorDialogue("game_last_seconds");
      setMood("ticking_panic");
      setDialogueKey(panic.key);
    } else {
      setMood("teaching");
      setDialogueKey("defaultRoundHint");
    }
  }, []);

  const scheduleResetTimer = useCallback(
    (delayMs: number) => {
      clearResetTimer();
      pokeResetTimerRef.current = setTimeout(() => {
        pokeResetTimerRef.current = null;
        applySteadyStateDialogue();
      }, delayMs);
    },
    [clearResetTimer, applySteadyStateDialogue],
  );

  // Reaction to game state changes
  useEffect(() => {
    if (isEliminated) {
      const d = getRandomProfessorDialogue("game_eliminated");
      setMood(d.mood);
      setDialogueKey(d.key);
      return;
    }

    if (hasAnswered && isCorrect === true) {
      const d = getRandomProfessorDialogue("game_correct_answer");
      setMood(d.mood);
      setDialogueKey(d.key);
      return;
    }

    if (hasAnswered && isCorrect === false) {
      const d = getRandomProfessorDialogue("game_wrong_answer");
      setMood(d.mood);
      setDialogueKey(d.key);
    }
  }, [isEliminated, hasAnswered, isCorrect]);

  // Countdown and normal round timer effect
  useEffect(() => {
    clearResetTimer();
    if (hasAnswered || isEliminated) {
      return clearResetTimer;
    }

    const remainingCooldown =
      lastPokeTimeRef.current === null
        ? 0
        : 4000 - (Date.now() - lastPokeTimeRef.current);
    if (remainingCooldown > 0) {
      scheduleResetTimer(remainingCooldown);
      return clearResetTimer;
    }

    applySteadyStateDialogue();
    return clearResetTimer;
  }, [
    isLastSeconds,
    hasAnswered,
    isEliminated,
    clearResetTimer,
    scheduleResetTimer,
    applySteadyStateDialogue,
  ]);

  // Click on professor to hear a witty line
  const handlePokeProfessor = () => {
    lastPokeTimeRef.current = Date.now();
    clearResetTimer();
    const d = getRandomProfessorDialogue(
      hasAnswered ? "game_correct_answer" : "game_round_start",
    );
    setMood(d.mood);
    setDialogueKey(d.key);

    if (!hasAnswered && !isEliminated) {
      scheduleResetTimer(4000);
    }
  };

  const dialogue = dialogueKey ? tProf(dialogueKey) : "";

  return (
    <aside
      aria-label={t("professorSupervisorLabel")}
      className="flex items-center gap-3 bg-white/90 backdrop-blur-md p-2.5 md:p-3 rounded-2xl border-[3px] border-candy-ink shadow-[4px_4px_0_0_#2B2D42] max-w-sm transition-all"
    >
      <button
        type="button"
        onClick={handlePokeProfessor}
        className="cursor-pointer transition-transform active:scale-95 shrink-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-candy-pink focus-visible:ring-offset-2"
        title={tProf("pokeGameTitle")}
        aria-label={tProf("pokeGameTitle")}
      >
        <ProfessorAvatar mood={mood} size="sm" />
      </button>

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-1 mb-0.5">
          <span className="font-display font-black text-[10px] uppercase tracking-wider text-candy-pink">
            {tProf("supervisorTitle")}
          </span>
        </div>
        {dialogue && (
          <p className="font-sans font-bold text-xs text-candy-ink leading-tight line-clamp-2">
            &ldquo;{dialogue}&rdquo;
          </p>
        )}
      </div>
    </aside>
  );
};

ProfessorHudWidget.displayName = "ProfessorHudWidget";
