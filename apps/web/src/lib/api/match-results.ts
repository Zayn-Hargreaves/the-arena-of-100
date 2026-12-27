import { z } from "zod";
import { apiFetch } from "@/lib/api";
import { unwrapApiData } from "@/lib/api-client";
import type { MatchResultApiResponse } from "@/types/match-results-types";

function buildRequestSignal(
  signal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cancel: () => void; wasTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal.aborted) {
    controller.abort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const timeoutId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    cancel: () => {
      window.clearTimeout(timeoutId);
      signal.removeEventListener("abort", onAbort);
    },
    wasTimeout: () => timedOut,
  };
}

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
  const unwrapped = unwrapApiData(rawJson);
  const candidate =
    typeof unwrapped === "object" &&
    unwrapped !== null &&
    !Array.isArray(unwrapped) &&
    "data" in unwrapped &&
    unwrapped.data !== undefined &&
    !("players" in unwrapped) &&
    !("success" in unwrapped)
      ? unwrapped.data
      : unwrapped;

  const parsed = matchResultSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Fetch match results with a shared AbortController covering both the network
 * phase and JSON body parsing so timeouts abort stalled body reads cleanly.
 */
export async function fetchResult(
  matchId: string,
  signal: AbortSignal,
): Promise<{
  response: Response | null;
  data: MatchResultApiResponse | null;
  wasTimeout: boolean;
}> {
  const endpoint = `/api/v1/matches/${encodeURIComponent(matchId)}/results`;
  const request = buildRequestSignal(signal, 10_000);
  try {
    const response = await apiFetch(endpoint, {
      credentials: "include",
      signal: request.signal,
    });
    if (request.signal.aborted) {
      return { response: null, data: null, wasTimeout: request.wasTimeout() };
    }
    if (!response.ok) {
      return { response, data: null, wasTimeout: false };
    }
    const rawJson: unknown = await response.json();
    const data = parseMatchResultPayload(rawJson);
    return { response, data, wasTimeout: false };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { response: null, data: null, wasTimeout: request.wasTimeout() };
    }
    throw error;
  } finally {
    request.cancel();
  }
}
