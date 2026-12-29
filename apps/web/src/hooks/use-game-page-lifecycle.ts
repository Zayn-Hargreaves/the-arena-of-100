import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "@/i18n/routing";
import { useToast } from "@/hooks/use-toast";
import { useSocketStore } from "@/stores/socket-store";
import { getClearedTerminationState } from "@/stores/socket-store.helpers";
import type { Match } from "@/stores/socket-store.types";

interface UseGamePageLifecycleOptions {
  matchId: string;
  matchStatus: Match["status"] | undefined;
  roomTerminated: boolean;
  roomTerminationMessage: string | null;
  terminatedRoomId?: string | null;
  terminatedMatchId?: string | null;
  currentRoomId?: string | null;
  requestSnapshot: (matchId: string, lastSeenSeqNo: number) => void;
  clearCountdownTimer: () => void;
}

export function useGamePageLifecycle({
  matchId,
  matchStatus,
  roomTerminated,
  roomTerminationMessage,
  terminatedRoomId = null,
  terminatedMatchId = null,
  currentRoomId = null,
  requestSnapshot,
  clearCountdownTimer,
}: UseGamePageLifecycleOptions) {
  const router = useRouter();
  const { toast } = useToast();
  const tTermination = useTranslations("Game.termination");
  const snapshotHydratedRef = useRef(false);
  const snapshotMatchIdRef = useRef<string | null>(null);
  const observedRoomByMatchRef = useRef(
    new Map<string, { roomId: string | null }>(),
  );
  const terminationNotifiedRef = useRef(false);
  const terminationRedirectRef = useRef<number | null>(null);
  const resultRedirectRef = useRef<number | null>(null);

  let matchTracker = observedRoomByMatchRef.current.get(matchId);
  if (!matchTracker) {
    matchTracker = { roomId: currentRoomId };
    observedRoomByMatchRef.current.set(matchId, matchTracker);
  } else if (currentRoomId) {
    matchTracker.roomId = currentRoomId;
  }

  const isCurrentMatchTerminated =
    roomTerminated &&
    (terminatedMatchId != null
      ? terminatedMatchId === matchId
      : terminatedRoomId != null
        ? matchTracker.roomId !== null &&
          terminatedRoomId === matchTracker.roomId
        : true);

  useEffect(() => {
    if (snapshotMatchIdRef.current !== matchId) {
      snapshotMatchIdRef.current = matchId;
      snapshotHydratedRef.current = false;
      terminationNotifiedRef.current = false;
    }
    if (snapshotHydratedRef.current || !matchId) return;
    snapshotHydratedRef.current = true;
    requestSnapshot(matchId, useSocketStore.getState().lastSeenSeqNo);
  }, [matchId, requestSnapshot]);

  useEffect(() => {
    if (!isCurrentMatchTerminated || terminationNotifiedRef.current) return;
    terminationNotifiedRef.current = true;
    clearCountdownTimer();
    if (resultRedirectRef.current !== null) {
      window.clearTimeout(resultRedirectRef.current);
      resultRedirectRef.current = null;
    }
    toast({
      title: tTermination("toastTitle"),
      description: roomTerminationMessage ?? tTermination("toastDefault"),
      variant: "error",
    });
    terminationRedirectRef.current = window.setTimeout(
      () => router.push("/"),
      1500,
    );
  }, [
    matchId,
    isCurrentMatchTerminated,
    roomTerminationMessage,
    router,
    toast,
    tTermination,
    clearCountdownTimer,
  ]);

  useEffect(() => {
    const trackerForMatch = matchTracker;
    const trackersMap = observedRoomByMatchRef.current;
    trackersMap.set(matchId, trackerForMatch);
    return () => {
      if (terminationRedirectRef.current !== null) {
        window.clearTimeout(terminationRedirectRef.current);
        terminationRedirectRef.current = null;
      }
      terminationNotifiedRef.current = false;
      const state = useSocketStore.getState();
      const matchesThisMatch =
        state.terminatedMatchId != null
          ? state.terminatedMatchId === matchId
          : state.terminatedRoomId != null
            ? trackerForMatch.roomId !== null &&
              state.terminatedRoomId === trackerForMatch.roomId
            : true;
      if (matchesThisMatch) {
        const cleared = getClearedTerminationState(state);
        if (cleared) {
          useSocketStore.setState(cleared);
        }
      }
      if (trackersMap.get(matchId) === trackerForMatch) {
        trackersMap.delete(matchId);
      }
    };
  }, [matchId, matchTracker]);

  useEffect(() => {
    if (matchStatus !== "FINISHED" || isCurrentMatchTerminated) return;
    resultRedirectRef.current = window.setTimeout(
      () => router.push(`/result/${matchId}`),
      3000,
    );
    return () => {
      if (resultRedirectRef.current !== null) {
        window.clearTimeout(resultRedirectRef.current);
        resultRedirectRef.current = null;
      }
    };
  }, [matchStatus, matchId, isCurrentMatchTerminated, router]);
}
