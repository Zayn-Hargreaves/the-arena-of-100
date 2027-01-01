-- ============================================================
-- Online-safe covering leaderboard index on daily_attempts (PR #114).
-- Created BEFORE dropping the legacy (dateKey, score) index so
-- leaderboard queries retain index coverage throughout deploy.
-- Keep this migration as a single statement without BEGIN/COMMIT
-- wrappers so PostgreSQL accepts CREATE INDEX CONCURRENTLY and never
-- takes a write-blocking ACCESS EXCLUSIVE lock on `daily_attempts`.
-- If interrupted mid-build (indisvalid = false), drop with
-- DROP INDEX CONCURRENTLY IF EXISTS "daily_attempts_dateKey_score_correctCount_completedAt_id_idx" before retrying.
-- ============================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS "daily_attempts_dateKey_score_correctCount_completedAt_id_idx"
  ON "daily_attempts"("dateKey", "score" DESC, "correctCount" DESC, "completedAt", "id");
