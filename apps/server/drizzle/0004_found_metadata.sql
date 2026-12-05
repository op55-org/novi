ALTER TABLE "fields" ADD COLUMN "found" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tables" ADD COLUMN "found" jsonb DEFAULT '{}'::jsonb NOT NULL;