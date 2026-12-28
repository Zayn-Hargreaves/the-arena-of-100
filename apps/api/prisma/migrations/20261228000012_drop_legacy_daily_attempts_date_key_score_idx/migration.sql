-- ============================================================
-- Online-safe drop of superseded daily_attempts(dateKey, score) index (PR #114).
-- Executed AFTER creating daily_attempts_dateKey_score_correctCount_completedAt_id_idx.
-- Keep this migration as a single statement without BEGIN/COMMIT
-- wrappers so PostgreSQL accepts DROP INDEX CONCURRENTLY and never
-- takes a write-blocking ACCESS EXCLUSIVE lock on `daily_attempts`.
-- ============================================================

DROP INDEX CONCURRENTLY IF EXISTS "daily_attempts_dateKey_score_idx";
