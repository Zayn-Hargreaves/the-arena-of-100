"use client";

import React, { useEffect, useState, type FC } from "react";
import { useTranslations } from "next-intl";
import { Gamepad } from "lucide-react";

interface LobbyCountdownOverlayProps {
  secondsRemaining: number;
  countdownEndsAt?: number | null;
  isStarting: boolean;
  isInGame: boolean;
}

export const LobbyCountdownOverlay: FC<LobbyCountdownOverlayProps> = ({
  secondsRemaining,
  countdownEndsAt,
  isStarting,
  isInGame,
}) => {
  const t = useTranslations("lobby.countdownOverlay");
  const [now, setNow] = useState(() => Date.now());

  // Isolate the 250ms countdown tick inside this leaf overlay so LobbyPage and
  // LobbyPlayerGrid (up to 100 players) do not re-render 4x/sec during countdown.
  useEffect(() => {
    if (!isStarting || !countdownEndsAt) {
      return;
    }
    setNow(Date.now());
    const interval = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => {
      window.clearInterval(interval);
    };
  }, [isStarting, countdownEndsAt]);

  if (!isStarting && !isInGame) {
    return null;
  }

  const displaySeconds = countdownEndsAt
    ? Math.ceil(Math.max(countdownEndsAt - Math.max(now, Date.now()), 0) / 1000)
    : secondsRemaining;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm animate-in fade-in duration-300">
      <div className="jelly-card p-8 rounded-3xl border-[4px] border-candy-ink bg-white shadow-[8px_8px_0_0_#2B2D42] text-center space-y-4 animate-bounce-in">
        <div className="flex justify-center">
          <Gamepad className="w-16 h-16 text-candy-mint animate-bounce stroke-[2]" />
        </div>
        <h2 className="font-display font-black text-3xl tracking-wide uppercase text-candy-ink drop-shadow-[0_2px_0_rgba(0,0,0,0.05)]">
          {isInGame ? t("inGame") : t("starting")}
        </h2>
        {isStarting && displaySeconds > 0 && (
          <div className="flex items-center justify-center gap-2">
            <span className="font-mono text-5xl font-black text-candy-pink tabular-nums">
              {displaySeconds}
            </span>
            <span className="font-display font-black text-xl text-candy-ink uppercase">
              {t("secondsUnit")}
            </span>
          </div>
        )}
        <p className="font-sans text-sm font-bold text-candy-ink/70">
          {isInGame ? t("inGameHint") : t("startingHint")}
        </p>
      </div>
    </div>
  );
};
