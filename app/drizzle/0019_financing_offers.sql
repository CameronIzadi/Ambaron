CREATE TABLE "financing_offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"source" text NOT NULL,
	"lender" text NOT NULL,
	"apr_thousandths" integer NOT NULL,
	"term_months" integer NOT NULL,
	"amount_cents" integer,
	"monthly_cents" integer,
	"payment_check" text,
	"payment_difference_cents" integer,
	"thread_id" uuid,
	"email_id" uuid,
	"attachment_ref" text,
	"message_id" uuid,
	"source_check" text NOT NULL,
	"status" text DEFAULT 'current' NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "financing_offers" ADD CONSTRAINT "financing_offers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financing_offers" ADD CONSTRAINT "financing_offers_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financing_offers" ADD CONSTRAINT "financing_offers_email_id_dealer_emails_id_fk" FOREIGN KEY ("email_id") REFERENCES "public"."dealer_emails"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financing_offers" ADD CONSTRAINT "financing_offers_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "financing_offers_customer" ON "financing_offers" USING btree ("customer_id","status");