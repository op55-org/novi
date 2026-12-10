ALTER TABLE "data_sources" ADD COLUMN "copy_limit_gb" integer;--> statement-breakpoint
ALTER TABLE "synced_copies" ADD COLUMN "claim" text;