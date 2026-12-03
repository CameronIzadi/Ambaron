CREATE TABLE "google_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sub" text NOT NULL,
	"email" text NOT NULL,
	"email_authoritative" boolean NOT NULL,
	"customer_id" uuid,
	"connected_at" timestamp with time zone,
	"asked_customer_id" uuid,
	"asked_until" timestamp with time zone,
	"asked_event_id" uuid,
	"asked_session_id" uuid,
	"connected_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "google_accounts" ADD CONSTRAINT "google_accounts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_accounts" ADD CONSTRAINT "google_accounts_asked_customer_id_customers_id_fk" FOREIGN KEY ("asked_customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "google_accounts_sub" ON "google_accounts" USING btree ("sub");--> statement-breakpoint
CREATE UNIQUE INDEX "google_accounts_customer" ON "google_accounts" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "google_accounts_asked_customer" ON "google_accounts" USING btree ("asked_customer_id");--> statement-breakpoint
ALTER TABLE "signups" ADD COLUMN "google_account_id" uuid;--> statement-breakpoint
ALTER TABLE "signups" ADD COLUMN "web_session_id" uuid;--> statement-breakpoint
ALTER TABLE "signups" ADD CONSTRAINT "signups_google_account_id_google_accounts_id_fk" FOREIGN KEY ("google_account_id") REFERENCES "public"."google_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signups_google_account" ON "signups" USING btree ("google_account_id");--> statement-breakpoint
ALTER TABLE "signups" ADD CONSTRAINT "signups_web_session_id_web_sessions_id_fk" FOREIGN KEY ("web_session_id") REFERENCES "public"."web_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_sessions" ALTER COLUMN "customer_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "web_sessions" ADD COLUMN "google_account_id" uuid;--> statement-breakpoint
ALTER TABLE "web_sessions" ADD CONSTRAINT "web_sessions_google_account_id_google_accounts_id_fk" FOREIGN KEY ("google_account_id") REFERENCES "public"."google_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_sessions_google_account" ON "web_sessions" USING btree ("google_account_id");
