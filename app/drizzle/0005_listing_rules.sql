-- Where a stored car came from (docs/listings.md, "Stored rows"): a first result of a saved
-- or changed search, or a car a scheduled check found. The check tells news from first
-- results by this column alone, so it holds one of the two words.
ALTER TABLE listings ADD CONSTRAINT listings_origin_check
  CHECK (origin IN ('saved', 'check'));
--> statement-breakpoint
-- What a run may store, beside what listings_stored_unshown already says (no shown columns,
-- no figure against similar cars). A run stores a search's first results and nothing else:
-- each as considered, as a first result, and with an end no later than a shown car's life
-- from now. A run that could store a car as a check's find would have it offered as news, and
-- one that could set a far end would keep a provider's data past the licence's limits. Only
-- the check, as the owner role, stores what it found. For the run role only, in the style of
-- listings_stored_unshown.
CREATE FUNCTION listings_run_stores_first_results() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user <> 'ambaron_app' THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM 'considered' THEN
    RAISE EXCEPTION 'a run stores a car as considered';
  END IF;
  IF NEW.origin IS DISTINCT FROM 'saved' THEN
    RAISE EXCEPTION 'a run stores a car only as a first result of the search it saved';
  END IF;
  IF NEW.expires_at > now() + interval '46 days' THEN
    RAISE EXCEPTION 'a run stores a car that ends within 46 days';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER listings_run_stores_first_results BEFORE INSERT ON listings
  FOR EACH ROW EXECUTE FUNCTION listings_run_stores_first_results();
--> statement-breakpoint
-- A car the buyer has been told is no longer listed stays so. A grant on status cannot say
-- from what to what, so a run could otherwise turn a gone car back into one shown, and later
-- checks would report it again. Every write a run makes to listings already leaves a gone row
-- alone (src/listings/store.ts names the status it moves from); this holds the database to it.
CREATE FUNCTION listings_gone_stays_gone() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND OLD.status = 'gone' THEN
    RAISE EXCEPTION 'a car the buyer was told is gone stays as it is';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER listings_gone_stays_gone BEFORE UPDATE ON listings
  FOR EACH ROW EXECUTE FUNCTION listings_gone_stays_gone();
