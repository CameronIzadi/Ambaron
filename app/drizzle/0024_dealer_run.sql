CREATE TABLE "dealer_news" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"email_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"topic" text,
	"quote_id" uuid,
	"state" text DEFAULT 'waiting' NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"action_id" uuid,
	"refused_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD COLUMN "reply_class" text;--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD COLUMN "no_run_reason" text;--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD COLUMN "run_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dealer_news" ADD CONSTRAINT "dealer_news_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_news" ADD CONSTRAINT "dealer_news_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_news" ADD CONSTRAINT "dealer_news_email_id_dealer_emails_id_fk" FOREIGN KEY ("email_id") REFERENCES "public"."dealer_emails"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_news" ADD CONSTRAINT "dealer_news_quote_id_dealer_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."dealer_quotes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_news" ADD CONSTRAINT "dealer_news_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_news_email_kind" ON "dealer_news" USING btree ("email_id","kind");--> statement-breakpoint
CREATE INDEX "dealer_news_state" ON "dealer_news" USING btree ("customer_id","state");