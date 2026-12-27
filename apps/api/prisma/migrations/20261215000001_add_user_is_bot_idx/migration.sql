-- ============================================================
-- Online-safe index on users.isBot.
-- Keep this migration as a single statement without BEGIN/COMMIT
-- wrappers so PostgreSQL accepts CREATE INDEX CONCURRENTLY and never
-- takes a write-blocking ACCESS EXCLUSIVE lock on `users`.
-- ============================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_is_bot_idx"
  ON "users" ("isBot");
