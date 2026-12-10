CREATE TABLE "access_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"client_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"datasource_ids" uuid[],
	"collection_ids" uuid[],
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_client" text,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "access_tokens_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "access_tokens_limits_check" CHECK (coalesce(cardinality("access_tokens"."datasource_ids"), 1) > 0 and coalesce(cardinality("access_tokens"."collection_ids"), 1) > 0)
);
--> statement-breakpoint
CREATE TABLE "agent_clients" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "agent_clients_kind_check" CHECK ("agent_clients"."kind" in ('personal'))
);
--> statement-breakpoint
CREATE TABLE "agent_usage" (
	"key" text PRIMARY KEY NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"statements" integer DEFAULT 0 NOT NULL,
	"rows" bigint DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"bytes_read" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"document" jsonb NOT NULL,
	"replaces_id" uuid,
	"replaces_revision" integer,
	"collection_id" uuid,
	"token_id" uuid,
	"client" text,
	"tool" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	"published_id" uuid,
	"published_revision" integer,
	CONSTRAINT "drafts_kind_check" CHECK ("drafts"."kind" in ('question', 'dashboard')),
	CONSTRAINT "drafts_replaces_check" CHECK (("drafts"."replaces_id" is null) = ("drafts"."replaces_revision" is null))
);
--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "agent_token_id" uuid;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "agent_client" text;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "agent_tool" text;--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "agent_token_id" uuid;--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "agent_client" text;--> statement-breakpoint
ALTER TABLE "query_executions" ADD COLUMN "agent_tool" text;--> statement-breakpoint
ALTER TABLE "revisions" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "revisions" ADD COLUMN "agent_token_id" uuid;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_client_id_agent_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."agent_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_token_id_access_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."access_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_tokens_user_idx" ON "access_tokens" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "access_tokens_created_idx" ON "access_tokens" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "agent_usage_window_idx" ON "agent_usage" USING btree ("window_start");--> statement-breakpoint
CREATE INDEX "drafts_user_idx" ON "drafts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "drafts_expires_idx" ON "drafts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "audit_events_agent_token_idx" ON "audit_events" USING btree ("agent_token_id");--> statement-breakpoint
-- The client every personal access token belongs to (`identity/access-tokens.ts`).
INSERT INTO "agent_clients" ("id", "kind", "name", "created_at") VALUES
  ('00000000-0000-7000-8000-000000000020', 'personal', 'Personal access tokens', now())
ON CONFLICT ("id") DO NOTHING;
