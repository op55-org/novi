-- A dashboard's own question that 0015 put in the trash with no snapshot before it has none of the revision it is in the trash at: it gets the one its row gives, as the server makes a snapshot.
INSERT INTO "revisions" ("id", "entity_type", "entity_id", "revision", "snapshot", "created_by", "created_at", "superseded")
SELECT gen_random_uuid(), 'question', "q"."id", "q"."revision",
  jsonb_build_object(
    'version', 1,
    'name', "q"."name",
    'description', "q"."description",
    'collectionId', "q"."collection_id",
    'dashboardId', "q"."dashboard_id",
    'query', "q"."query",
    'visualization', "q"."visualization",
    'resultColumns', "q"."result_columns",
    'archived', true
  ),
  NULL, "q"."archived_at", false
FROM "questions" "q"
WHERE "q"."dashboard_id" IS NOT NULL
  AND "q"."archived_at" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "revisions" "r"
    WHERE "r"."entity_type" = 'question' AND "r"."entity_id" = "q"."id" AND "r"."revision" = "q"."revision"
  );
--> statement-breakpoint
-- A snapshot a newer one follows is superseded.
UPDATE "revisions" "r" SET "superseded" = true
WHERE "r"."entity_type" = 'question'
  AND NOT "r"."superseded"
  AND EXISTS (
    SELECT 1 FROM "revisions" "n"
    WHERE "n"."entity_type" = 'question' AND "n"."entity_id" = "r"."entity_id" AND "n"."revision" > "r"."revision"
  );
