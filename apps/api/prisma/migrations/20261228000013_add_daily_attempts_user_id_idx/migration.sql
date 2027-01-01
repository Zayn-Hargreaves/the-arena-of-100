-- ============================================================
-- Online-safe index on daily_attempts.userId (PR #114).
-- Keep this migration as a single statement without BEGIN/COMMIT
-- wrappers so PostgreSQL accepts CREATE INDEX CONCURRENTLY and never
-- takes a write-blocking ACCESS EXCLUSIVE lock on `daily_attempts`.
-- If interrupted mid-build (indisvalid = false), drop with
-- DROP INDEX CONCURRENTLY IF EXISTS "daily_attempts_userId_idx" before retrying.
-- ============================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS "daily_attempts_userId_idx"
  ON "daily_attempts"("userId");
