"use client";

import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DAILY_LEADERBOARD_DEFAULT_LIMIT } from "@arena/shared";
import {
  getDailyLeaderboard,
  getDailyToday,
  submitDaily,
} from "@/lib/api/daily";
import type { DailyTodayResponse } from "@arena/shared";
import type { DailySubmitInput, DailySubmitResponse } from "@/types/daily";
import { useSocketStore } from "@/stores/socket-store";

const DAILY_TODAY_KEY = ["daily", "today"] as const;
const DAILY_LEADERBOARD_KEY = ["daily", "leaderboard"] as const;

/**
 * Schedule a `resetQueries` on `DAILY_TODAY_KEY` at the moment of
 * the next daily reset. The active tab then refetches on its next
 * render so the new day's question set, session token, and
 * `alreadyAttempted` flag all come fresh from the server.
 *
 * `resetQueries` (not `removeQueries`) is required: the page pins
 * `staleTime: Infinity` and disables background refetches, so the
 * mounted observer must be explicitly notified and refetched —
 * `removeQueries` would silently drop the cache without telling the
 * page, leaving it showing yesterday's questions.
 *
 * The schedule is a one-shot — we do NOT keep a long-lived timer; the
 * side effect just queues a single `setTimeout` and unmounts.
 *
 * The delay is measured against the SERVER clock, not the client's.
 * `serverNowIso` gives us the offset (serverNow - clientNow) at fetch
 * time; without it a skewed client would reset early (still showing
 * yesterday's set as "today") or late. This mirrors what
 * `useDailyCountdown` does for the visible timer, so the countdown
 * hitting zero and the cache reset stay in agreement.
 */
function useInvalidateAtReset(
  nextResetAtIso: string | undefined,
  serverNowIso?: string,
) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!nextResetAtIso) return;
    const targetMs = new Date(nextResetAtIso).getTime();
    if (!Number.isFinite(targetMs)) return;

    // Fall back to a zero offset when the server time is missing or
    // unparseable — behaviour then matches the old client-clock path
    // rather than breaking the reset entirely.
    const serverNowMs = serverNowIso
      ? new Date(serverNowIso).getTime()
      : Number.NaN;
    const clockOffsetMs = Number.isFinite(serverNowMs)
      ? serverNowMs - Date.now()
      : 0;

    const delay = Math.max(0, targetMs - (Date.now() + clockOffsetMs));
    const id = window.setTimeout(() => {
      void queryClient.resetQueries({ queryKey: DAILY_TODAY_KEY });
    }, delay);
    return () => window.clearTimeout(id);
  }, [nextResetAtIso, serverNowIso, queryClient]);
}

/**
 * Fetches today's challenge. `staleTime: Infinity` and
 * `refetchOnWindowFocus: false` are deliberate: the server
 * pins the session start on the FIRST fetch (see
 * `apps/api/src/modules/daily/daily.service.ts`), so any
 * subsequent refetch mints a NEW `sessionToken` whose clock
 * has been reset. The session token is the only handle on the
 * measured session, so we must NOT hand the page a second one
 * while a quiz is in flight.
 *
 * A separate one-shot timer (`useInvalidateAtReset`) clears the
 * cache at `nextResetAt` so the new day's question set is
 * available without a full page reload.
 */
export function useDailyToday() {
  const accessToken = useSocketStore((state) => state.accessToken);
  // Key on the stable user identity, not the token: a token refresh
  // keeps the same user but would otherwise mint a brand-new cache
  // entry, silently re-fetching and re-minting the session token
  // mid-quiz.
  const userId = useSocketStore((state) => state.userId);

  const query = useQuery<DailyTodayResponse>({
    queryKey: [...DAILY_TODAY_KEY, userId ?? "anon"],
    queryFn: () => getDailyToday(accessToken ?? undefined),
    enabled: true,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
  });

  useInvalidateAtReset(query.data?.nextResetAt, query.data?.serverTime);

  return query;
}

interface SubmitDailyArgs {
  body: DailySubmitInput;
  /** Auth token required by the server (POST is authenticated). */
  token: string;
}

export function useSubmitDaily() {
  const queryClient = useQueryClient();

  return useMutation<DailySubmitResponse, Error, SubmitDailyArgs>({
    mutationFn: ({ body, token }) => submitDaily(body, token),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: DAILY_TODAY_KEY });
      void queryClient.invalidateQueries({ queryKey: DAILY_LEADERBOARD_KEY });
    },
  });
}

interface UseDailyLeaderboardOptions {
  dateKey?: string;
  limit?: number;
}

export function useDailyLeaderboard(options: UseDailyLeaderboardOptions = {}) {
  return useQuery({
    queryKey: [
      ...DAILY_LEADERBOARD_KEY,
      options.dateKey ?? "today",
      options.limit ?? DAILY_LEADERBOARD_DEFAULT_LIMIT,
    ],
    queryFn: () => getDailyLeaderboard(options),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
}
