ALTER TABLE "users" DROP CONSTRAINT "users_email_key";--> statement-breakpoint
ALTER TABLE "sign_in_providers" ADD COLUMN "session_hours" integer DEFAULT 168 NOT NULL;--> statement-breakpoint
-- Addresses already kept were unique, and are taken as verified: Novi cannot tell now which a provider gave unverified.
ALTER TABLE "users" ADD COLUMN "email_verified" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "sessions_ended_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_key" ON "users" USING btree ("email") WHERE "users"."email_verified";--> statement-breakpoint
CREATE INDEX "users_email_idx" ON "users" USING btree ("email");--> statement-breakpoint
ALTER TABLE "sign_in_providers" ADD CONSTRAINT "sign_in_providers_session_hours_check" CHECK ("sign_in_providers"."session_hours" between 1 and 8760);