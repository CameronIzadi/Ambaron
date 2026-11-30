ALTER TABLE "conversations" ADD COLUMN "provider_health" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "provider_health_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "paced_since" timestamp with time zone;--> statement-breakpoint
-- The texting provider's word on a chat's health (docs/alerts.md, "Pacing"), written only by
-- owner-role code (recordChatHealth in src/alerts/store.ts). The run role gets no UPDATE on any
-- of the three: its one column grant on conversations stays provider_chat_id
-- (0001_row_security.sql), so a run may read them and never write them. The status is one of the
-- four the provider documents, lower-cased, and a status is never stored without the time the
-- provider says it changed, nor that time without a status. Written with coalesce so that no
-- part of it can be NULL: a CHECK that comes out NULL lets the row through.
ALTER TABLE conversations ADD CONSTRAINT conversations_provider_health_check
  CHECK (
    (provider_health IS NULL AND provider_health_at IS NULL)
    OR (coalesce(provider_health IN ('healthy', 'at_risk', 'critical', 'opted_out'), false)
        AND provider_health_at IS NOT NULL)
  );
--> statement-breakpoint
-- The run role keeps its table-wide INSERT on conversations (0001_row_security.sql), which covers
-- these three new columns too: a run that inserted a second thread of the buyer's with a status
-- and a stretch's start could hold every unasked text of theirs. A grant on a column list cannot
-- close that, because Drizzle names every column in an INSERT, with DEFAULT for those not given,
-- and a column named with DEFAULT needs the grant too (as listings_stored_unshown says). So this
-- trigger does, for the run role only: a run stores a thread with none of the three, and only
-- owner-role code writes them afterwards.
CREATE FUNCTION conversations_run_stores_no_health() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND (NEW.provider_health IS NOT NULL
     OR NEW.provider_health_at IS NOT NULL OR NEW.paced_since IS NOT NULL) THEN
    RAISE EXCEPTION 'a run stores a thread with no word from the texting provider on its health';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER conversations_run_stores_no_health BEFORE INSERT ON conversations
  FOR EACH ROW EXECUTE FUNCTION conversations_run_stores_no_health();
