-- ============================================================
-- Online-safe index on answers.userId (PR #114).
-- Keep this migration as a single statement without BEGIN/COMMIT
-- wrappers so PostgreSQL accepts CREATE INDEX CONCURRENTLY and never
-- takes a write-blocking ACCESS EXCLUSIVE lock on `answers`.
-- If interrupted mid-build (indisvalid = false), drop with
-- DROP INDEX CONCURRENTLY IF EXISTS "answers_userId_idx" before retrying.
-- ============================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS "answers_userId_idx"
  ON "answers"("userId");
