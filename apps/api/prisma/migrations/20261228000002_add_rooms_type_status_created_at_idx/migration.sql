-- ============================================================
-- Online-safe composite index on rooms(type, status, createdAt) (PR #114).
-- Keep this migration as a single statement without BEGIN/COMMIT
-- wrappers so PostgreSQL accepts CREATE INDEX CONCURRENTLY and never
-- takes a write-blocking ACCESS EXCLUSIVE lock on `rooms`.
-- If interrupted mid-build (indisvalid = false), drop with
-- DROP INDEX CONCURRENTLY IF EXISTS "rooms_type_status_createdAt_idx" before retrying.
-- ============================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS "rooms_type_status_createdAt_idx"
  ON "rooms"("type", "status", "createdAt");
