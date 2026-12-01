-- The owner's faults (docs/owner.md). Hand-written, as 0001_row_security.sql is: every line here
-- that drizzle-kit does not manage. The table itself is in the owner's faults' generated
-- migration (owner_faults.sql).
--
-- - owner_faults is nobody's: a fault the owner must act on himself, named from a closed list in
--   code, with one internal id or a day. It has no customer id and no link to any table, so it
--   outlives the row it is about, a deleted buyer's included. It is closed to the run role
--   exactly as signups is: row security on, no policy at all, and no right of any kind, so no run
--   can read or write a fault even through a mistaken grant. Only owner-role code in src/owner/
--   reaches it.
-- - The CHECKs hold what may leave the server to fixed shapes: a name of lower-case letters and
--   underscores; an `about` that is a uuid's shape or a day's shape and nothing else, so no phone
--   number, address, name, amount or provider's id can be stored as one; one of the six states;
--   a refusal's fixed word, there exactly when the state is refused; and the times that go with
--   each state. Written so that no part can be NULL: a CHECK that comes out NULL lets the row
--   through.

ALTER TABLE owner_faults ADD CONSTRAINT owner_faults_check
  CHECK (
    coalesce(fault ~ '^[a-z_]{1,60}$', false)
    AND coalesce(
      about ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR about ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',
      false)
    AND state IN ('stored', 'sending', 'sent', 'refused', 'unknown', 'listed')
    AND (state = 'refused') = (refusal IS NOT NULL)
    AND coalesce(refusal ~ '^[a-z_]{1,40}$', true)
    AND (state <> 'sending' OR claimed_at IS NOT NULL)
    AND (state IN ('stored', 'sending')) = (settled_at IS NULL)
  );
--> statement-breakpoint
ALTER TABLE owner_faults ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON owner_faults FROM ambaron_app;
