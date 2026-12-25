"use client";

import React from "react";
import { MatchStatus } from "@arena/shared";
import { ProfessorHudWidget } from "@/components/character/professor-hud-widget";
import { useRoundCountdown } from "@/hooks/use-round-countdown";
import { OpponentsSidebar, type OpponentPlayer } from "./opponents-sidebar";
import { AntiHackNote } from "./anti-hack-note";
import { LeaveMatchButton } from "./leave-match-button";

interface LiveProfessorHudWidgetProps {
  roundEndTime: number | null | undefined;
  roundDuration: number;
  matchStatus: MatchStatus | undefined;
  roundCompleted: boolean;
  activeRoundNo: number | undefined;
  timeOffsetSeconds: number;
  roomTerminated: boolean;
  hasAnswered: boolean;
  isCorrect: boolean | null;
  isEliminated: boolean;
}

function LiveProfessorHudWidget({
  roundEndTime,
  roundDuration,
  matchStatus,
  roundCompleted,
  activeRoundNo,
  timeOffsetSeconds,
  roomTerminated,
  hasAnswered,
  isCorrect,
  isEliminated,
}: Readonly<LiveProfessorHudWidgetProps>) {
  const timeLeft = useRoundCountdown({
    roundEndTime,
    roundDuration,
    matchStatus,
    roundCompleted,
    activeRoundNo,
    isStopped: roomTerminated,
  });
  const displayTimeLeft = Math.max(0, timeLeft + timeOffsetSeconds);

  return (
    <ProfessorHudWidget
      timeLeft={displayTimeLeft}
      hasAnswered={hasAnswered}
      isCorrect={isCorrect}
      isEliminated={isEliminated}
    />
  );
}

export interface GameSidebarPanelProps {
  roundEndTime: number | null | undefined;
  roundDuration: number;
  activeRoundNo: number | undefined;
  timeOffsetSeconds?: number;
  roomTerminated?: boolean;
  hasAnswered: boolean;
  isCorrect: boolean | null;
  isEliminated: boolean;
  players: OpponentPlayer[];
  userId: string | null;
  roundCompleted: boolean;
  matchStatus?: MatchStatus;
  onLeaveClick: () => void;
}

export function GameSidebarPanel({
  roundEndTime,
  roundDuration,
  activeRoundNo,
  timeOffsetSeconds = 0,
  roomTerminated = false,
  hasAnswered,
  isCorrect,
  isEliminated,
  players,
  userId,
  roundCompleted,
  matchStatus,
  onLeaveClick,
}: Readonly<GameSidebarPanelProps>) {
  return (
    <div className="lg:col-span-1 space-y-6">
      {/* Professor Exam Supervisor Widget */}
      <LiveProfessorHudWidget
        roundEndTime={roundEndTime}
        roundDuration={roundDuration}
        matchStatus={matchStatus}
        roundCompleted={roundCompleted}
        activeRoundNo={activeRoundNo}
        timeOffsetSeconds={timeOffsetSeconds}
        roomTerminated={roomTerminated}
        hasAnswered={hasAnswered}
        isCorrect={isCorrect}
        isEliminated={isEliminated}
      />

      <OpponentsSidebar players={players} userId={userId} />

      <AntiHackNote />

      <LeaveMatchButton
        onClick={onLeaveClick}
        disabled={roundCompleted || matchStatus === MatchStatus.FINISHED}
      />
    </div>
  );
}
