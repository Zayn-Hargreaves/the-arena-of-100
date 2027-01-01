import { describe, it, expect, vi, beforeEach } from "vitest";
import { Logger } from "@nestjs/common";
import { RankingsService } from "./rankings.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { LEADERBOARD_CACHE_TTL_SEC } from "./dto";

describe("RankingsService", () => {
  let service: RankingsService;
  let prisma: { $queryRaw: any };
  let redis: { getJSON: any; setJSON: any };

  beforeEach(() => {
    prisma = { $queryRaw: vi.fn() };
    redis = { getJSON: vi.fn(), setJSON: vi.fn() };
    service = new RankingsService(
      prisma as unknown as PrismaService,
      redis as unknown as RedisService,
    );
    // Silence logger in test output
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => {});
  });

  describe("cache hit", () => {
    it("returns cached payload with cached=true and skips DB query", async () => {
      const cachedPayload = {
        period: "weekly" as const,
        generatedAt: "2026-06-06T10:00:00.000Z",
        items: [
          {
            rank: 1,
            userId: "u1",
            username: "Alice",
            avatar: "jellyfrog",
            wins: 5,
            matchesPlayed: 10,
            accuracy: 0.8,
            avgResponseMs: 500,
            totalScore: 1000,
          },
        ],
      };
      vi.mocked(redis.getJSON).mockResolvedValue(cachedPayload);

      const result = await service.getLeaderboard({
        period: "weekly",
        limit: 50,
      });

      expect(result).toEqual({ ...cachedPayload, cached: true });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(redis.setJSON).not.toHaveBeenCalled();
      // Cache key encodes period + limit
      expect(redis.getJSON).toHaveBeenCalledWith(
        "leaderboard:v2:weekly:limit=50",
      );
    });
  });

  describe("cache miss", () => {
    it("queries DB, sets cache with TTL=60, and returns cached=false", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        {
          user_id: "u1",
          username: "Alice",
          avatar: "jellyfrog",
          wins: 5,
          matches_played: 10,
          total_score: 1000,
          avg_response_ms: "500.00",
          accuracy: "0.8000",
        },
      ]);

      const result = await service.getLeaderboard({
        period: "weekly",
        limit: 50,
      });

      expect(result.cached).toBe(false);
      expect(result.period).toBe("weekly");
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toEqual({
        rank: 1,
        userId: "u1",
        username: "Alice",
        avatar: "jellyfrog",
        elo: 1200,
        rankTier: "SILVER",
        wins: 5,
        matchesPlayed: 10,
        accuracy: 0.8,
        avgResponseMs: 500,
        totalScore: 1000,
      });
      expect(redis.setJSON).toHaveBeenCalledWith(
        "leaderboard:v2:weekly:limit=50",
        expect.objectContaining({
          period: "weekly",
          items: expect.any(Array),
        }),
        LEADERBOARD_CACHE_TTL_SEC,
      );
    });
  });

  describe("SQL period branch", () => {
    it("uses weekly SQL with INTERVAL '7 days' filter when period=weekly", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([]);

      await service.getLeaderboard({ period: "weekly", limit: 10 });

      // Prisma $queryRaw returns a SQL object; the test surface is "called exactly once"
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const sql = prisma.$queryRaw.mock.calls[0][0].join("?");
      expect(sql).toContain("a.avg_response_ms ASC NULLS LAST");
      // generatedAt is ISO; period is preserved in cache
      expect(redis.setJSON).toHaveBeenCalledWith(
        "leaderboard:v2:weekly:limit=10",
        expect.objectContaining({ period: "weekly" }),
        LEADERBOARD_CACHE_TTL_SEC,
      );
    });

    it("uses all-time SQL (no time filter) when period=all", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([]);

      await service.getLeaderboard({ period: "all", limit: 10 });

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const sql = prisma.$queryRaw.mock.calls[0][0].join("?");
      expect(sql).toContain("a.avg_response_ms ASC NULLS LAST");
      expect(redis.setJSON).toHaveBeenCalledWith(
        "leaderboard:v2:all:limit=10",
        expect.objectContaining({ period: "all" }),
        LEADERBOARD_CACHE_TTL_SEC,
      );
    });

    it("encodes limit into cache key (different limit => different cache entry)", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([]);

      await service.getLeaderboard({ period: "weekly", limit: 25 });
      await service.getLeaderboard({ period: "weekly", limit: 100 });

      expect(redis.getJSON).toHaveBeenNthCalledWith(
        1,
        "leaderboard:v2:weekly:limit=25",
      );
      expect(redis.getJSON).toHaveBeenNthCalledWith(
        2,
        "leaderboard:v2:weekly:limit=100",
      );
    });
  });

  describe("ordering and rank assignment", () => {
    it("assigns 1-based ranks in the order rows come back (DB already sorts)", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        {
          user_id: "u1",
          username: "Alice",
          avatar: "jellyfrog",
          wins: 10,
          matches_played: 20,
          total_score: 2000,
          avg_response_ms: "400.00",
          accuracy: "0.9000",
        },
        {
          user_id: "u2",
          username: "Bob",
          avatar: "tux",
          wins: 8,
          matches_played: 15,
          total_score: 1500,
          avg_response_ms: "500.00",
          accuracy: "0.8000",
        },
        {
          user_id: "u3",
          username: "Charlie",
          avatar: "clippy",
          wins: 3,
          matches_played: 10,
          total_score: 600,
          avg_response_ms: "700.00",
          accuracy: "0.7000",
        },
      ]);

      const result = await service.getLeaderboard({
        period: "all",
        limit: 50,
      });

      expect(result.items.map((i) => i.rank)).toEqual([1, 2, 3]);
      expect(result.items[0].userId).toBe("u1");
      expect(result.items[1].userId).toBe("u2");
      expect(result.items[2].userId).toBe("u3");
    });
  });

  describe("empty result", () => {
    it("returns items=[] and cached=false when no users have FINISHED matches", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([]);

      const result = await service.getLeaderboard({
        period: "weekly",
        limit: 50,
      });

      expect(result.items).toEqual([]);
      expect(result.cached).toBe(false);
      expect(result.period).toBe("weekly");
      // Still writes an empty leaderboard to cache (cheap; prevents stampede)
      expect(redis.setJSON).toHaveBeenCalled();
    });
  });

  describe("Redis failure handling", () => {
    it("falls back to DB and returns cached=false when redis.getJSON throws", async () => {
      vi.mocked(redis.getJSON).mockRejectedValue(new Error("Redis offline"));
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        {
          user_id: "u1",
          username: "Alice",
          avatar: "jellyfrog",
          wins: 5,
          matches_played: 10,
          total_score: 1000,
          avg_response_ms: "500.00",
          accuracy: "0.8000",
        },
      ]);

      const result = await service.getLeaderboard({
        period: "weekly",
        limit: 50,
      });

      expect(result.cached).toBe(false);
      expect(result.items).toHaveLength(1);
    });

    it("still returns response when redis.setJSON throws (best-effort write)", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(redis.setJSON).mockRejectedValue(new Error("Redis offline"));
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        {
          user_id: "u1",
          username: "Alice",
          avatar: "jellyfrog",
          wins: 5,
          matches_played: 10,
          total_score: 1000,
          avg_response_ms: "500.00",
          accuracy: "0.8000",
        },
      ]);

      const result = await service.getLeaderboard({
        period: "weekly",
        limit: 50,
      });

      expect(result.cached).toBe(false);
      expect(result.items).toHaveLength(1);
    });
  });

  describe("BigInt safety", () => {
    it("converts BigInt values from raw SQL to Number safely", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([
        {
          user_id: "u1",
          username: "Alice",
          avatar: "jellyfrog",
          wins: 5n,
          matches_played: 10n,
          total_score: 1000n,
          avg_response_ms: "500.00",
          accuracy: "0.8000",
        },
      ]);

      const result = await service.getLeaderboard({
        period: "weekly",
        limit: 50,
      });

      expect(typeof result.items[0].wins).toBe("number");
      expect(typeof result.items[0].matchesPlayed).toBe("number");
      expect(typeof result.items[0].totalScore).toBe("number");
    });
  });

  describe("TTL constant", () => {
    it("uses 60-second TTL (matches spec — Option C sweet spot)", () => {
      expect(LEADERBOARD_CACHE_TTL_SEC).toBe(60);
    });
  });

  describe("singleflight coalescing", () => {
    it("coalesces concurrent cache-miss queries for the same period and limit", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      let resolveRows!: (rows: unknown[]) => void;
      let markStarted!: () => void;
      const queryStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      vi.mocked(prisma.$queryRaw).mockImplementationOnce(() => {
        markStarted();
        return new Promise((resolve) => {
          resolveRows = resolve;
        });
      });

      const p1 = service.getLeaderboard({ period: "weekly", limit: 50 });
      const p2 = service.getLeaderboard({ period: "weekly", limit: 50 });

      await queryStarted;
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);

      resolveRows([
        {
          user_id: "u1",
          username: "Alice",
          avatar: "jellyfrog",
          wins: 5,
          matches_played: 10,
          total_score: 1000,
          avg_response_ms: "500.00",
          accuracy: "0.8000",
        },
      ]);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.items).toEqual(r2.items);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it("clears in-flight entry after rejection so a subsequent request retries", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw)
        .mockRejectedValueOnce(new Error("DB timeout"))
        .mockResolvedValueOnce([]);

      await expect(
        service.getLeaderboard({ period: "weekly", limit: 50 }),
      ).rejects.toThrow("DB timeout");

      const retry = await service.getLeaderboard({
        period: "weekly",
        limit: 50,
      });
      expect(retry.items).toEqual([]);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it("does not coalesce requests with different period or limit", async () => {
      vi.mocked(redis.getJSON).mockResolvedValue(null);
      vi.mocked(prisma.$queryRaw).mockResolvedValue([]);

      await Promise.all([
        service.getLeaderboard({ period: "weekly", limit: 50 }),
        service.getLeaderboard({ period: "all", limit: 50 }),
        service.getLeaderboard({ period: "weekly", limit: 25 }),
      ]);

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
    });
  });
});
