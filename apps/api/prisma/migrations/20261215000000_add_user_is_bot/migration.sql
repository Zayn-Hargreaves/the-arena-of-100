-- ============================================================
-- Explicit User.isBot flag + zero-downtime backfill
--
-- Replaces the implicit `guestId LIKE 'bot_%'` convention with an
-- explicit `isBot` boolean column on `users`.
--
-- Zero-downtime guarantees (aligns with deploy-api-staging.yml, where
-- `prisma migrate deploy` runs BEFORE `aws ecs update-service`):
--   1. `ADD COLUMN ... BOOLEAN NOT NULL DEFAULT false` is metadata-only
--      in PostgreSQL 11+ (no table rewrite, no long ACCESS EXCLUSIVE
--      lock). Existing old-version API tasks that do not write `isBot`
--      continue inserting rows without failing.
--   2. Backfill updates only pre-existing bot rows (`isBot = false`
--      guard makes the statement idempotent and avoids touching
--      unrelated user rows).
--   3. New-version API tasks dual-write `isBot: true` AND keep the
--      `bot_` prefix on `guestId` so old-version tasks draining during
--      rolling deployment still recognize newly created bots.
--   4. The companion index migration (`20261215000001_add_user_is_bot_idx`)
--      runs in its own file with `CREATE INDEX CONCURRENTLY` so index
--      creation never takes a write-blocking lock on `users`.
--
-- NOTE on cold-DB rolling deploys: if an old-version pod inserts a
-- brand-new bot row AFTER this migration runs and BEFORE old pods
-- drain, that row defaults to `isBot = false`. This is repaired
-- automatically without manual intervention by the follow-up
-- `20261217000000_backfill_user_is_bot_post_rollout` migration and
-- `BotService.onModuleInit` one-time startup backfill.
-- ============================================================

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "isBot" BOOLEAN NOT NULL DEFAULT false;

UPDATE "users"
   SET "isBot" = true
 WHERE "guestId" LIKE 'bot\_%' ESCAPE '\'
   AND "isBot" = false;
