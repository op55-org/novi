CREATE TABLE "provided_attributes" (
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider_id" uuid NOT NULL,
	CONSTRAINT "provided_attributes_pkey" PRIMARY KEY("user_id","name")
);
--> statement-breakpoint
ALTER TABLE "user_tokens" DROP CONSTRAINT "user_tokens_kind_check";--> statement-breakpoint
ALTER TABLE "sign_in_providers" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- Attempts are ten minutes long, and none begun before this release could be completed.
DELETE FROM "sign_in_transactions";--> statement-breakpoint
ALTER TABLE "sign_in_transactions" ADD COLUMN "purpose" text DEFAULT 'sign-in' NOT NULL;--> statement-breakpoint
ALTER TABLE "sign_in_transactions" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "sign_in_transactions" ADD COLUMN "provider_revision" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "provided_attributes" ADD CONSTRAINT "provided_attributes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provided_attributes" ADD CONSTRAINT "provided_attributes_provider_id_sign_in_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."sign_in_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provided_attributes_provider_idx" ON "provided_attributes" USING btree ("provider_id");--> statement-breakpoint
ALTER TABLE "sign_in_transactions" ADD CONSTRAINT "sign_in_transactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sign_in_transactions" ADD CONSTRAINT "sign_in_transactions_purpose_check" CHECK ("sign_in_transactions"."purpose" in ('sign-in', 'trial'));--> statement-breakpoint
ALTER TABLE "sign_in_transactions" ADD CONSTRAINT "sign_in_transactions_trial_check" CHECK (("sign_in_transactions"."purpose" = 'trial') = ("sign_in_transactions"."user_id" is not null));--> statement-breakpoint
ALTER TABLE "user_tokens" ADD CONSTRAINT "user_tokens_kind_check" CHECK ("user_tokens"."kind" in ('setup', 'invitation', 'password-reset', 'recovery'));