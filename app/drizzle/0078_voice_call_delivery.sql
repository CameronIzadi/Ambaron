ALTER TABLE "voice_calls" ADD COLUMN "outcome_delivered_at" timestamp with time zone;--> statement-breakpoint
-- An outcome is handed on only once the call has one: ended, refused or failed.
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_delivered_check
  CHECK (outcome_delivered_at IS NULL OR status IN ('ended', 'refused', 'failed'));
