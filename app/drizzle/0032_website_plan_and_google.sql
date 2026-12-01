CREATE TABLE "google_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"sub" text NOT NULL,
	"email" text NOT NULL,
	"email_authoritative" boolean NOT NULL,
	"asked_at" timestamp with time zone NOT NULL,
	"allowed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "waitlist" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"email_key" text NOT NULL,
	"state" text,
	"address_hash" text,
	"state_token_hash" text,
	"state_token_expires_at" timestamp with time zone,
	"invited_at" timestamp with time zone,
	"invite_token_hash" text,
	"invite_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "ends_at_period_end" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "period_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "plus_checkout_id" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "plus_checkout_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "card_setup_id" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "card_setup_applied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "change_pending_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "signin_links" ADD COLUMN "via" text DEFAULT 'form' NOT NULL;--> statement-breakpoint
ALTER TABLE "signups" ADD COLUMN "holds_place" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "web_sessions" ADD COLUMN "google_link_id" uuid;--> statement-breakpoint
ALTER TABLE "google_links" ADD CONSTRAINT "google_links_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "google_links_customer" ON "google_links" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_links_sub" ON "google_links" USING btree ("sub");--> statement-breakpoint
CREATE INDEX "waitlist_email_key" ON "waitlist" USING btree ("email_key");--> statement-breakpoint
CREATE UNIQUE INDEX "waitlist_state_token_hash" ON "waitlist" USING btree ("state_token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "waitlist_invite_token_hash" ON "waitlist" USING btree ("invite_token_hash");--> statement-breakpoint
CREATE INDEX "waitlist_created" ON "waitlist" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "web_sessions" ADD CONSTRAINT "web_sessions_google_link_id_google_links_id_fk" FOREIGN KEY ("google_link_id") REFERENCES "public"."google_links"("id") ON DELETE cascade ON UPDATE no action;