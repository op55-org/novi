CREATE TABLE "synced_copies" (
	"datasource_id" uuid PRIMARY KEY NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"file" text,
	"as_of" timestamp with time zone,
	"bytes" bigint,
	"scope" jsonb,
	"marks" jsonb NOT NULL,
	"working" jsonb,
	"superseded" jsonb NOT NULL,
	"last_run" jsonb,
	"stop_job_id" uuid,
	"wait_until" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "synced_copies" ADD CONSTRAINT "synced_copies_datasource_id_data_sources_id_fk" FOREIGN KEY ("datasource_id") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;