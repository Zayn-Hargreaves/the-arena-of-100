// ============================================================
// Daily Challenge Configuration Constants
// ============================================================
//
// Single source of truth for the Daily Challenge's fixed shape,
// shared by the API (question-set validation, seeding) and the web
// client (leaderboard denominators, share cards).
//
// Kept in its own file — not in `index.ts` — so the API's Zod DTOs
// can import it without pulling the whole barrel, matching the
// pattern already used by `game-config.ts`.

/**
 * Number of questions in a daily set.
 *
 * The API enforces this exactly (`dailyQuestionSetSchema` uses
 * `.length(DAILY_QUESTION_COUNT)`), so a stored attempt always has
 * this many answers.
 *
 * NOTE: surfaces that receive a per-response count from the server —
 * `DailySubmitResponse.totalQuestions`, `DailyTodayResponse.questions`
 * — must prefer that value over this constant. Use this only where no
 * server-supplied count exists, such as the leaderboard row, whose
 * payload carries `correctCount` without a denominator.
 */
export const DAILY_QUESTION_COUNT = 5;

/**
 * Upper bound on a single answer's client-reported response time (ms).
 * Stored for statistics only — never influences scoring.
 */
export const MAX_RESPONSE_TIME_MS = 5 * 60_000; // 5 minutes

/** Default and bounds for GET /daily/leaderboard `limit` query param. */
export const DAILY_LEADERBOARD_DEFAULT_LIMIT = 50;
export const DAILY_LEADERBOARD_LIMIT_MIN = 1;
export const DAILY_LEADERBOARD_LIMIT_MAX = 100;

/** Matches the `YYYY-MM-DD` shape. Shape only — see `isRealUtcDate`. */
export const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * True when `value` is a real UTC calendar day, not just a well-shaped string.
 *
 * The pattern alone accepts `2026-02-30` and `2026-13-01`, which `Date.parse`
 * then silently rolls forward (to Mar 2 and Jan 2027 respectively). Round-
 * tripping the parsed date back through UTC getters is what catches that: a
 * rolled-over date no longer matches the components it was built from.
 */
export function isRealUtcDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));

  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}
