ALTER TABLE "subscriptions" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
-- Every time before the next one was sent or recorded, and one that is due still goes.
UPDATE "subscriptions" SET "settled_at" = least(now(), "next_at" - interval '1 second');--> statement-breakpoint
ALTER TABLE "subscriptions" ALTER COLUMN "settled_at" SET NOT NULL;
