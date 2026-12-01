ALTER TABLE "billing_accounts" ADD COLUMN "ends_at_period_end" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "period_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "plus_checkout_id" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "plus_checkout_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "card_setup_id" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "card_setup_applied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "change_pending_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "signin_links" ADD COLUMN "via" text DEFAULT 'form' NOT NULL;