// ============================================================
// Daily Challenge - Question DTOs
// GET /daily/today response shape.
// Wire contracts live in `@arena/shared`; Swagger DTO classes live here.
// ============================================================

import { z } from "zod";
import { ApiProperty } from "@nestjs/swagger";
import {
  DAILY_QUESTION_COUNT,
  dateKeySchema,
  publicDailyQuestionSchema,
  dailyTodayResponseSchema,
  type DailyDifficulty,
  type DateKey,
  type PublicDailyQuestion,
  type DailyTodayResponse,
} from "@arena/shared";

export {
  DAILY_QUESTION_COUNT,
  dateKeySchema,
  dailyTodayResponseSchema,
  type DailyDifficulty,
  type DateKey,
  type PublicDailyQuestion,
  type DailyTodayResponse,
};

/**
 * Client-facing question schema (shared with `@arena/web`).
 * Re-exported under its historical API name `publicQuestionSchema`.
 */
export const publicQuestionSchema = publicDailyQuestionSchema;

/**
 * A stored daily question. `correctAnswer` and `explanation` live here but are
 * stripped before the set is handed to a client that has not submitted yet —
 * see `publicQuestionSchema`.
 *
 * The cross-field check matters because grading compares the submitted answer
 * against `correctAnswer`: if that value is not one of the offered options,
 * the question is unanswerable and every player fails it. Rejecting it here
 * stops such a set from being persisted by the seed or read back by the API.
 */
export const storedDailyQuestionFieldsSchema = publicDailyQuestionSchema.extend(
  {
    correctAnswer: z.string().min(1),
    explanation: z.string().optional(),
  },
);

export const storedDailyQuestionSchema = storedDailyQuestionFieldsSchema.refine(
  (question) => question.options.includes(question.correctAnswer),
  {
    message: "correctAnswer must be one of the options",
    path: ["correctAnswer"],
  },
);

export type StoredDailyQuestion = z.infer<typeof storedDailyQuestionSchema>;

/** The full stored payload of `DailyQuestion.questions`. */
export const storedDailyQuestionsSchema = z
  .array(storedDailyQuestionSchema)
  .length(DAILY_QUESTION_COUNT);

export class PublicDailyQuestionDto implements PublicDailyQuestion {
  @ApiProperty({ example: "Which planet is closest to the Sun?" })
  content!: string;

  @ApiProperty({ example: ["Mercury", "Venus", "Earth", "Mars"] })
  options!: string[];

  @ApiProperty({ enum: ["EASY", "MEDIUM", "HARD"], example: "EASY" })
  difficulty!: DailyDifficulty;

  @ApiProperty({ example: "SCIENCE" })
  category!: string;
}

export class DailyTodayResponseDto implements DailyTodayResponse {
  @ApiProperty({ example: "2026-08-09" })
  dateKey!: string;

  @ApiProperty({ example: 1, description: "Question-set version being served" })
  version!: number;

  @ApiProperty({ type: [PublicDailyQuestionDto] })
  questions!: PublicDailyQuestionDto[];

  @ApiProperty({
    example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    description:
      "Signed session token. Must be sent back with POST /daily/submit.",
  })
  sessionToken!: string;

  @ApiProperty({ example: "2026-08-09T10:15:00.000Z" })
  serverTime!: string;

  @ApiProperty({ example: "2026-08-10T00:00:00.000Z" })
  nextResetAt!: string;

  @ApiProperty({
    example: false,
    description: "true when the caller already submitted today",
  })
  alreadyAttempted!: boolean;

  @ApiProperty({
    example: 3,
    required: false,
    type: "integer",
    minimum: 0,
    description: "Current streak for authenticated user",
  })
  currentStreak?: number;
}
