-- The presses of the free check's "get me other quotes" (docs/check.md): its rights and its values.
-- Hand-written, as 0066_checks_rights.sql is for checks: drizzle-kit does not manage these.
--
-- check_demand belongs to no customer, and only owner-role code (src/check/store.ts) reads or
-- writes it.
-- Row security with no policy at all, and no grant of any kind to the run role or to PUBLIC.
--
-- Nothing of the server of the version before this one touches the table.
ALTER TABLE check_demand ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON check_demand FROM ambaron_app;
--> statement-breakpoint
REVOKE ALL ON check_demand FROM PUBLIC;
--> statement-breakpoint
-- A kind is one of the two; a state is two capital letters; a band is a whole number of $100.
ALTER TABLE check_demand ADD CONSTRAINT check_demand_values_check
  CHECK (
    kind IN ('car_quote', 'repair')
    AND (state IS NULL OR state ~ '^[A-Z]{2}$')
    AND (total_band_cents IS NULL OR (total_band_cents >= 0 AND total_band_cents % 10000 = 0))
  );
