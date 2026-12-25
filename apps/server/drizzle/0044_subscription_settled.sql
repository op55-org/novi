ALTER TABLE "subscriptions" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
-- Every time before the next one was sent or recorded, and one that is due still goes. A server
-- whose clock is ahead may have sent a time this database has yet to reach, so what such a server
-- wrote counts beside this clock: when the last sending ended, the time a waiting one is for, and
-- when each was queued. A job of a sending is known by its key, or by the copies handed over in it.
UPDATE "subscriptions" SET "settled_at" = least(
	greatest(now(), "subscriptions"."last_at", "sent"."at"),
	"subscriptions"."next_at" - interval '1 second'
)
FROM "subscriptions" AS "kept" LEFT JOIN (
	SELECT "key", max("at") AS "at" FROM (
		SELECT 'subscription:' || "subscription_id" AS "key", "due_at" AS "at" FROM "sendings"
		UNION ALL
		SELECT "dedupe_key", "created_at" FROM "jobs" WHERE "kind" = 'subscription'
		UNION ALL
		SELECT 'subscription:' || "subscription_id", "jobs"."created_at"
		FROM "deliveries" JOIN "jobs" ON "jobs"."id" = "deliveries"."job_id"
	) AS "queued" GROUP BY "key"
) AS "sent" ON "sent"."key" = 'subscription:' || "kept"."id"
WHERE "subscriptions"."id" = "kept"."id";--> statement-breakpoint
ALTER TABLE "subscriptions" ALTER COLUMN "settled_at" SET NOT NULL;
