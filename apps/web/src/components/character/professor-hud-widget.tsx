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

type HudDialogueState = {
  mood: ProfessorMood;
  key: ProfessorDialogueKey | "defaultRoundHint";
};

type SteadyStateKey =
  | "default"
  | "game_last_seconds"
  | "game_eliminated"
  | "game_correct_answer"
  | "game_wrong_answer";

const DEFAULT_DIALOGUE: HudDialogueState = {
  mood: "teaching",
  key: "defaultRoundHint",
};

function resolveSteadyStateKey(
  isEliminated: boolean,
  hasAnswered: boolean,
  isCorrect: boolean | null,
  isLastSeconds: boolean,
  fallbackKey: SteadyStateKey = "default",
): SteadyStateKey {
  if (isEliminated) return "game_eliminated";
  if (hasAnswered) {
    if (isCorrect === true) return "game_correct_answer";
    if (isCorrect === false) return "game_wrong_answer";
    return fallbackKey;
  }
  return isLastSeconds ? "game_last_seconds" : "default";
}

function pickDialogueForState(key: SteadyStateKey): HudDialogueState {
  if (key === "default") return DEFAULT_DIALOGUE;
  const dialogue = getRandomProfessorDialogue(key);
  return {
    mood: key === "game_last_seconds" ? "ticking_panic" : dialogue.mood,
    key: dialogue.key,
  };
}

export const ProfessorHudWidget: React.FC<ProfessorHudWidgetProps> = ({
  timeLeft,
  hasAnswered = false,
  isCorrect = null,
  isEliminated = false,
}) => {
  const t = useTranslations("Game");
  const tProf = useTranslations("Professor");

  const isLastSeconds = typeof timeLeft === "number" && timeLeft <= 4;
  const [steadyState, setSteadyState] = useState<{
    key: SteadyStateKey;
    dialogue: HudDialogueState;
  }>(() => {
    const initialKey = resolveSteadyStateKey(
      isEliminated,
      hasAnswered,
      isCorrect,
      isLastSeconds,
    );
    return {
      key: initialKey,
      dialogue: pickDialogueForState(initialKey),
    };
  });
  const [pokeDialogue, setPokeDialogue] = useState<HudDialogueState | null>(
    null,
  );
  const pokeResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearResetTimer = useCallback(() => {
    if (pokeResetTimerRef.current !== null) {
      clearTimeout(pokeResetTimerRef.current);
      pokeResetTimerRef.current = null;
    }
  }, []);

  // Clean up any pending poke reset timer on unmount
  useEffect(() => clearResetTimer, [clearResetTimer]);

  const [prevHasAnswered, setPrevHasAnswered] = useState(hasAnswered);
  const isAnswerReverted = prevHasAnswered && !hasAnswered;
  if (prevHasAnswered !== hasAnswered) {
    setPrevHasAnswered(hasAnswered);
  }

  const nextSteadyKey = resolveSteadyStateKey(
    isEliminated,
    hasAnswered,
    isCorrect,
    isLastSeconds,
    steadyState.key,
  );

  const isLeavingResultState =
    nextSteadyKey !== steadyState.key &&
    (nextSteadyKey === "default" || nextSteadyKey === "game_last_seconds") &&
    (steadyState.key === "game_correct_answer" ||
      steadyState.key === "game_wrong_answer");

  const shouldClearPoke =
    pokeDialogue !== null &&
    (isAnswerReverted ||
      (nextSteadyKey !== steadyState.key &&
        (nextSteadyKey === "game_eliminated" ||
          nextSteadyKey === "game_correct_answer" ||
          nextSteadyKey === "game_wrong_answer" ||
          isLeavingResultState)));

  if (nextSteadyKey !== steadyState.key) {
    setSteadyState({
      key: nextSteadyKey,
      dialogue: pickDialogueForState(nextSteadyKey),
    });
  }

  if (shouldClearPoke) {
    setPokeDialogue(null);
  }

  // Click on professor to hear a witty line
  const handlePokeProfessor = () => {
    clearResetTimer();
    const d = getRandomProfessorDialogue(
      isEliminated
        ? "game_eliminated"
        : hasAnswered
          ? isCorrect === true
            ? "game_correct_answer"
            : isCorrect === false
              ? "game_wrong_answer"
              : "game_round_start"
          : "game_round_start",
    );
    setPokeDialogue({ mood: d.mood, key: d.key });

    if (!hasAnswered && !isEliminated) {
      pokeResetTimerRef.current = setTimeout(() => {
        pokeResetTimerRef.current = null;
        setPokeDialogue(null);
      }, 4000);
    }
  };

  const activeDialogue = pokeDialogue ?? steadyState.dialogue;
  const dialogue = activeDialogue.key ? tProf(activeDialogue.key) : "";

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
        <ProfessorAvatar mood={activeDialogue.mood} size="sm" />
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
