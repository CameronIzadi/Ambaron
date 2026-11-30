CREATE TABLE "pass_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"pass_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"action_id" uuid,
	"reserved_action_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	"done" text
);
--> statement-breakpoint
ALTER TABLE "passes" DROP CONSTRAINT "passes_customer_id_customers_id_fk";
--> statement-breakpoint
ALTER TABLE "dealer_emails" ALTER COLUMN "seq" DROP IDENTITY;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "failure_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "refund_pass_id" uuid GENERATED ALWAYS AS (case when kind = 'refund.make' then (payload ->> 'passId')::uuid end) STORED;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_asked_reason" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_question_key" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_question_action_id" uuid;--> statement-breakpoint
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
ALTER TABLE "passes" ADD COLUMN "refund_replayed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_detail" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "paid_another_way_by" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "paid_another_way_how" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "paid_another_way_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pass_notices" ADD CONSTRAINT "pass_notices_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_notices_pass_kind" ON "pass_notices" USING btree ("pass_id","kind");--> statement-breakpoint
CREATE INDEX "pass_notices_open" ON "pass_notices" USING btree ("customer_id") WHERE "pass_notices"."done_at" is null;--> statement-breakpoint
ALTER TABLE "passes" ADD CONSTRAINT "passes_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "passes_payment" ON "passes" USING btree ("provider","provider_payment_id") WHERE "passes"."provider_payment_id" is not null;--> statement-breakpoint
CREATE INDEX "passes_live_ends" ON "passes" USING btree ("ends_at") WHERE "passes"."status" = 'live';