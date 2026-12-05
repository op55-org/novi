ALTER TABLE "data_sources" DROP CONSTRAINT "data_sources_sync_status_check";--> statement-breakpoint
ALTER TABLE "data_sources" ADD COLUMN "schemas" jsonb;--> statement-breakpoint
ALTER TABLE "data_sources" ADD COLUMN "sync_round" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "data_sources" ADD COLUMN "sync_progress" jsonb;--> statement-breakpoint
ALTER TABLE "tables" ADD COLUMN "seen_round" integer;--> statement-breakpoint
ALTER TABLE "data_sources" ADD CONSTRAINT "data_sources_sync_status_check" CHECK ("data_sources"."sync_status" in ('pending', 'running', 'ok', 'incomplete', 'failed'));