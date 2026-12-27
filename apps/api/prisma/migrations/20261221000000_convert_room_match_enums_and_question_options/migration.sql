-- ============================================================
-- Convert Room/Match status & type TEXT columns to Postgres enums
-- and convert questions.options from JSONB to TEXT[] (order-preserving).
-- ============================================================

-- 1. Validate existing data before casting/converting.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "rooms"
    WHERE "type" IS NULL
       OR TRIM(UPPER("type")) NOT IN ('PUBLIC', 'PRIVATE')
  ) THEN
    RAISE EXCEPTION 'Unsupported rooms.type values exist';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "rooms"
    WHERE "status" IS NULL
       OR TRIM(UPPER("status")) NOT IN ('WAITING', 'COUNTDOWN', 'STARTING', 'IN_GAME', 'FINISHED')
  ) THEN
    RAISE EXCEPTION 'Unsupported rooms.status values exist';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "matches"
    WHERE "status" IS NULL
       OR TRIM(UPPER("status")) NOT IN (
         'CREATED',
         'TOPIC_VOTING',
         'COUNTDOWN',
         'ROUND_ACTIVE',
         'ROUND_EVALUATING',
         'ROUND_RESULT',
         'FINISHED'
       )
  ) THEN
    RAISE EXCEPTION 'Unsupported matches.status values exist';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "questions"
    WHERE "options" IS NULL
       OR jsonb_typeof("options") <> 'array'
  ) THEN
    RAISE EXCEPTION 'Non-array questions.options values exist';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "questions" q
    CROSS JOIN LATERAL jsonb_array_elements(q."options") AS elem(value)
    WHERE jsonb_typeof(elem.value) <> 'string'
  ) THEN
    RAISE EXCEPTION 'Non-string element found in questions.options';
  END IF;
END $$;

-- 2. Normalize casing/whitespace on legacy TEXT columns.
UPDATE "rooms"
SET "type" = TRIM(UPPER("type")),
    "status" = TRIM(UPPER("status"))
WHERE "type" <> TRIM(UPPER("type"))
   OR "status" <> TRIM(UPPER("status"));

UPDATE "matches"
SET "status" = TRIM(UPPER("status"))
WHERE "status" <> TRIM(UPPER("status"));

-- 3. Create enums matching schema.prisma.
CREATE TYPE "RoomType" AS ENUM ('PUBLIC', 'PRIVATE');

CREATE TYPE "RoomStatus" AS ENUM ('WAITING', 'COUNTDOWN', 'STARTING', 'IN_GAME', 'FINISHED');

CREATE TYPE "MatchStatus" AS ENUM (
  'CREATED',
  'TOPIC_VOTING',
  'COUNTDOWN',
  'ROUND_ACTIVE',
  'ROUND_EVALUATING',
  'ROUND_RESULT',
  'FINISHED'
);

-- 4. Convert rooms.type and rooms.status to enums with defaults.
ALTER TABLE "rooms"
  ALTER COLUMN "type" TYPE "RoomType" USING "type"::"RoomType",
  ALTER COLUMN "type" SET DEFAULT 'PUBLIC'::"RoomType",
  ALTER COLUMN "status" TYPE "RoomStatus" USING "status"::"RoomStatus",
  ALTER COLUMN "status" SET DEFAULT 'WAITING'::"RoomStatus";

-- 5. Convert matches.status to enum with default.
ALTER TABLE "matches"
  ALTER COLUMN "status" TYPE "MatchStatus" USING "status"::"MatchStatus",
  ALTER COLUMN "status" SET DEFAULT 'CREATED'::"MatchStatus";

-- 6. Convert questions.options from JSONB array to TEXT[] preserving order.
--    Uses a staging column because PostgreSQL disallows subqueries inside
--    ALTER TABLE ... ALTER COLUMN ... TYPE ... USING (...).
ALTER TABLE "questions"
  ADD COLUMN "options_new" TEXT[];

UPDATE "questions" q
SET "options_new" = COALESCE(
  (
    SELECT array_agg(elem.value ORDER BY elem.ordinality)
    FROM jsonb_array_elements_text(q."options") WITH ORDINALITY AS elem(value, ordinality)
  ),
  ARRAY[]::TEXT[]
);

ALTER TABLE "questions"
  ALTER COLUMN "options_new" SET NOT NULL;

ALTER TABLE "questions"
  DROP COLUMN "options";

ALTER TABLE "questions"
  RENAME COLUMN "options_new" TO "options";
