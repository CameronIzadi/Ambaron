ALTER TABLE "dealer_emails" ADD COLUMN "envelope_domain" text;--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD COLUMN "dkim_domains" text[] DEFAULT '{}' NOT NULL;