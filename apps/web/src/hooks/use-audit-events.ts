"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getAuditEvents } from "@/lib/api/audit";
import type { AuditEvent, AuditEventsResponse } from "@arena/shared";
import { useSocketStore } from "@/stores/socket-store";

/**
 * Server-supported filters (get-audit-events.dto.ts): event type,
 * room id, admin user id, optional createdAt bounds (ISO strings).
 */
export interface AuditFilters {
  eventType: string;
  roomId: string;
  adminUserId: string;
  /** Inclusive lower bound on createdAt (ISO-8601 or empty). */
  createdAfter: string;
  /** Inclusive upper bound on createdAt (ISO-8601 or empty). */
  createdBefore: string;
}

const EMPTY_FILTERS: AuditFilters = {
  eventType: "",
  roomId: "",
  adminUserId: "",
  createdAfter: "",
  createdBefore: "",
};

const toIsoBound = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
};

interface UseAuditEventsOptions {
  /** Rows per page. Clamped to the backend max (100) by the DTO. */
  pageSize?: number;
  /**
   * Caller-controlled gate. Combined with the internal access-token
   * check, so the query only fires when both this flag is true AND a
   * token is available. Defaults to true so existing callers that
   * don't care about role/permission gating get the previous behavior.
   */
  enabled?: boolean;
}

/**
 * Public surface of `useAuditEvents`. Everything the page, table,
 * and filter components consume lives here so the hook can be the
 * single owner of pagination + filter state.
 *
 * `isLoading` is `isPending`-style (stays true while the query is
 * disabled with no cached data) — see the `AuditTable` prop note
 * for why we don't expose `query.isLoading` directly.
 */
export interface UseAuditEventsResult {
  events: AuditEvent[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  hasPrev: boolean;
  hasNext: boolean;
  filters: AuditFilters;
  /**
   * True until the first response arrives, even while the query is
   * disabled (no access token). Backed by TanStack Query v5's
   * `isPending`, NOT `query.isLoading` — `isLoading` is `isPending &&
   * isFetching` and would be false while disabled, which would let the
   * audit table flash the empty state before the first request is
   * permitted. Field name stays `isLoading` for the public API.
   */
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  error: unknown;
  setPage: (page: number) => void;
  nextPage: () => void;
  prevPage: () => void;
  setFilters: (filters: AuditFilters) => void;
  resetFilters: () => void;
  refetch: () => void;
}

/**
 * Data hook for the admin audit panel. Owns page + filter state so
 * the page/table/filter components stay presentational. Uses
 * offset pagination (the endpoint's model) with `keepPreviousData`
 * so paging doesn't flash an empty table between fetches.
 */
export function useAuditEvents({
  pageSize = 50,
  enabled = true,
}: UseAuditEventsOptions = {}): UseAuditEventsResult {
  const userId = useSocketStore((state) => state.userId);
  const hasAccessToken = useSocketStore((state) => Boolean(state.accessToken));

  const [page, setPage] = useState(0);
  const [filters, setFilters] = useState<AuditFilters>(EMPTY_FILTERS);

  const offset = page * pageSize;

  const query = useQuery<AuditEventsResponse>({
    // userId separates cached pages per admin identity without putting
    // the accessToken secret in the React Query cache key.
    queryKey: ["admin", "audit-events", userId, pageSize, offset, filters],
    queryFn: () => {
      const token = useSocketStore.getState().accessToken;
      return getAuditEvents(
        {
          limit: pageSize,
          offset,
          eventType: filters.eventType || undefined,
          roomId: filters.roomId || undefined,
          adminUserId: filters.adminUserId || undefined,
          createdAfter: toIsoBound(filters.createdAfter),
          createdBefore: toIsoBound(filters.createdBefore),
        },
        token ?? undefined,
      );
    },
    enabled: enabled && hasAccessToken,
    staleTime: 15_000,
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[2] === userId ? previousData : undefined,
  });

  const total = query.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));

  // Changing a filter resets to the first page — otherwise the
  // current offset could point past the end of the filtered set.
  const handleSetFilters = (next: AuditFilters) => {
    setFilters(next);
    setPage(0);
  };

  const resetFilters = () => {
    setFilters(EMPTY_FILTERS);
    setPage(0);
  };

  const handleSetPage = (next: number) => {
    // Clamp against the known page count so buttons can't scroll
    // into an empty offset. `total` may be stale mid-fetch, so we
    // still allow 0.
    const maxPage = Math.max(0, Math.ceil(total / pageSize) - 1);
    setPage(Math.min(Math.max(0, next), Math.max(maxPage, 0)));
  };

  const nextPage = () => handleSetPage(page + 1);
  const prevPage = () => handleSetPage(page - 1);

  // Guarded manual refetch. The initial query is gated on
  // `enabled && Boolean(accessToken)` (see `useQuery` above), so we
  // mirror both halves here. Without the `enabled` check, a caller
  // that flips `enabled` false (e.g. non-admin via `userRole !==
  // "ADMIN"` from the audit page) could still provoke an in-flight
  // URL build for the admin API even though the query itself
  // wouldn't fire.
  const queryRefetch = query.refetch;
  const refetch = () => {
    if (!enabled || !hasAccessToken) return;
    void queryRefetch();
  };

  return {
    events: query.data?.events ?? [],
    total,
    page,
    pageSize,
    pageCount,
    hasPrev: page > 0,
    hasNext: (page + 1) * pageSize < total,
    filters,
    isLoading: query.isPending,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
    setPage: handleSetPage,
    nextPage,
    prevPage,
    setFilters: handleSetFilters,
    resetFilters,
    refetch,
  };
}
