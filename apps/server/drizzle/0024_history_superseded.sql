DROP INDEX "revisions_created_idx";--> statement-breakpoint
ALTER TABLE "revisions" ADD COLUMN "superseded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Every snapshot but each thing's last is followed by a newer one.
UPDATE "revisions" SET "superseded" = true FROM (
  SELECT "entity_type", "entity_id", max("revision") AS "last" FROM "revisions" GROUP BY "entity_type", "entity_id"
) AS "latest"
WHERE "revisions"."entity_type" = "latest"."entity_type" AND "revisions"."entity_id" = "latest"."entity_id"
  AND "revisions"."revision" < "latest"."last";--> statement-breakpoint
CREATE INDEX "revisions_superseded_idx" ON "revisions" USING btree ("created_at","id") WHERE "revisions"."superseded";
