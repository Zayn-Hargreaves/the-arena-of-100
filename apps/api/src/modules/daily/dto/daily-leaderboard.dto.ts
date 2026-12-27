// ============================================================
// Daily Challenge - Leaderboard DTOs
// GET /daily/leaderboard query + response shape.
// Wire contracts live in `@arena/shared`; Swagger DTO classes live here.
// ============================================================

import { ApiProperty } from "@nestjs/swagger";
import {
  DAILY_LEADERBOARD_DEFAULT_LIMIT,
  DAILY_LEADERBOARD_LIMIT_MAX,
  DAILY_LEADERBOARD_LIMIT_MIN,
  dailyLeaderboardItemSchema,
  dailyLeaderboardQuerySchema,
  dailyLeaderboardResponseSchema,
  type DailyLeaderboardItem,
  type DailyLeaderboardQuery,
  type DailyLeaderboardResponse,
} from "@arena/shared";

export {
  DAILY_LEADERBOARD_DEFAULT_LIMIT,
  dailyLeaderboardItemSchema,
  dailyLeaderboardQuerySchema,
  dailyLeaderboardResponseSchema,
  type DailyLeaderboardItem,
  type DailyLeaderboardQuery,
  type DailyLeaderboardResponse,
};

export class DailyLeaderboardQueryDto implements DailyLeaderboardQuery {
  @ApiProperty({
    required: false,
    example: "2026-08-09",
    description: "UTC day to rank. Defaults to today.",
  })
  dateKey?: string;

  @ApiProperty({
    required: false,
    default: DAILY_LEADERBOARD_DEFAULT_LIMIT,
    minimum: DAILY_LEADERBOARD_LIMIT_MIN,
    maximum: DAILY_LEADERBOARD_LIMIT_MAX,
    description: `Number of top players to return (${DAILY_LEADERBOARD_LIMIT_MIN}-${DAILY_LEADERBOARD_LIMIT_MAX})`,
  })
  limit!: number;
}

export class DailyLeaderboardItemDto implements DailyLeaderboardItem {
  @ApiProperty({ example: 1, description: "1-based rank by score desc" })
  rank!: number;

  @ApiProperty({ example: "ckl5g2x1y0000abcd1234efgh" })
  userId!: string;

  @ApiProperty({ example: "Zero_Cool" })
  username!: string;

  @ApiProperty({ example: "jellyfrog" })
  avatar!: string;

  @ApiProperty({ example: 1000 })
  score!: number;

  @ApiProperty({ example: 5 })
  correctCount!: number;

  @ApiProperty({ example: 7 })
  streakAfter!: number;

  @ApiProperty({ example: "2026-08-09T10:15:00.000Z" })
  completedAt!: string;

  @ApiProperty({
    example: 12,
    description:
      "Phase 3 — CARD_RESOLVED events triggered by this user across " +
      "FINISHED matches in the rolling 7-day window ending today",
  })
  cardsPlayedThisWeek!: number;
}

export class DailyLeaderboardResponseDto implements DailyLeaderboardResponse {
  @ApiProperty({ example: "2026-08-09" })
  dateKey!: string;

  @ApiProperty({ example: "2026-08-09T10:16:00.000Z" })
  generatedAt!: string;

  @ApiProperty({
    example: false,
    description: "true = served from Redis cache",
  })
  cached!: boolean;

  @ApiProperty({ type: [DailyLeaderboardItemDto] })
  items!: DailyLeaderboardItemDto[];
}
