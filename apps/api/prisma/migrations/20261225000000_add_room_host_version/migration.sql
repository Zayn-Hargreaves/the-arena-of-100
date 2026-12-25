-- Add monotonic host ownership version so clients ignore out-of-order PLAYER_LEFT host transfers.
-- Zero-downtime on PostgreSQL 11+ (repo uses postgres:16-alpine):
-- - ADD COLUMN ... NOT NULL DEFAULT 0 is metadata-only (no table rewrite).
-- - Idempotent via IF NOT EXISTS; lock_timeout avoids piling up traffic behind long transactions.
-- - Deploy order: run `prisma migrate deploy` before rolling out new API pods (old pods safely omit the column).
SET LOCAL lock_timeout = '2s';
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "hostVersion" INTEGER NOT NULL DEFAULT 0;
