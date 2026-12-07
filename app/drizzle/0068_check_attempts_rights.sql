-- The free check's counts for its limits (docs/check.md): its rights and its values.
-- Hand-written, as 0066_checks_rights.sql is for checks: drizzle-kit does not manage these.
--
-- check_attempts belongs to no customer, and only owner-role code (src/check/store.ts) reads or
-- writes it.
-- Row security with no policy at all, and no grant of any kind to the run role or to PUBLIC.
--
-- Nothing of the server of the version before this one touches the table.
ALTER TABLE check_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON check_attempts FROM ambaron_app;
--> statement-breakpoint
REVOKE ALL ON check_attempts FROM PUBLIC;
--> statement-breakpoint
-- An outcome is one of four words once known. A cost is never negative.
ALTER TABLE check_attempts ADD CONSTRAINT check_attempts_values_check
  CHECK (
    (outcome IS NULL OR outcome IN ('read', 'not_a_document', 'refused', 'failed'))
    AND cost_micros >= 0
  );
