// ============================================================
// Daily Challenge - Web Type Re-exports
// Wire contracts are owned by `@arena/shared` so client and API
// share a single source of truth.
// ============================================================

export type {
  DailyAnswerInput,
  DailyAnswerResult,
  DailyDifficulty,
  DailyLeaderboardItem,
  DailyLeaderboardQueryInput as DailyLeaderboardQuery,
  DailyLeaderboardResponse,
  DailySubmitInput,
  DailySubmitResponse,
  DailyTodayResponse,
  PublicDailyQuestion,
} from "@arena/shared";
