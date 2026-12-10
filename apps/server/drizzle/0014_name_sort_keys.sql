ALTER TABLE "collections" ADD COLUMN "personal_owner_id" uuid;--> statement-breakpoint
-- Names hold no control characters: each run of them is a space, and a name of nothing else is "Untitled".
UPDATE "collections" SET "name" = coalesce(nullif(btrim(regexp_replace("name", '\s*[\u0001-\u001f\u007f-\u009f]+\s*', ' ', 'g')), ''), 'Untitled') WHERE "name" ~ '[\u0001-\u001f\u007f-\u009f]';--> statement-breakpoint
UPDATE "dashboards" SET "name" = coalesce(nullif(btrim(regexp_replace("name", '\s*[\u0001-\u001f\u007f-\u009f]+\s*', ' ', 'g')), ''), 'Untitled') WHERE "name" ~ '[\u0001-\u001f\u007f-\u009f]';--> statement-breakpoint
UPDATE "questions" SET "name" = coalesce(nullif(btrim(regexp_replace("name", '\s*[\u0001-\u001f\u007f-\u009f]+\s*', ' ', 'g')), ''), 'Untitled') WHERE "name" ~ '[\u0001-\u001f\u007f-\u009f]';--> statement-breakpoint
UPDATE "users" SET "name" = coalesce(nullif(btrim(regexp_replace("name", '\s*[\u0001-\u001f\u007f-\u009f]+\s*', ' ', 'g')), ''), 'Untitled') WHERE "name" ~ '[\u0001-\u001f\u007f-\u009f]';--> statement-breakpoint
-- Keys are written by the server, which makes them, before it answers its first request.
ALTER TABLE "collections" ADD COLUMN "sort_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "collections" ALTER COLUMN "sort_key" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "dashboards" ADD COLUMN "sort_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "dashboards" ALTER COLUMN "sort_key" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "sort_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "sort_key" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "sort_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "sort_key" DROP DEFAULT;--> statement-breakpoint
-- Whose personal tree each collection is in, from its personal collection down.
WITH RECURSIVE "tree" AS (
  SELECT "id", "owner_id" AS "personal_owner_id" FROM "collections" WHERE "owner_id" IS NOT NULL
  UNION
  SELECT "c"."id", "t"."personal_owner_id" FROM "collections" "c" JOIN "tree" "t" ON "c"."parent_id" = "t"."id"
)
UPDATE "collections" SET "personal_owner_id" = "tree"."personal_owner_id" FROM "tree" WHERE "collections"."id" = "tree"."id";--> statement-breakpoint
CREATE INDEX "collections_children_name_idx" ON "collections" USING btree ("parent_id","sort_key" collate "C","id") WHERE "collections"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "collections_children_updated_idx" ON "collections" USING btree ("parent_id","updated_at","id") WHERE "collections"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "collections_trash_idx" ON "collections" USING btree ("archived_at","id") WHERE "collections"."archived_at" is not null;--> statement-breakpoint
CREATE INDEX "collections_personal_owner_idx" ON "collections" USING btree ("personal_owner_id");--> statement-breakpoint
CREATE INDEX "collections_updated_idx" ON "collections" USING btree ("updated_at","id") WHERE "collections"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "dashboards_items_name_idx" ON "dashboards" USING btree ("collection_id","sort_key" collate "C","id") WHERE "dashboards"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "dashboards_items_updated_idx" ON "dashboards" USING btree ("collection_id","updated_at","id") WHERE "dashboards"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "dashboards_updated_idx" ON "dashboards" USING btree ("updated_at","id") WHERE "dashboards"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "dashboards_trash_idx" ON "dashboards" USING btree ("archived_at","id") WHERE "dashboards"."archived_at" is not null;--> statement-breakpoint
CREATE INDEX "questions_items_name_idx" ON "questions" USING btree ("collection_id","sort_key" collate "C","id") WHERE "questions"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "questions_items_updated_idx" ON "questions" USING btree ("collection_id","updated_at","id") WHERE "questions"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "questions_updated_idx" ON "questions" USING btree ("updated_at","id") WHERE "questions"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "questions_trash_idx" ON "questions" USING btree ("archived_at","id") WHERE "questions"."archived_at" is not null;--> statement-breakpoint
CREATE INDEX "users_name_idx" ON "users" USING btree ("sort_key" collate "C","id");