-- A dashboard's own question exists through a card of its dashboard. One that is live and on no card goes to the trash at a new revision, whose snapshot is the last one's, in the trash.
WITH "orphaned" AS (
  UPDATE "questions" SET "archived_at" = now(), "revision" = "revision" + 1
  WHERE "dashboard_id" IS NOT NULL
    AND "archived_at" IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "dashboard_cards" "c"
      WHERE "c"."question_id" = "questions"."id" AND "c"."dashboard_id" = "questions"."dashboard_id"
    )
  RETURNING "id", "revision"
)
INSERT INTO "revisions" ("id", "entity_type", "entity_id", "revision", "snapshot", "created_by", "created_at")
SELECT gen_random_uuid(), 'question', "o"."id", "o"."revision", "r"."snapshot" || '{"archived": true}'::jsonb, NULL, now()
FROM "orphaned" "o"
JOIN "revisions" "r" ON "r"."entity_type" = 'question' AND "r"."entity_id" = "o"."id" AND "r"."revision" = "o"."revision" - 1;
