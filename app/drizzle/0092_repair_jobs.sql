CREATE TABLE "repair_job_outcomes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"shop_id" text NOT NULL,
	"call_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount_cents" integer,
	"summary" text,
	"transcript_id" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repair_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"status" text DEFAULT 'offered' NOT NULL,
	"end_reason" text,
	"vehicle_year" integer,
	"vehicle_make" text,
	"vehicle_model" text,
	"job_lines" jsonb NOT NULL,
	"estimate_total_cents" integer NOT NULL,
	"state" text,
	"zip" text NOT NULL,
	"mileage" integer,
	"price_cents" integer NOT NULL,
	"provider" text NOT NULL,
	"provider_session_id" text,
	"provider_payment_id" text,
	"amount_paid_cents" integer,
	"lookup_seq" integer DEFAULT 0 NOT NULL,
	"reconcile_due_at" timestamp with time zone,
	"offered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"shops_asked_at" timestamp with time zone,
	"shops" jsonb,
	"approved_at" timestamp with time zone,
	"ends_by" timestamp with time zone,
	"calls_done_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"best_quote_cents" integer,
	"best_shop_id" text,
	"saving_cents" integer,
	"refund_state" text,
	"refund_reason" text,
	"refund_detail" text,
	"refund_amount_cents" integer,
	"provider_refund_id" text,
	"refund_requested_at" timestamp with time zone,
	"refund_replayed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repair_job_outcomes" ADD CONSTRAINT "repair_job_outcomes_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repair_job_outcomes" ADD CONSTRAINT "repair_job_outcomes_job_id_repair_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."repair_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repair_jobs" ADD CONSTRAINT "repair_jobs_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "repair_job_outcomes_call" ON "repair_job_outcomes" USING btree ("job_id","call_id");--> statement-breakpoint
CREATE INDEX "repair_jobs_customer" ON "repair_jobs" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repair_jobs_session" ON "repair_jobs" USING btree ("provider","provider_session_id");--> statement-breakpoint
CREATE INDEX "repair_jobs_payment" ON "repair_jobs" USING btree ("provider","provider_payment_id");--> statement-breakpoint
CREATE INDEX "repair_jobs_due" ON "repair_jobs" USING btree ("reconcile_due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "repair_jobs_one_offered" ON "repair_jobs" USING btree ("customer_id") WHERE "repair_jobs"."status" = 'offered';