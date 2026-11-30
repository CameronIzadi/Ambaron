ALTER TABLE "passes" ADD COLUMN "end_asked_reason" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "end_question_key" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_case" text;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_made_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refund_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "refunded_cents" integer;--> statement-breakpoint
ALTER TABLE "passes" ADD COLUMN "disputed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "passes_payment" ON "passes" USING btree ("provider","provider_payment_id");--> statement-breakpoint
CREATE INDEX "passes_live_ends" ON "passes" USING btree ("ends_at") WHERE "passes"."status" = 'live';