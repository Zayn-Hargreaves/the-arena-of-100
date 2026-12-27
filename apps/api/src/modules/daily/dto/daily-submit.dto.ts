// ============================================================
// Daily Challenge - Submit DTOs
// POST /daily/submit request + response shape.
// Wire contracts live in `@arena/shared`; Swagger DTO classes live here.
// ============================================================

import { ApiProperty } from "@nestjs/swagger";
import {
  DAILY_QUESTION_COUNT,
  MAX_RESPONSE_TIME_MS,
  UNLOCKABLE_CARD_VARIANT_KEYS,
  dailyAnswerInputSchema,
  dailyAnswerResultSchema,
  dailySubmitResponseSchema,
  dailySubmitSchema,
  type DailyAnswerInput,
  type DailyAnswerResult,
  type DailySubmitInput,
  type DailySubmitResponse,
  type UnlockableCardVariantKey,
} from "@arena/shared";

export {
  MAX_RESPONSE_TIME_MS,
  dailyAnswerInputSchema,
  dailyAnswerResultSchema,
  dailySubmitResponseSchema,
  dailySubmitSchema,
  type DailyAnswerInput,
  type DailyAnswerResult,
  type DailySubmitInput,
  type DailySubmitResponse,
};

export class DailyAnswerInputDto implements DailyAnswerInput {
  @ApiProperty({ example: "Mercury", description: "Selected option text" })
  answer!: string;

  @ApiProperty({
    example: 4200,
    description:
      "Client-reported answer latency in ms (stats only — never scored)",
  })
  responseTimeMs!: number;
}

export class DailySubmitDto implements DailySubmitInput {
  @ApiProperty({
    example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    description: "Session token returned by GET /daily/today",
  })
  sessionToken!: string;

  @ApiProperty({
    type: [DailyAnswerInputDto],
    description: `Exactly ${DAILY_QUESTION_COUNT} answers, in question order`,
  })
  answers!: DailyAnswerInputDto[];
}

export class DailyAnswerResultDto implements DailyAnswerResult {
  @ApiProperty({ example: "Mercury" })
  answer!: string;

  @ApiProperty({ example: true })
  isCorrect!: boolean;

  @ApiProperty({ example: "Mercury" })
  correctAnswer!: string;

  @ApiProperty({ required: false, example: "Mercury orbits closest." })
  explanation?: string;

  @ApiProperty({ example: 4200 })
  responseTimeMs!: number;
}

export class DailySubmitResponseDto implements DailySubmitResponse {
  @ApiProperty({ example: "2026-08-09" })
  dateKey!: string;

  @ApiProperty({ example: 1, description: "Question-set version graded" })
  version!: number;

  @ApiProperty({ example: 850 })
  score!: number;

  @ApiProperty({ example: 4 })
  correctCount!: number;

  @ApiProperty({ example: DAILY_QUESTION_COUNT })
  totalQuestions!: number;

  @ApiProperty({
    example: 42_000,
    nullable: true,
    description:
      "Server-measured session duration (drives the speed bonus). " +
      "null when the session could not be pinned — no speed bonus either.",
  })
  elapsedMs!: number | null;

  @ApiProperty({ example: 3, description: "Streak before this attempt" })
  streakBefore!: number;

  @ApiProperty({
    example: 0,
    description: "Streak after this attempt (resets unless all correct)",
  })
  streakAfter!: number;

  @ApiProperty({ type: [DailyAnswerResultDto] })
  results!: DailyAnswerResultDto[];

  @ApiProperty({ example: "2026-08-09T10:15:00.000Z" })
  completedAt!: string;

  @ApiProperty({
    required: false,
    description:
      "Phase 3 — present when this attempt crossed a streak threshold " +
      "(7, 14, …) and the server unlocked a new card variant cosmetic.",
    example: { cardId: "CB-1", variantKey: "NEON" },
    enum: UNLOCKABLE_CARD_VARIANT_KEYS,
  })
  // Variant key is restricted to UNLOCKABLE values (`NEON` | `GOLD`).
  // Cardinality mirrors `dailySubmitResponseSchema.unlockedVariant.variantKey`.
  unlockedVariant?: {
    cardId: string;
    variantKey: UnlockableCardVariantKey;
  };
}
