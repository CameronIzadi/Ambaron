ALTER TABLE "listings" ADD COLUMN "recall_count" integer;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "recall_park" boolean;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "recalls_checked_at" timestamp with time zone;--> statement-breakpoint
-- The three columns above are for the recalls the US safety agency lists for a car's model
-- year, make and model (docs/listings.md, "Stored rows"). A count past a thousand is no
-- answer that agency gives for one model year, so it is taken for a fault and refused. The
-- run role gets no UPDATE on any of the three: like a car's facts, they are written by
-- owner-role code. It may insert them, as it may any column of a car it stores.
ALTER TABLE listings ADD CONSTRAINT listings_recall_count_check
  CHECK (recall_count IS NULL OR recall_count BETWEEN 0 AND 1000);
--> statement-breakpoint
-- A new search's first cards carry the figure against similar cars (docs/searches.md, "The
-- tools"), so the tool that saves the search stores it on the first results it inserts. This
-- replaces listings_stored_unshown of 0001_row_security.sql, which refused that figure from a
-- run, and keeps the rest of it: a run still stores no car as already shown. It is safe
-- because the figure comes from the desk's own statistics call, made by code in the tool from
-- the search's stored fields, and no tool takes a number, so no model can plant one. A run
-- still gets no UPDATE on similar_median or similar_count: the figure is written when the row
-- is inserted, or later by the check as the owner role. listings_run_stores_first_results
-- (0005_listing_rules.sql) still holds a run to considered first results.
CREATE OR REPLACE FUNCTION listings_stored_unshown() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND (NEW.shown_at IS NOT NULL OR NEW.shown_seq IS NOT NULL
     OR NEW.shown_price IS NOT NULL) THEN
    RAISE EXCEPTION 'a run stores a car before it is shown';
  END IF;
  RETURN NEW;
END
$$;
