-- A buyer's deletion (docs/deletion.md). Hand-written, as 0001_row_security.sql is: every line here
-- that drizzle-kit does not manage. The table and the column are in the deletions' generated
-- migration (deletions.sql).
--
-- - deletions is closed to the run role exactly as owner_faults and signups are: row security on,
--   no policy at all, and no right of any kind, so no run can read or write a deletion even
--   through a mistaken grant. It holds a customer id while the job runs and none after, with no
--   foreign key, so it outlives the rows it removed. Only owner-role code in src/deletion/
--   reaches it.
-- - The CHECKs hold the row to what the job writes: one of the four steps; a buyer named exactly
--   while the job is not done, and a time of its end exactly when it is; a reason to wait that is
--   a fixed word of ours, and none once done; and a phone hash that is a hash's shape and nothing
--   else, so no number can be stored in its place. Written so that no part can be NULL: a CHECK
--   that comes out NULL lets the row through.
-- - customers.closing_at: the run role may read it, as it reads every column of its own buyer's
--   row (the outbox's claim, which runs in the buyer's scope, reads it), and gets no right to
--   write it. This statement changes nothing that is in force: the run role may update one column
--   of customers, the timezone. It is here so that the rule is stated where the column's rights are
--   decided.

ALTER TABLE deletions ADD CONSTRAINT deletions_check
  CHECK (
    step IN ('provider', 'last_text', 'rows', 'done')
    AND (step = 'done') = (customer_id IS NULL)
    AND (step = 'done') = (done_at IS NOT NULL)
    AND (step <> 'done' OR waiting_reason IS NULL)
    AND coalesce(waiting_reason ~ '^[a-z_]{1,40}$', true)
    AND coalesce(phone_hash ~ '^[0-9a-f]{64}$', true)
  );
--> statement-breakpoint
ALTER TABLE deletions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON deletions FROM ambaron_app;
--> statement-breakpoint
REVOKE UPDATE (closing_at) ON customers FROM ambaron_app;
