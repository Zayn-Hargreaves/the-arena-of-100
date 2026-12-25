import { z } from "zod";
import {
  ApiError,
  TimeoutError,
  apiGetJson,
  unwrapApiData,
} from "@/lib/api-client";
import type { MatchResultApiResponse } from "@/types/match-results-types";

const matchResultSchema = z
  .object({
    winnerId: z.string().nullish(),
    status: z.string().optional(),
    rounds: z
      .array(
        z
          .object({ id: z.string().optional(), roundNo: z.number().optional() })
          .passthrough(),
      )
      .optional(),
    answers: z
      .array(
        z
          .object({
            userId: z.string().optional(),
            roundId: z.string().optional(),
            isCorrect: z.boolean().optional(),
            responseTimeMs: z.number().optional(),
          })
          .passthrough(),
      )
      .optional(),
    players: z.array(
      z
        .object({
          userId: z.string().optional(),
          score: z.number().optional(),
          rank: z.number().nullish(),
          placement: z.number().nullish(),
          eloBefore: z.number().nullish(),
          eloAfter: z.number().nullish(),
          eloDelta: z.number().nullish(),
          user: z
            .object({
              id: z.string().optional(),
              username: z.string().optional(),
              avatar: z.string().nullish(),
              elo: z.number().optional(),
            })
            .passthrough()
            .nullish(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/**
 * Unwrap the API envelope and validate the MatchResultApiResponse contract
 * before letting useMatchResults transition to "ready".
 */
export function parseMatchResultPayload(
  rawJson: unknown,
): MatchResultApiResponse | null {
  const parsed = matchResultSchema.safeParse(unwrapApiData(rawJson));
  return parsed.success ? parsed.data : null;
}

export interface FetchMatchResult {
  status: number | null;
  data: MatchResultApiResponse | null;
  wasTimeout: boolean;
}

/**
 * Fetch match results using the shared transport client with a 10s timeout
 * covering both the network phase and JSON body parsing.
 */
export async function fetchResult(
  matchId: string,
  signal: AbortSignal,
): Promise<FetchMatchResult> {
  const endpoint = `/api/v1/matches/${encodeURIComponent(matchId)}/results`;
  try {
    const rawData = await apiGetJson<unknown>(endpoint, {
      credentials: "include",
      signal,
      timeoutMs: 10_000,
    });
    const data = parseMatchResultPayload(rawData);
    return { status: 200, data, wasTimeout: false };
  } catch (error) {
    if (error instanceof TimeoutError) {
      return { status: null, data: null, wasTimeout: true };
    }
    if (error instanceof Error && error.name === "AbortError") {
      return { status: null, data: null, wasTimeout: false };
    }
    if (error instanceof ApiError && error.status > 0) {
      return { status: error.status, data: null, wasTimeout: false };
    }
    throw error;
  }
}
