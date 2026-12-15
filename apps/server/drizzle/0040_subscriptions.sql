CREATE TABLE "channel_configs" (
	"id" text PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"settings" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"outcome" text,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"retry_token_hash" text,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "deliveries_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "deliveries_retry_token_hash_unique" UNIQUE("retry_token_hash"),
	CONSTRAINT "deliveries_once" UNIQUE("job_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "sendings" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"subscription_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"requested_by" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"item_kind" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"recipients" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subscription_stops" (
	"subscription_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "subscription_stops_subscription_id_user_id_pk" PRIMARY KEY("subscription_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"spec" jsonb NOT NULL,
	"zone" text NOT NULL,
	"next_at" timestamp with time zone NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_at" timestamp with time zone,
	"result" text,
	"owner_result" text,
	"job_id" uuid
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "delivery_confirmed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_stops" ADD CONSTRAINT "subscription_stops_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_stops" ADD CONSTRAINT "subscription_stops_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deliveries_subscription" ON "deliveries" USING btree ("subscription_id","user_id","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "subscriptions_due" ON "subscriptions" USING btree ("next_at");--> statement-breakpoint
CREATE INDEX "subscriptions_owner" ON "subscriptions" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "subscriptions_people" ON "subscriptions" USING gin (("spec"->'people'));--> statement-breakpoint
CREATE INDEX "subscriptions_groups" ON "subscriptions" USING gin (("spec"->'groups'));