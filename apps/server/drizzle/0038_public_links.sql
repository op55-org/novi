CREATE TABLE "public_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"digest" text NOT NULL,
	"label" text NOT NULL,
	"kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"maker_id" uuid NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"publication_id" uuid NOT NULL,
	"copy" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"lifetime" integer NOT NULL,
	"ends" text,
	"last_used" text,
	"stopped_at" timestamp with time zone,
	CONSTRAINT "public_links_digest_unique" UNIQUE("digest")
);
--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "public_link_id" uuid;--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "publication_id" uuid;--> statement-breakpoint
ALTER TABLE "public_links" ADD CONSTRAINT "public_links_maker_id_users_id_fk" FOREIGN KEY ("maker_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "public_links_target_idx" ON "public_links" USING btree ("kind","target_id");