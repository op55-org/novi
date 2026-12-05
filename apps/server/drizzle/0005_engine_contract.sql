ALTER TABLE "fields" ADD COLUMN "declared_primary_key" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "rows_read" bigint;--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "bytes_read" bigint;--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "bytes_billed" bigint;--> statement-breakpoint
ALTER TABLE "tables" ADD COLUMN "partition_key" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tables" ADD COLUMN "sort_key" jsonb DEFAULT '[]'::jsonb NOT NULL;