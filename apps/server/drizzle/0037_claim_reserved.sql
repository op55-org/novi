ALTER TABLE "shared_executions" DROP CONSTRAINT "shared_executions_status_check";--> statement-breakpoint
ALTER TABLE "shared_executions" ADD COLUMN "reserved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shared_executions" ADD CONSTRAINT "shared_executions_status_check" CHECK ("shared_executions"."status" in ('waiting', 'running', 'done', 'failed', 'abandoned'));