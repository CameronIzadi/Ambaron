CREATE TABLE "dealer_future_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"email_id" uuid NOT NULL,
	"dealer_id" uuid NOT NULL,
	"asked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealer_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dealer_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"invited_address" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "dealer_optins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dealer_id" uuid NOT NULL,
	"door" text NOT NULL,
	"invite_id" uuid,
	"designated_address" text NOT NULL,
	"agreed_by_name" text,
	"agreed_by_role" text,
	"agreed_at" timestamp with time zone NOT NULL,
	"evidence" text,
	"reply_from" text,
	"other_domain" boolean DEFAULT false NOT NULL,
	"evidence_email_id" uuid,
	"customer_id" uuid,
	"status" text NOT NULL,
	"confirmed_how" text,
	"confirmed_at" timestamp with time zone,
	"confirmation" text,
	"confirm_token_hash" text,
	"confirm_expires_at" timestamp with time zone,
	"confirmation_claimed_at" timestamp with time zone,
	"confirmation_sent_at" timestamp with time zone,
	"confirmation_message_id" text,
	"confirmation_provider_ref" text,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealer_pending_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"kind" text NOT NULL,
	"permanent" boolean NOT NULL,
	"recipients" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"applied_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"next_try_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealer_send_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text,
	"recipient" text NOT NULL,
	"customer_id" uuid,
	"thread_id" uuid,
	"action_id" uuid,
	"optin_id" uuid,
	"dealer_id" uuid,
	"state" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "dealer_suppression_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"suppression_id" uuid NOT NULL,
	"customer_id" uuid,
	"email_id" uuid,
	"report_ref" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealer_suppressions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"address" text,
	"dealer_id" uuid,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text NOT NULL,
	"name" text NOT NULL,
	"website" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_address" text,
	"address_kind" text,
	"address_source_url" text,
	"address_visible" boolean,
	"address_title" text,
	"address_found_at" timestamp with time zone,
	"form_url" text,
	"form_fields" jsonb,
	"form_challenge" boolean,
	"form_complete" boolean,
	"form_by_script" boolean DEFAULT false NOT NULL,
	"form_found_at" timestamp with time zone,
	"site_maker" text,
	"site_state" text DEFAULT 'unread' NOT NULL,
	"site_refused_step" text,
	"site_read_at" timestamp with time zone,
	"agreed_address" text,
	"agreed_via" text,
	"agreed_at" timestamp with time zone,
	"agreed_optin_id" uuid,
	"asked_about_future_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pass_dealers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"pass_id" uuid,
	"search_id" uuid,
	"dealer_id" uuid NOT NULL,
	"listing_id" uuid,
	"reach" text NOT NULL,
	"reach_reason" text,
	"refused_step" text,
	"has_form" text NOT NULL,
	"form_demands_phone" text NOT NULL,
	"looked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD COLUMN "pass_id" uuid;--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD COLUMN "listing_id" uuid;--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD COLUMN "dealer_id" uuid;--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD COLUMN "wave" integer;--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD COLUMN "reached_by" text;--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD COLUMN "reply" text;--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD COLUMN "close_reason" text;--> statement-breakpoint
ALTER TABLE "dealer_future_questions" ADD CONSTRAINT "dealer_future_questions_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_future_questions" ADD CONSTRAINT "dealer_future_questions_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_invites" ADD CONSTRAINT "dealer_invites_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_optins" ADD CONSTRAINT "dealer_optins_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_optins" ADD CONSTRAINT "dealer_optins_invite_id_dealer_invites_id_fk" FOREIGN KEY ("invite_id") REFERENCES "public"."dealer_invites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_optins" ADD CONSTRAINT "dealer_optins_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_send_receipts" ADD CONSTRAINT "dealer_send_receipts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_send_receipts" ADD CONSTRAINT "dealer_send_receipts_optin_id_dealer_optins_id_fk" FOREIGN KEY ("optin_id") REFERENCES "public"."dealer_optins"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_send_receipts" ADD CONSTRAINT "dealer_send_receipts_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_suppression_sources" ADD CONSTRAINT "dealer_suppression_sources_suppression_id_dealer_suppressions_id_fk" FOREIGN KEY ("suppression_id") REFERENCES "public"."dealer_suppressions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_suppression_sources" ADD CONSTRAINT "dealer_suppression_sources_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_suppressions" ADD CONSTRAINT "dealer_suppressions_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_dealers" ADD CONSTRAINT "pass_dealers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_dealers" ADD CONSTRAINT "pass_dealers_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_future_questions_thread" ON "dealer_future_questions" USING btree ("thread_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_invites_token" ON "dealer_invites" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_invites_one_live" ON "dealer_invites" USING btree ("dealer_id") WHERE "dealer_invites"."used_at" is null and "dealer_invites"."withdrawn_at" is null;--> statement-breakpoint
CREATE INDEX "dealer_optins_dealer" ON "dealer_optins" USING btree ("dealer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_optins_confirm_token" ON "dealer_optins" USING btree ("confirm_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_optins_evidence_email" ON "dealer_optins" USING btree ("evidence_email_id");--> statement-breakpoint
CREATE INDEX "dealer_optins_confirmation" ON "dealer_optins" USING btree ("confirmation");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_pending_reports_ref" ON "dealer_pending_reports" USING btree ("provider","provider_ref","kind");--> statement-breakpoint
CREATE INDEX "dealer_pending_reports_due" ON "dealer_pending_reports" USING btree ("next_try_at");--> statement-breakpoint
CREATE INDEX "dealer_pending_reports_expires" ON "dealer_pending_reports" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_send_receipts_ref" ON "dealer_send_receipts" USING btree ("provider","provider_ref") WHERE "dealer_send_receipts"."provider_ref" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_send_receipts_action" ON "dealer_send_receipts" USING btree ("action_id") WHERE "dealer_send_receipts"."action_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_send_receipts_optin" ON "dealer_send_receipts" USING btree ("optin_id") WHERE "dealer_send_receipts"."optin_id" is not null;--> statement-breakpoint
CREATE INDEX "dealer_send_receipts_recipient" ON "dealer_send_receipts" USING btree ("recipient");--> statement-breakpoint
CREATE INDEX "dealer_suppression_sources_suppression" ON "dealer_suppression_sources" USING btree ("suppression_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_suppressions_address" ON "dealer_suppressions" USING btree ("address") WHERE "dealer_suppressions"."scope" = 'address';--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_suppressions_dealer" ON "dealer_suppressions" USING btree ("dealer_id") WHERE "dealer_suppressions"."scope" = 'dealer';--> statement-breakpoint
CREATE UNIQUE INDEX "dealers_provider_ref" ON "dealers" USING btree ("provider","provider_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "pass_dealers_pass_dealer" ON "pass_dealers" USING btree ("customer_id","pass_id","dealer_id") WHERE "pass_dealers"."pass_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_dealers_search_dealer" ON "pass_dealers" USING btree ("customer_id","search_id","dealer_id") WHERE "pass_dealers"."pass_id" is null;--> statement-breakpoint
CREATE INDEX "pass_dealers_customer" ON "pass_dealers" USING btree ("customer_id");--> statement-breakpoint
ALTER TABLE "dealer_threads" ADD CONSTRAINT "dealer_threads_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_threads_pass_dealer" ON "dealer_threads" USING btree ("customer_id","pass_id","dealer_id");--> statement-breakpoint
CREATE INDEX "dealer_threads_dealer" ON "dealer_threads" USING btree ("dealer_id");