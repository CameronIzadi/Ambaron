ALTER TABLE "dealer_emails" ALTER COLUMN "seq" DROP IDENTITY;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "refund_pass_id" uuid GENERATED ALWAYS AS (case when kind = 'refund.make' then (payload ->> 'passId')::uuid end) STORED;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_asked_reason" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_question_key" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_case" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_made_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refunded_cents" integer;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "disputed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_state" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_reason" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_amount_cents" integer;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "provider_refund_id" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "provider_refund_status" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "paid_another_way_by" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "paid_another_way_how" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "paid_another_way_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "passes_payment" ON "passes" USING btree ("provider","provider_payment_id") WHERE "passes"."provider_payment_id" is not null;--> statement-breakpoint
CREATE INDEX "passes_live_ends" ON "passes" USING btree ("ends_at") WHERE "passes"."status" = 'live';