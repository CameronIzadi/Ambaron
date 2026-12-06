-- The line items the free check keeps to improve its checks (docs/check.md): its rights and its values.
-- Hand-written, as 0066_checks_rights.sql is for checks: drizzle-kit does not manage these.
--
-- check_lines_kept belongs to no customer, and only owner-role code (src/check/store.ts) reads or
-- writes it.
-- Row security with no policy at all, and no grant of any kind to the run role or to PUBLIC.
--
-- Nothing of the server of the version before this one touches the table.
ALTER TABLE check_lines_kept ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON check_lines_kept FROM ambaron_app;
--> statement-breakpoint
REVOKE ALL ON check_lines_kept FROM PUBLIC;
--> statement-breakpoint
-- A kind is one of the two; a state is two capital letters; a VIN prefix is at most eleven
-- characters, so that no row can hold a whole VIN; the lines are a JSON array.
ALTER TABLE check_lines_kept ADD CONSTRAINT check_lines_kept_values_check
  CHECK (
    kind IN ('car_quote', 'repair')
    AND (state IS NULL OR state ~ '^[A-Z]{2}$')
    AND (vin_prefix IS NULL OR length(vin_prefix) BETWEEN 1 AND 11)
    AND (vehicle_year IS NULL OR vehicle_year BETWEEN 1900 AND 2100)
    AND (vehicle_condition IS NULL OR vehicle_condition IN ('new', 'used', 'certified', 'not_stated'))
    AND jsonb_typeof(lines) = 'array'
  );
