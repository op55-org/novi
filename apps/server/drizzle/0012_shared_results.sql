CREATE TABLE "execution_waiters" (
	"key" text NOT NULL,
	"server_id" text NOT NULL,
	"since" timestamp with time zone NOT NULL,
	CONSTRAINT "execution_waiters_key_server_id_pk" PRIMARY KEY("key","server_id")
);
--> statement-breakpoint
CREATE TABLE "servers" (
	"id" text PRIMARY KEY NOT NULL,
	"release" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"seen_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shared_executions" (
	"key" text PRIMARY KEY NOT NULL,
	"datasource_id" uuid NOT NULL,
	"server_id" text NOT NULL,
	"claim_token" text NOT NULL,
	"status" text NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"entry_id" uuid,
	"error" text,
	"finished_at" timestamp with time zone,
	CONSTRAINT "shared_executions_status_check" CHECK ("shared_executions"."status" in ('waiting', 'running', 'done', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "source_shares" (
	"datasource_id" uuid NOT NULL,
	"server_id" text NOT NULL,
	"class" text NOT NULL,
	"held" integer NOT NULL,
	"wanted" integer NOT NULL,
	"waiting_since" timestamp with time zone,
	CONSTRAINT "source_shares_datasource_id_server_id_class_pk" PRIMARY KEY("datasource_id","server_id","class"),
	CONSTRAINT "source_shares_class_check" CHECK ("source_shares"."class" in ('question', 'download', 'maintenance')),
	CONSTRAINT "source_shares_counts_check" CHECK ("source_shares"."held" >= 0 and "source_shares"."wanted" >= 0)
);
--> statement-breakpoint
CREATE TABLE "stored_result_chunks" (
	"result_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"data" "bytea" NOT NULL,
	CONSTRAINT "stored_result_chunks_result_id_seq_pk" PRIMARY KEY("result_id","seq")
);
--> statement-breakpoint
CREATE TABLE "stored_results" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"datasource_id" uuid NOT NULL,
	"settings_version" integer NOT NULL,
	"metadata_generation" integer NOT NULL,
	"result_bytes" bigint NOT NULL,
	"stored_bytes" bigint NOT NULL,
	"chunks" integer NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone NOT NULL,
	CONSTRAINT "stored_results_kind_check" CHECK ("stored_results"."kind" in ('cache', 'handover'))
);
--> statement-breakpoint
ALTER TABLE "data_sources" ADD COLUMN "statement_limit" integer;--> statement-breakpoint
ALTER TABLE "execution_waiters" ADD CONSTRAINT "execution_waiters_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shared_executions" ADD CONSTRAINT "shared_executions_datasource_id_data_sources_id_fk" FOREIGN KEY ("datasource_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_shares" ADD CONSTRAINT "source_shares_datasource_id_data_sources_id_fk" FOREIGN KEY ("datasource_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_shares" ADD CONSTRAINT "source_shares_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stored_result_chunks" ADD CONSTRAINT "stored_result_chunks_result_id_stored_results_id_fk" FOREIGN KEY ("result_id") REFERENCES "public"."stored_results"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stored_results" ADD CONSTRAINT "stored_results_datasource_id_data_sources_id_fk" FOREIGN KEY ("datasource_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "servers_expires_idx" ON "servers" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "shared_executions_server_idx" ON "shared_executions" USING btree ("server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stored_results_cache_key" ON "stored_results" USING btree ("key") WHERE "stored_results"."kind" = 'cache';--> statement-breakpoint
CREATE INDEX "stored_results_key_idx" ON "stored_results" USING btree ("key");--> statement-breakpoint
CREATE INDEX "stored_results_datasource_idx" ON "stored_results" USING btree ("datasource_id");--> statement-breakpoint
CREATE INDEX "stored_results_expires_idx" ON "stored_results" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "stored_results_used_idx" ON "stored_results" USING btree ("used_at");--> statement-breakpoint
ALTER TABLE "stored_result_chunks" ALTER COLUMN "data" SET STORAGE EXTERNAL;