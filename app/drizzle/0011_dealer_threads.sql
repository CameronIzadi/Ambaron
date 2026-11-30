CREATE TABLE "dealer_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "dealer_emails_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"customer_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"subject" text NOT NULL,
	"text" text NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"message_id" text,
	"in_reply_to" text,
	"provider_ref" text,
	"verdicts" jsonb,
	"sender_matches" boolean,
	"after_close" boolean,
	"delivery" text,
	"action_id" uuid,
	"event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealer_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"counterparty" text NOT NULL,
	"our_address" text NOT NULL,
	"their_address" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD CONSTRAINT "dealer_emails_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD CONSTRAINT "dealer_emails_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD CONSTRAINT "dealer_emails_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD CONSTRAINT "dealer_emails_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD CONSTRAINT "dealer_threads_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_emails_action" ON "dealer_emails" USING btree ("action_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_emails_event" ON "dealer_emails" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "dealer_emails_thread" ON "dealer_emails" USING btree ("thread_id","seq");--> statement-breakpoint
CREATE INDEX "dealer_emails_provider_ref" ON "dealer_emails" USING btree ("provider_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_threads_our_address" ON "dealer_threads" USING btree ("our_address");--> statement-breakpoint
CREATE INDEX "dealer_threads_customer" ON "dealer_threads" USING btree ("customer_id");