"use client";

import { useEffect, useState } from "react";
import { MatchStatus } from "@arena/shared";
import { calculateRemainingSeconds } from "@/lib/game-round-helpers";

interface UseRoundCountdownOptions {
  roundEndTime: number | null | undefined;
  roundDuration: number;
  matchStatus: MatchStatus | undefined;
  roundCompleted: boolean;
  activeRoundNo: number | undefined;
  isStopped?: boolean;
}

export function useRoundCountdown({
  roundEndTime,
  roundDuration,
  matchStatus,
  roundCompleted,
  activeRoundNo,
  isStopped = false,
}: UseRoundCountdownOptions): number {
  const [timeLeft, setTimeLeft] = useState(roundDuration);

  useEffect(() => {
    if (
      matchStatus !== MatchStatus.ROUND_ACTIVE ||
      roundCompleted ||
      isStopped
    ) {
      return undefined;
    }
    const computeTimeLeft = () =>
      calculateRemainingSeconds(roundEndTime, roundDuration);
    setTimeLeft(computeTimeLeft());
    const interval = setInterval(() => {
      setTimeLeft(computeTimeLeft());
    }, 1000);
    return () => clearInterval(interval);
  }, [
    roundEndTime,
    roundDuration,
    matchStatus,
    roundCompleted,
    activeRoundNo,
    isStopped,
  ]);

  return timeLeft;
}
