ALTER TABLE "billing_accounts" ADD COLUMN "reconcile_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "missing_since" timestamp with time zone;