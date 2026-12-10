ALTER TABLE "collections" ADD COLUMN "path" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
-- Each collection's path, from the top of its tree down to it; one whose place reaches no top keeps none.
WITH RECURSIVE "tree" AS (
  SELECT "id", ARRAY["id"] AS "path" FROM "collections" WHERE "parent_id" IS NULL
  UNION ALL
  SELECT "c"."id", "t"."path" || "c"."id" FROM "collections" "c" JOIN "tree" "t" ON "c"."parent_id" = "t"."id"
    WHERE cardinality("t"."path") <= 64
)
UPDATE "collections" SET "path" = "tree"."path" FROM "tree" WHERE "collections"."id" = "tree"."id";--> statement-breakpoint
-- Written by the server, which reads queries, before it answers its first request.
ALTER TABLE "questions" ADD COLUMN "named_tables" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "built_on" uuid[];--> statement-breakpoint
CREATE INDEX "questions_built_on_idx" ON "questions" USING gin ("built_on");
