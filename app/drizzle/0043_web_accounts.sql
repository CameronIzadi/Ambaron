ALTER TABLE "web_sessions" ADD COLUMN "via" text;--> statement-breakpoint
ALTER TABLE "google_accounts" ALTER COLUMN "sub" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "google_accounts" ALTER COLUMN "email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "google_accounts" ALTER COLUMN "email_authoritative" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "google_accounts" ADD COLUMN "proved_email" text;--> statement-breakpoint
ALTER TABLE "google_accounts" ADD COLUMN "proved_email_key" text;--> statement-breakpoint
ALTER TABLE "google_accounts" ADD COLUMN "email_proved_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "google_accounts_proved_email_key" ON "google_accounts" USING btree ("proved_email_key");--> statement-breakpoint
CREATE INDEX "google_accounts_google_email_key" ON "google_accounts" USING btree (lower("email"));