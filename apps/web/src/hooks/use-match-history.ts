"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { apiGetJson } from "@/lib/api-client";
import { useSocketStore } from "@/stores/socket-store";

export interface MatchHistoryItem {
  matchId: string;
  playedAt: string;
  roomCategory: string;
  playerCount: number;
  rank: number;
  score: number;
  status: "WON" | "ELIMINATED" | "ABANDONED";
  durationSec: number;
  eloDelta?: number | null;
}

interface MatchHistoryPage {
  items: MatchHistoryItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

interface UseMatchHistoryOptions {
  limit?: number;
}

function decodeJwtUserId(token: string | null): string | null {
  if (!token) return null;
  const segments = token.split(".");
  if (segments.length !== 3) return null;
  try {
    const base64 = segments[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const decoded = JSON.parse(atob(padded)) as { userId?: unknown };
    return typeof decoded.userId === "string" && decoded.userId.length > 0
      ? decoded.userId
      : null;
  } catch {
    return null;
  }
}

export function useMatchHistory({ limit = 20 }: UseMatchHistoryOptions = {}) {
  const userId = useSocketStore((state) => state.userId);
  const accessToken = useSocketStore((state) => state.accessToken);
  const tokenUserId = decodeJwtUserId(accessToken);
  const isIdentityAligned = Boolean(
    userId && accessToken && tokenUserId === userId,
  );

  const query = useInfiniteQuery({
    queryKey: ["profile", "history", userId, limit],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(limit) });

      if (pageParam) {
        params.set("cursor", pageParam);
      }

      return apiGetJson<MatchHistoryPage>(
        `/api/v1/users/me/history?${params.toString()}`,
        accessToken ?? undefined,
      );
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? lastPage.nextCursor : undefined,
    enabled: isIdentityAligned,
    staleTime: 30_000,
  });

  return {
    ...query,
    items: query.data?.pages.flatMap((page) => page.items) ?? [],
  };
}
