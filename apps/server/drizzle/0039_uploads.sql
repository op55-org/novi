CREATE TABLE "upload_grants" (
	"group_id" uuid PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upload_settings" (
	"id" integer PRIMARY KEY NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"source" uuid
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"source" uuid NOT NULL,
	"file_name" text NOT NULL,
	"size" bigint NOT NULL,
	"parts" integer[] DEFAULT '{}' NOT NULL,
	"stage" text NOT NULL,
	"mode" text NOT NULL,
	"table_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"physical" text NOT NULL,
	"name" text NOT NULL,
	"plan" jsonb NOT NULL,
	"generation" integer,
	"error" text,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tables" ADD COLUMN "uploaded_by" uuid;--> statement-breakpoint
ALTER TABLE "tables" ADD COLUMN "upload_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_grants" ADD CONSTRAINT "upload_grants_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_settings" ADD CONSTRAINT "upload_settings_source_data_sources_id_fk" FOREIGN KEY ("source") REFERENCES "public"."data_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_source_data_sources_id_fk" FOREIGN KEY ("source") REFERENCES "public"."data_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "uploads_stage_idx" ON "uploads" USING btree ("stage","expires_at");--> statement-breakpoint
CREATE INDEX "uploads_table_idx" ON "uploads" USING btree ("table_id");
--> statement-breakpoint
INSERT INTO upload_settings (id) VALUES (1);
