import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMatchHistory } from "./use-match-history";
import { useSocketStore } from "@/stores/socket-store";

const apiGetJsonMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api-client", () => ({
  apiGetJson: apiGetJsonMock,
}));

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value))
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(
      QueryClientProvider,
      { client: queryClient },
      children,
    );
  };
}

describe("useMatchHistory identity guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSocketStore.setState({
      userId: null,
      accessToken: null,
    });
  });

  it("does not fetch or cache history when userId does not match accessToken userId", () => {
    const tokenForB = makeJwt({ userId: "user-b", username: "Bob" });
    useSocketStore.setState({
      userId: "user-a",
      accessToken: tokenForB,
    });

    const { result } = renderHook(() => useMatchHistory({ limit: 20 }), {
      wrapper: createWrapper(),
    });

    expect(result.current.fetchStatus).toBe("idle");
    expect(apiGetJsonMock).not.toHaveBeenCalled();
  });

  it("does not fetch when accessToken is malformed", () => {
    useSocketStore.setState({
      userId: "user-a",
      accessToken: "not-a-jwt",
    });

    const { result } = renderHook(() => useMatchHistory({ limit: 20 }), {
      wrapper: createWrapper(),
    });

    expect(result.current.fetchStatus).toBe("idle");
    expect(apiGetJsonMock).not.toHaveBeenCalled();
  });

  it("fetches history when userId matches accessToken userId", async () => {
    const tokenForB = makeJwt({ userId: "user-b", username: "Bob" });
    useSocketStore.setState({
      userId: "user-b",
      accessToken: tokenForB,
    });
    apiGetJsonMock.mockResolvedValueOnce({
      items: [
        {
          matchId: "m-1",
          playedAt: "2026-12-25T00:00:00.000Z",
          roomCategory: "ALL",
          playerCount: 10,
          rank: 1,
          score: 100,
          status: "WON",
          durationSec: 60,
        },
      ],
      nextCursor: null,
      hasMore: false,
    });

    const { result } = renderHook(() => useMatchHistory({ limit: 20 }), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiGetJsonMock).toHaveBeenCalledWith(
      "/api/v1/users/me/history?limit=20",
      tokenForB,
    );
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]?.matchId).toBe("m-1");
  });
});
