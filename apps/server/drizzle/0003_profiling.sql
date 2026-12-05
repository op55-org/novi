ALTER TABLE "data_sources" ADD COLUMN "profiling" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "tables" ADD COLUMN "profiled_at" timestamp with time zone;