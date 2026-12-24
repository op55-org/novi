ALTER TABLE "drafts" ADD COLUMN "uses" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
UPDATE "drafts" SET "uses" = coalesce((SELECT array_agg(DISTINCT found[1]::uuid) FROM regexp_matches("document"::text, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS found), '{}'::uuid[]);--> statement-breakpoint
ALTER TABLE "revisions" ADD COLUMN "automatic" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stored_results" ADD COLUMN "question_id" uuid;--> statement-breakpoint
ALTER TABLE "stored_results" ADD CONSTRAINT "stored_results_question_id_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "query_executions_question_idx" ON "query_executions" USING btree ("question_id") WHERE "query_executions"."question_id" is not null;--> statement-breakpoint
CREATE INDEX "query_executions_dashboard_idx" ON "query_executions" USING btree ("dashboard_id") WHERE "query_executions"."dashboard_id" is not null;--> statement-breakpoint
CREATE INDEX "query_executions_link_idx" ON "query_executions" USING btree ("public_link_id") WHERE "query_executions"."public_link_id" is not null;--> statement-breakpoint
CREATE INDEX "stored_results_question_idx" ON "stored_results" USING btree ("question_id") WHERE "stored_results"."question_id" is not null;--> statement-breakpoint
CREATE INDEX "drafts_uses_idx" ON "drafts" USING gin ("uses");--> statement-breakpoint
CREATE INDEX "subscriptions_item" ON "subscriptions" USING btree (("spec"->'item'->>'id'));