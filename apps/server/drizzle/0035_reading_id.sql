ALTER TABLE "query_executions" ADD COLUMN "reading_id" uuid;--> statement-breakpoint
CREATE INDEX "query_executions_reading_idx" ON "query_executions" USING btree ("reading_id");