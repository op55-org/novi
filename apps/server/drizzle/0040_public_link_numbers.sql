ALTER TABLE "public_links" ADD COLUMN "number" serial NOT NULL;--> statement-breakpoint
ALTER TABLE "public_links" ADD CONSTRAINT "public_links_number_unique" UNIQUE("number");