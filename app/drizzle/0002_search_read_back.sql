-- A search counts only once its read-back has been sent (docs/searches.md, rule 2). The step
-- that records the read-back as sent makes the search active, as the run role. A grant on a
-- column list says which columns a run may change, not to what, so a run that could set the
-- status at will could make a search active whose read-back never went out, and the buyer
-- would be watched for a search they were never shown. This trigger says what a grant
-- cannot, for the run role only, in the style of listings_stored_unshown:
--
-- - A run stores a search as pending, never as active, and with nothing a check writes: no
--   check time, no counts and no idle question. Those are the owner role's.
-- - A run makes a search active, from any other status, only when read_back_action_id names
--   that buyer's own text, recorded as sent, that read back this very search. A search that
--   was paused had its read-back sent when it was first made active, so resuming it passes.
-- - An ended or replaced search stays so.
CREATE FUNCTION searches_read_back_first() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user <> 'ambaron_app' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'active' THEN
      RAISE EXCEPTION 'a run stores a search as pending: it is active only once its read-back is sent';
    END IF;
    IF NEW.next_check_at IS NOT NULL OR NEW.last_checked_at IS NOT NULL
       OR NEW.check_count <> 0 OR NEW.failed_checks <> 0 OR NEW.idle_asked_at IS NOT NULL THEN
      RAISE EXCEPTION 'a run stores a search with nothing a check writes';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('ended', 'replaced') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'an ended or replaced search stays so';
  END IF;
  IF NEW.status = 'active' AND OLD.status <> 'active' AND NOT EXISTS (
    SELECT 1 FROM actions a
    WHERE a.id = NEW.read_back_action_id
      AND a.customer_id = NEW.customer_id
      AND a.kind = 'message.send'
      AND a.status = 'sent'
      AND a.payload -> 'readBack' ->> 'search' = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'a search is made active only once the text that reads it back is sent';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER searches_read_back_first BEFORE INSERT OR UPDATE ON searches
  FOR EACH ROW EXECUTE FUNCTION searches_read_back_first();
