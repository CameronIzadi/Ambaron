CREATE TABLE "deletions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid,
	"requested_at" timestamp with time zone NOT NULL,
	"step" text DEFAULT 'provider' NOT NULL,
	"provider_asked_at" timestamp with time zone,
	"waiting_reason" text,
	"stuck_at" timestamp with time zone,
	"done_at" timestamp with time zone,
	"phone_hash" text
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "closing_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "deletions_one_open" ON "deletions" USING btree ("customer_id") WHERE "deletions"."step" <> 'done';--> statement-breakpoint
CREATE INDEX "deletions_requested" ON "deletions" USING btree ("requested_at");--> statement-breakpoint
CREATE INDEX "deletions_done" ON "deletions" USING btree ("done_at");