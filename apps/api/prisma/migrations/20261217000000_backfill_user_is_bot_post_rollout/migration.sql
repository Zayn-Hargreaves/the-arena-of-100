-- ============================================================
-- Post-rollout idempotent backfill for User.isBot
--
-- Runs automatically during `prisma migrate deploy` on the follow-up
-- deployment after old-version pods (which did not write `isBot`)
-- have drained, setting `isBot = true` for any `bot_%` rows they
-- inserted with the `false` column default.
-- ============================================================

UPDATE "users"
   SET "isBot" = true
 WHERE "guestId" LIKE 'bot\_%' ESCAPE '\'
   AND "isBot" = false;
