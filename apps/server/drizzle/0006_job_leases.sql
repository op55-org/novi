ALTER TABLE "jobs" ADD COLUMN "claim_token" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
UPDATE "jobs" SET "lease_expires_at" = "locked_at" + interval '30 minutes' WHERE "status" = 'running';
