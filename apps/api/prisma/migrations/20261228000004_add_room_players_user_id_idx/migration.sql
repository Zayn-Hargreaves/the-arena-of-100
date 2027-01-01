-- ============================================================
-- Online-safe index on room_players.userId.
-- Eliminates sequential scan on getUserActiveRooms /
-- findOtherActiveRoomIdsInTx during reconnect and room join.
-- Keep this migration as a single statement without BEGIN/COMMIT
-- wrappers so PostgreSQL accepts CREATE INDEX CONCURRENTLY and never
-- takes a write-blocking ACCESS EXCLUSIVE lock on `room_players`.
-- If interrupted mid-build (indisvalid = false), drop with
-- DROP INDEX CONCURRENTLY IF EXISTS "room_players_userId_idx" before retrying.
-- ============================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS "room_players_userId_idx"
  ON "room_players"("userId");
