import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { fetchResult } from "@/lib/api/match-results";
import {
  calculatePlayerEliminatedRound,
  calculatePlayerMetrics,
  computePerformanceViewModel,
  computeWinnerViewModel,
  sortMatchPlayers,
  type PlayerMetrics,
  type SimplePlayer,
} from "@/lib/match-results-helpers";
import type {
  MatchResultApiResponse,
  PerformanceViewModel,
  ResultLoadState,
  WinnerViewModel,
} from "@/types/match-results-types";

export type {
  MatchResultApiResponse,
  PerformanceViewModel,
  ResultLoadState,
  WinnerViewModel,
};

function resolveStoredUserId(
  playerById: Map<string, SimplePlayer>,
  players: SimplePlayer[],
): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const storedUserId = localStorage.getItem("userId");
    if (storedUserId && playerById.has(storedUserId)) {
      return storedUserId;
    }
    const storedCallsign = localStorage.getItem("callsign");
    if (storedCallsign) {
      const matchedPlayers = players.filter(
        (p) => p.name?.toLowerCase() === storedCallsign.toLowerCase(),
      );
      if (matchedPlayers.length === 1 && matchedPlayers[0]) {
        return matchedPlayers[0].id;
      }
    }
  } catch {
    // ignore localStorage access errors
  }
  return null;
}

type ErrorLoadState = Exclude<ResultLoadState, "loading" | "ready">;

const HTTP_ERROR_STATES: Partial<Record<number, ErrorLoadState>> = {
  401: "unauthorized",
  403: "unauthorized",
  404: "not_found",
};

function resolveErrorLoadState(
  status: number | null,
  data: MatchResultApiResponse | null,
  wasTimeout: boolean,
): ErrorLoadState | null {
  if (wasTimeout) return "network_error";
  if (status === null) return null;
  const mapped = HTTP_ERROR_STATES[status];
  if (mapped) return mapped;
  return status < 200 || status >= 300 || !data ? "network_error" : null;
}

export function useMatchResults(matchId: string, userId: string | null) {
  const t = useTranslations("Result.fallbacks");
  const [loadState, setLoadState] = useState<ResultLoadState>("loading");
  const [payload, setPayload] = useState<MatchResultApiResponse | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    const abortController = new AbortController();

    async function fetchResults() {
      setLoadState("loading");
      try {
        const { status, data, wasTimeout } = await fetchResult(
          matchId,
          abortController.signal,
        );
        if (abortController.signal.aborted) return;

        const errorState = resolveErrorLoadState(status, data, wasTimeout);
        if (errorState) {
          setLoadState(errorState);
          return;
        }
        if (!data) return;

        setPayload(data);
        setLoadState("ready");
      } catch {
        if (!abortController.signal.aborted) {
          setLoadState("network_error");
        }
      }
    }

    void fetchResults();
    return () => abortController.abort();
  }, [matchId, retryToken]);

  const retry = () => setRetryToken((token) => token + 1);

  const players = useMemo<SimplePlayer[]>(
    () =>
      (payload?.players ?? []).map((player) => ({
        id: player.userId ?? player.user?.id ?? "",
        name: player.user?.username,
        score: player.score ?? 0,
      })),
    [payload?.players],
  );

  const rawPlayerById = useMemo(
    () =>
      new Map(
        (payload?.players ?? []).map((p) => [p.userId ?? p.user?.id ?? "", p]),
      ),
    [payload?.players],
  );

  const metricsByPlayerId = useMemo(() => {
    const map = new Map<string, PlayerMetrics>();
    for (const player of players) {
      map.set(
        player.id,
        calculatePlayerMetrics(player.id, payload?.answers, payload?.rounds),
      );
    }
    return map;
  }, [players, payload?.answers, payload?.rounds]);

  const getPlayerMetrics = useCallback(
    (playerId: string) =>
      metricsByPlayerId.get(playerId) ??
      calculatePlayerMetrics(playerId, payload?.answers, payload?.rounds),
    [metricsByPlayerId, payload?.answers, payload?.rounds],
  );

  const getPlayerEliminatedRound = useCallback(
    (playerId: string) => {
      const metrics = getPlayerMetrics(playerId);
      return calculatePlayerEliminatedRound(
        playerId,
        metrics,
        payload?.rounds?.length ?? 1,
        payload?.winnerId,
      );
    },
    [getPlayerMetrics, payload?.rounds?.length, payload?.winnerId],
  );

  const sortedPlayers = useMemo(
    () => sortMatchPlayers(players, payload, getPlayerEliminatedRound),
    [players, payload, getPlayerEliminatedRound],
  );

  const playerById = useMemo(
    () => new Map(players.map((p) => [p.id, p])),
    [players],
  );

  const playerRankById = useMemo(
    () =>
      new Map(
        (payload?.players ?? []).map((p) => {
          const id = p.userId ?? p.user?.id ?? "";
          if (p.placement !== undefined && p.placement !== null) {
            return [id, p.placement];
          }
          if (p.rank !== undefined && p.rank !== null) {
            return [id, p.rank];
          }
          const computedRank =
            sortedPlayers.findIndex((sp) => sp.id === id) + 1;
          return [id, computedRank > 0 ? computedRank : null];
        }),
      ),
    [payload?.players, sortedPlayers],
  );

  const winner = useMemo<WinnerViewModel>(
    () =>
      computeWinnerViewModel(
        payload,
        playerById,
        rawPlayerById,
        getPlayerMetrics,
        t,
      ),
    [payload, playerById, rawPlayerById, getPlayerMetrics, t],
  );

  const yourPerformance = useMemo<PerformanceViewModel>(() => {
    const effectiveUserId = userId ?? resolveStoredUserId(playerById, players);

    return computePerformanceViewModel({
      payload,
      effectiveUserId,
      playerById,
      playerRankById,
      rawPlayerById,
      sortedPlayers,
      getPlayerMetrics,
      t,
    });
  }, [
    playerById,
    playerRankById,
    rawPlayerById,
    players,
    sortedPlayers,
    payload,
    getPlayerMetrics,
    t,
    userId,
  ]);

  const winnerId = payload?.winnerId ?? null;
  const opponents = winnerId
    ? players.filter((player) => player.id !== winnerId).length
    : Math.max(0, players.length - 1);

  return { loadState, winner, yourPerformance, opponents, retry };
}
