ALTER TABLE "memberships" DROP CONSTRAINT "memberships_source_check";--> statement-breakpoint
ALTER TABLE "memberships" DROP CONSTRAINT "memberships_provider_check";--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "origin" text;--> statement-breakpoint
UPDATE "memberships" SET "origin" = CASE WHEN "source" = 'provider' THEN "provider_id"::text ELSE 'manual' END;--> statement-breakpoint
UPDATE "memberships" SET "provider_id" = NULL WHERE "origin" = 'manual';--> statement-breakpoint
ALTER TABLE "memberships" ALTER COLUMN "origin" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "memberships" DROP COLUMN "source";--> statement-breakpoint
ALTER TABLE "memberships" DROP CONSTRAINT "memberships_pkey";--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_pkey" PRIMARY KEY("group_id","user_id","origin");--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_origin_check" CHECK (case when "memberships"."origin" = 'manual' then "memberships"."provider_id" is null else "memberships"."origin" = "memberships"."provider_id"::text end);
