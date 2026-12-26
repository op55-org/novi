CREATE TABLE "agent_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"question_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"challenge" text NOT NULL,
	"resource" text NOT NULL,
	"scopes" text[] NOT NULL,
	"datasource_ids" uuid[],
	"collection_ids" uuid[],
	"days" integer NOT NULL,
	"refreshes" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_at" timestamp with time zone,
	"token_id" uuid,
	CONSTRAINT "agent_codes_code_hash_key" UNIQUE("code_hash"),
	CONSTRAINT "agent_codes_question_id_key" UNIQUE("question_id")
);
--> statement-breakpoint
ALTER TABLE "agent_clients" DROP CONSTRAINT "agent_clients_kind_check";--> statement-breakpoint
ALTER TABLE "access_tokens" ADD COLUMN "resource" text;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD COLUMN "sent_to" text;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD COLUMN "secret_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD COLUMN "refresh_family_hash" text;--> statement-breakpoint
ALTER TABLE "access_tokens" ADD COLUMN "refresh_hash" text;--> statement-breakpoint
ALTER TABLE "agent_clients" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "agent_clients" ADD COLUMN "redirect_uris" text[];--> statement-breakpoint
ALTER TABLE "agent_clients" ADD COLUMN "secret_hash" text;--> statement-breakpoint
ALTER TABLE "agent_clients" ADD COLUMN "refreshes" boolean;--> statement-breakpoint
ALTER TABLE "agent_clients" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "agent_codes" ADD CONSTRAINT "agent_codes_client_id_agent_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."agent_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_codes" ADD CONSTRAINT "agent_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_codes" ADD CONSTRAINT "agent_codes_token_id_access_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."access_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_codes_user_idx" ON "agent_codes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_codes_client_idx" ON "agent_codes" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "agent_codes_created_idx" ON "agent_codes" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "agent_codes_token_idx" ON "agent_codes" USING btree ("token_id");--> statement-breakpoint
ALTER TABLE "agent_clients" ADD CONSTRAINT "agent_clients_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_tokens_client_idx" ON "access_tokens" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "agent_clients_kind_idx" ON "agent_clients" USING btree ("kind","created_at");--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_refresh_family_hash_key" UNIQUE("refresh_family_hash");--> statement-breakpoint
ALTER TABLE "agent_clients" ADD CONSTRAINT "agent_clients_address_key" UNIQUE("address");--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_app_check" CHECK (("access_tokens"."resource" is null) = ("access_tokens"."sent_to" is null));--> statement-breakpoint
ALTER TABLE "access_tokens" ADD CONSTRAINT "access_tokens_refresh_check" CHECK (("access_tokens"."refresh_family_hash" is null) = ("access_tokens"."refresh_hash" is null) and ("access_tokens"."refresh_hash" is null) = ("access_tokens"."secret_expires_at" is null) and ("access_tokens"."refresh_hash" is null or "access_tokens"."resource" is not null));--> statement-breakpoint
ALTER TABLE "agent_clients" ADD CONSTRAINT "agent_clients_address_check" CHECK (("agent_clients"."kind" = 'document') = ("agent_clients"."address" is not null));--> statement-breakpoint
ALTER TABLE "agent_clients" ADD CONSTRAINT "agent_clients_registration_check" CHECK (("agent_clients"."kind" in ('dynamic', 'registered')) = ("agent_clients"."redirect_uris" is not null) and ("agent_clients"."redirect_uris" is null) = ("agent_clients"."refreshes" is null));--> statement-breakpoint
ALTER TABLE "agent_clients" ADD CONSTRAINT "agent_clients_secret_check" CHECK ("agent_clients"."secret_hash" is null or "agent_clients"."kind" = 'registered');--> statement-breakpoint
ALTER TABLE "agent_clients" ADD CONSTRAINT "agent_clients_kind_check" CHECK ("agent_clients"."kind" in ('personal', 'document', 'dynamic', 'registered'));