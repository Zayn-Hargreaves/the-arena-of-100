// ============================================================
// Daily Challenge - Shared Types & Zod Schemas
// Wire contracts shared across @arena/api and @arena/web.
// NestJS @ApiProperty DTO classes remain in @arena/api so Swagger
// metadata does not leak into this pure-shared package.
// ============================================================

import { z } from "zod";
import { UNLOCKABLE_CARD_VARIANT_KEYS } from "./cards";
import {
  DAILY_LEADERBOARD_DEFAULT_LIMIT,
  DAILY_LEADERBOARD_LIMIT_MAX,
  DAILY_LEADERBOARD_LIMIT_MIN,
  DAILY_QUESTION_COUNT,
  DATE_KEY_PATTERN,
  MAX_RESPONSE_TIME_MS,
  isRealUtcDate,
} from "./daily-config";

/** `YYYY-MM-DD` in UTC. Used as the natural key for a day's question set. */
export const dateKeySchema = z
  .string()
  .regex(DATE_KEY_PATTERN, "dateKey must be YYYY-MM-DD")
  .refine(isRealUtcDate, "dateKey must be a real calendar date")
  .describe("UTC calendar day of the challenge (YYYY-MM-DD)");

export type DateKey = z.infer<typeof dateKeySchema>;

export const dailyDifficultySchema = z.enum(["EASY", "MEDIUM", "HARD"]);
export type DailyDifficulty = z.infer<typeof dailyDifficultySchema>;

export const publicDailyQuestionSchema = z.object({
  content: z.string().min(1),
  options: z.array(z.string().min(1)).min(2),
  difficulty: dailyDifficultySchema,
  category: z.string().min(1),
});
export type PublicDailyQuestion = z.infer<typeof publicDailyQuestionSchema>;

export const dailyTodayResponseSchema = z.object({
  dateKey: dateKeySchema,
  version: z.number().int().positive(),
  questions: z.array(publicDailyQuestionSchema),
  sessionToken: z.string(),
  serverTime: z.string(),
  nextResetAt: z.string(),
  alreadyAttempted: z.boolean(),
  currentStreak: z.number().int().nonnegative().optional(),
});
export type DailyTodayResponse = z.infer<typeof dailyTodayResponseSchema>;

export const dailyAnswerInputSchema = z.object({
  /** Selected option text. Empty string = deliberately skipped. */
  answer: z.string().max(500),
  /**
   * Client-reported answer latency in ms.
   * Kept for STATISTICS ONLY — never influences scoring (server uses `elapsedMs`).
   */
  responseTimeMs: z.coerce
    .number()
    .int()
    .min(0)
    .max(MAX_RESPONSE_TIME_MS)
    .describe(
      "Client-reported answer latency in ms (stats only — never scored)",
    ),
});
export type DailyAnswerInput = z.infer<typeof dailyAnswerInputSchema>;

export const dailySubmitSchema = z.object({
  sessionToken: z.string().min(1, "sessionToken is required"),
  answers: z
    .array(dailyAnswerInputSchema)
    .length(DAILY_QUESTION_COUNT)
    .describe(`Exactly ${DAILY_QUESTION_COUNT} answers, in question order`),
});
export type DailySubmitInput = z.infer<typeof dailySubmitSchema>;

/** Per-question outcome. Revealed only in the submit response (Wordle-style). */
export const dailyAnswerResultSchema = z.object({
  answer: z.string(),
  isCorrect: z.boolean(),
  correctAnswer: z.string(),
  explanation: z.string().optional(),
  responseTimeMs: z.number().int().nonnegative(),
});
export type DailyAnswerResult = z.infer<typeof dailyAnswerResultSchema>;

export const dailySubmitResponseSchema = z.object({
  dateKey: dateKeySchema,
  version: z.number().int().positive(),
  score: z.number().int().nonnegative(),
  correctCount: z.number().int().nonnegative(),
  totalQuestions: z.number().int().positive(),
  elapsedMs: z.number().int().nonnegative().nullable(),
  streakBefore: z.number().int().nonnegative(),
  streakAfter: z.number().int().nonnegative(),
  results: z.array(dailyAnswerResultSchema),
  completedAt: z.string(),
  // `variantKey` is restricted to the unlockable subset (NEON / GOLD) —
  // `DEFAULT` is implicit and never returned by an unlock.
  unlockedVariant: z
    .object({
      cardId: z.string(),
      variantKey: z.enum(UNLOCKABLE_CARD_VARIANT_KEYS),
    })
    .optional(),
});
export type DailySubmitResponse = z.infer<typeof dailySubmitResponseSchema>;

export const dailyLeaderboardQuerySchema = z.object({
  dateKey: dateKeySchema.optional(),
  limit: z.coerce
    .number()
    .int()
    .min(DAILY_LEADERBOARD_LIMIT_MIN)
    .max(DAILY_LEADERBOARD_LIMIT_MAX)
    .default(DAILY_LEADERBOARD_DEFAULT_LIMIT)
    .describe(
      `Number of top players to return (${DAILY_LEADERBOARD_LIMIT_MIN}-${DAILY_LEADERBOARD_LIMIT_MAX}, default ${DAILY_LEADERBOARD_DEFAULT_LIMIT})`,
    ),
});
export type DailyLeaderboardQuery = z.infer<typeof dailyLeaderboardQuerySchema>;

/** Client-side request query params before server defaults are applied. */
export type DailyLeaderboardQueryInput = Partial<DailyLeaderboardQuery>;

export const dailyLeaderboardItemSchema = z.object({
  rank: z.number().int().positive(),
  userId: z.string(),
  username: z.string(),
  avatar: z.string(),
  score: z.number().int().nonnegative(),
  correctCount: z.number().int().nonnegative(),
  streakAfter: z.number().int().nonnegative(),
  completedAt: z.string(),
  cardsPlayedThisWeek: z.number().int().nonnegative(),
});
export type DailyLeaderboardItem = z.infer<typeof dailyLeaderboardItemSchema>;

export const dailyLeaderboardResponseSchema = z.object({
  dateKey: dateKeySchema,
  generatedAt: z.string(),
  cached: z.boolean(),
  items: z.array(dailyLeaderboardItemSchema),
});
export type DailyLeaderboardResponse = z.infer<
  typeof dailyLeaderboardResponseSchema
>;
