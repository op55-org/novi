-- Results are kept by the question they are of, and go with it. One kept without its question could go with none, so none is carried over: a result is computed again when it is next asked for.
TRUNCATE TABLE "stored_result_chunks", "stored_results";--> statement-breakpoint
ALTER TABLE "drafts" ADD COLUMN "uses" uuid[];--> statement-breakpoint
ALTER TABLE "revisions" ADD COLUMN "automatic" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stored_results" ADD COLUMN "question_id" uuid;--> statement-breakpoint
ALTER TABLE "stored_results" ADD CONSTRAINT "stored_results_question_id_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "drafts_uses_idx" ON "drafts" USING gin ("uses");--> statement-breakpoint
CREATE INDEX "query_executions_question_idx" ON "query_executions" USING btree ("question_id") WHERE "query_executions"."question_id" is not null;--> statement-breakpoint
CREATE INDEX "query_executions_dashboard_idx" ON "query_executions" USING btree ("dashboard_id") WHERE "query_executions"."dashboard_id" is not null;--> statement-breakpoint
CREATE INDEX "query_executions_link_idx" ON "query_executions" USING btree ("public_link_id") WHERE "query_executions"."public_link_id" is not null;--> statement-breakpoint
CREATE INDEX "stored_results_question_idx" ON "stored_results" USING btree ("question_id") WHERE "stored_results"."question_id" is not null;--> statement-breakpoint
CREATE INDEX "subscriptions_item" ON "subscriptions" USING btree (lower("spec"->'item'->>'id'));