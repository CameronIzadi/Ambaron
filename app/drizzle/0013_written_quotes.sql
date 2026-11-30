CREATE TABLE "dealer_quote_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"cents" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealer_quotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "dealer_quotes_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"customer_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"listing_id" uuid,
	"email_id" uuid NOT NULL,
	"attachment_ref" text,
	"stated_total_cents" integer,
	"itemised" boolean NOT NULL,
	"sums" boolean NOT NULL,
	"difference_cents" integer,
	"problems" text[] NOT NULL,
	"flags" text[] NOT NULL,
	"expected_tax_low_cents" integer,
	"expected_tax_high_cents" integer,
	"tax_reason" text,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "dealer_quotes_source" UNIQUE NULLS NOT DISTINCT("email_id","attachment_ref")
);
--> statement-breakpoint
ALTER TABLE "dealer_quote_lines" ADD CONSTRAINT "dealer_quote_lines_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_quote_lines" ADD CONSTRAINT "dealer_quote_lines_quote_id_dealer_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."dealer_quotes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_quotes" ADD CONSTRAINT "dealer_quotes_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_quotes" ADD CONSTRAINT "dealer_quotes_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_quotes" ADD CONSTRAINT "dealer_quotes_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_quotes" ADD CONSTRAINT "dealer_quotes_email_id_dealer_emails_id_fk" FOREIGN KEY ("email_id") REFERENCES "public"."dealer_emails"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_quote_lines_position" ON "dealer_quote_lines" USING btree ("quote_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_quotes_seq_unique" ON "dealer_quotes" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "dealer_quotes_thread" ON "dealer_quotes" USING btree ("thread_id","seq");--> statement-breakpoint
CREATE INDEX "dealer_quotes_listing" ON "dealer_quotes" USING btree ("listing_id");