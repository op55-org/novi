CREATE TABLE "query_execution_inputs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"execution_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"datasource_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"query_hash" text,
	"duration_ms" integer,
	"row_count" integer,
	"cache_hit" boolean DEFAULT false NOT NULL,
	"error_code" text,
	"rows_read" bigint,
	"bytes_read" bigint,
	"bytes_billed" bigint,
	"read_final" boolean
);
--> statement-breakpoint
ALTER TABLE "query_execution_inputs" ADD CONSTRAINT "query_execution_inputs_execution_id_query_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."query_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_execution_inputs" ADD CONSTRAINT "query_execution_inputs_datasource_id_data_sources_id_fk" FOREIGN KEY ("datasource_id") REFERENCES "public"."data_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "query_execution_inputs_execution_idx" ON "query_execution_inputs" USING btree ("execution_id");--> statement-breakpoint
CREATE INDEX "query_execution_inputs_source_idx" ON "query_execution_inputs" USING btree ("datasource_id","started_at");