"use client";

import { useEffect, useState, type FC } from "react";
import { useTranslations } from "next-intl";
import { Gamepad } from "lucide-react";
import { RoomStatus } from "@arena/shared";
import { cn } from "@/lib/utils";

interface LobbyStartControlsProps {
  isHost: boolean;
  isPrivateRoom: boolean;
  canHostStart: boolean;
  roomStatus: RoomStatus;
  countdownRemainingSeconds: number;
  countdownEndsAt?: number | null;
  onStart: () => void;
}

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-candy-ink focus-visible:ring-offset-2";

const ROOM_STATUS_LABEL_KEYS: Partial<Record<RoomStatus, string>> = {
  [RoomStatus.COUNTDOWN]: "countdown",
  [RoomStatus.STARTING]: "starting",
  [RoomStatus.IN_GAME]: "inGame",
};

export const LobbyStartControls: FC<LobbyStartControlsProps> = ({
  isHost,
  isPrivateRoom,
  canHostStart,
  roomStatus,
  countdownRemainingSeconds,
  countdownEndsAt,
  onStart,
}) => {
  const t = useTranslations("lobby.startControls");
  const [now, setNow] = useState(() => Date.now());
  const isCountdownActive =
    roomStatus === RoomStatus.COUNTDOWN && Boolean(countdownEndsAt);

  useEffect(() => {
    if (!isCountdownActive || !countdownEndsAt) {
      return;
    }
    setNow(Date.now());
    const interval = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => {
      window.clearInterval(interval);
    };
  }, [isCountdownActive, countdownEndsAt]);

  if (!isHost || !isPrivateRoom) {
    return null;
  }

  const labelKey = ROOM_STATUS_LABEL_KEYS[roomStatus] ?? "waiting";
  const displaySeconds = countdownEndsAt
    ? Math.ceil(Math.max(countdownEndsAt - Math.max(now, Date.now()), 0) / 1000)
    : countdownRemainingSeconds;

  const label =
    labelKey === "countdown"
      ? t(labelKey, { seconds: displaySeconds })
      : t(labelKey);

  return (
    <button
      type="button"
      onClick={onStart}
      disabled={!canHostStart}
      aria-busy={roomStatus !== RoomStatus.WAITING ? "true" : "false"}
      className={cn(
        "w-full h-14 bg-candy-mint text-candy-ink border-[3.5px] border-candy-ink shadow-[6px_6px_0_0_#2B2D42] rounded-2xl hover:translate-y-[-2px] hover:shadow-[8px_8px_0_0_#2B2D42] active:translate-y-[4px] active:shadow-[2px_2px_0_0_#2B2D42] font-display font-black text-sm tracking-widest uppercase flex items-center justify-center cursor-pointer transition-all select-none disabled:opacity-50 disabled:cursor-not-allowed",
        FOCUS_RING,
      )}
    >
      <Gamepad className="w-5 h-5 mr-2 animate-bounce stroke-[2.5]" />
      {label}
    </button>
  );
};
