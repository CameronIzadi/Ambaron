-- The fix round after step 1's review (2026-12-07). The columns and the index are drizzle-kit's;
-- the statements after them are hand-written, as the rights migrations are. Numbered 0074 because
-- 0073 went to the billing fix round.
ALTER TABLE "searches" ADD COLUMN "idle_paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "household_cars" ADD COLUMN "added_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "household_cars_customer_added_key" ON "household_cars" USING btree ("customer_id","added_key") WHERE "household_cars"."added_key" is not null;--> statement-breakpoint
-- Finding M4. A car added by text carries the key of the text that added it (carAddedKey in
-- src/vehicles/tools.ts: the event's id and the car as the model named it), so that a second try
-- of the same event finds the car its first try added and adds none. The run role already inserts
-- whole rows of household_cars (0061), so it may set the key; it still updates none. The key is a
-- 40-character hex digest (idempotencyKey in src/core/ids.ts).
ALTER TABLE household_cars ADD CONSTRAINT household_cars_added_key_check
  CHECK (added_key IS NULL OR added_key ~ '^[0-9a-f]{40}$');
--> statement-breakpoint
-- Finding M8. A Resume link in the idle pause's email names the moment of that one pause
-- (src/alerts/mail-links.ts), and works only while that pause is the search's state. The housekeeping
-- pass sets idle_paused_at in the statement that pauses the search; any other statement that
-- changes the search's status (a resume, a pause or an end, from the website, a text or anything
-- else) clears it here, so an old link never resumes a later pause. The run role has no UPDATE on
-- the column (0001 grants it columns by name), and a trigger's change needs none.
ALTER TABLE searches ADD CONSTRAINT searches_idle_paused_check
  CHECK (idle_paused_at IS NULL OR status = 'paused');
--> statement-breakpoint
CREATE FUNCTION searches_idle_pause_ends() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NEW.idle_paused_at IS NOT DISTINCT FROM OLD.idle_paused_at THEN
    NEW.idle_paused_at := NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER searches_idle_pause_ends BEFORE UPDATE ON searches
  FOR EACH ROW EXECUTE FUNCTION searches_idle_pause_ends();
--> statement-breakpoint
-- Finding L1. The run role inserts whole rows of searches (0001), so it could store a search with
-- the owner's mail columns already set: mail_off_at (a stop pressed in an email, 0063, which the run
-- role may not update since 0064) or idle_paused_at (above). A run's insert keeps both empty here.
-- customers needs nothing of the kind: the run role inserts no customer.
CREATE FUNCTION searches_run_inserts_no_mail_columns() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app'
     AND (NEW.mail_off_at IS NOT NULL OR NEW.idle_paused_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a run adds a search with its mail_off_at and idle_paused_at empty';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER searches_run_inserts_no_mail_columns BEFORE INSERT ON searches
  FOR EACH ROW EXECUTE FUNCTION searches_run_inserts_no_mail_columns();