ALTER TABLE "questions" ADD COLUMN "read_tables" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reads_basis" jsonb;--> statement-breakpoint
CREATE INDEX "questions_reads_basis_idx" ON "questions" USING btree ("datasource_id") WHERE "questions"."reads_basis" is not null;