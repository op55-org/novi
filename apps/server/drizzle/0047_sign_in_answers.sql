CREATE TABLE "sign_in_answers" (
	"provider_id" uuid NOT NULL,
	"answer_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sign_in_answers_pkey" PRIMARY KEY("provider_id","answer_hash")
);
--> statement-breakpoint
ALTER TABLE "sign_in_transactions" ADD COLUMN "answer" text;--> statement-breakpoint
ALTER TABLE "sign_in_answers" ADD CONSTRAINT "sign_in_answers_provider_id_sign_in_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."sign_in_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sign_in_answers_expires_idx" ON "sign_in_answers" USING btree ("expires_at");