CREATE TABLE "passes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"status" text DEFAULT 'offered' NOT NULL,
	"end_reason" text,
	"provider" text NOT NULL,
	"provider_session_id" text NOT NULL,
	"provider_payment_id" text,
	"offered_at" timestamp with time zone NOT NULL,
	"bought_at" timestamp with time zone,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"promotion_code" text,
	"amount_paid_cents" integer,
	"lookup_seq" integer DEFAULT 0 NOT NULL,
	"reconcile_due_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "passes" ADD CONSTRAINT "passes_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "passes_provider_session" ON "passes" USING btree ("provider","provider_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "passes_one_live" ON "passes" USING btree ("customer_id") WHERE "passes"."status" = 'live';--> statement-breakpoint
CREATE UNIQUE INDEX "passes_one_offered" ON "passes" USING btree ("customer_id") WHERE "passes"."status" = 'offered';--> statement-breakpoint
CREATE INDEX "passes_reconcile_due" ON "passes" USING btree ("reconcile_due_at");