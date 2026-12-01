ALTER TABLE "events" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "failure_cause" text;