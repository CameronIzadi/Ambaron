CREATE TABLE "dealer_reply_asks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"pass_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"basis_email_id" uuid,
	"quote_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"question_action_id" uuid,
	"state" text DEFAULT 'waiting' NOT NULL,
	"yes_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "dealer_reply_asks" ADD CONSTRAINT "dealer_reply_asks_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_reply_asks" ADD CONSTRAINT "dealer_reply_asks_pass_id_passes_id_fk" FOREIGN KEY ("pass_id") REFERENCES "public"."passes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_reply_asks" ADD CONSTRAINT "dealer_reply_asks_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_reply_asks" ADD CONSTRAINT "dealer_reply_asks_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_reply_asks" ADD CONSTRAINT "dealer_reply_asks_basis_email_id_dealer_emails_id_fk" FOREIGN KEY ("basis_email_id") REFERENCES "public"."dealer_emails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_reply_asks" ADD CONSTRAINT "dealer_reply_asks_question_action_id_actions_id_fk" FOREIGN KEY ("question_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_reply_asks_action" ON "dealer_reply_asks" USING btree ("action_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_reply_asks_one_waiting" ON "dealer_reply_asks" USING btree ("customer_id") WHERE "dealer_reply_asks"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "dealer_reply_asks_thread" ON "dealer_reply_asks" USING btree ("thread_id");