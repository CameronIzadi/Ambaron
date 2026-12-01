-- The waitlist (docs/waitlist.md): its rights and its values. Hand-written, as
-- 0001_row_security.sql is for signups: drizzle-kit does not manage these. The new column
-- signups.holds_place needs no grant: the run role has no right on signups at all.
--
-- waitlist is nobody's, as signups is: a row is an email address waiting for a place under the
-- sign-up cap. It has no customer id, so there is nothing for a policy to compare. Row security
-- with no policy at all means that even a mistaken grant would show the run role no row, and the
-- run role is given no grant of any kind: only owner-role code (src/account/waitlist.ts) reads or
-- writes it.
ALTER TABLE waitlist ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON waitlist FROM ambaron_app;
--> statement-breakpoint
-- An address may have several rows, and email_key groups them: it is the whole address in lower
-- case, so code cannot store a key that splits one address in two. A state is two capital letters,
-- or not given yet. A token comes with its end, and an invitation with when it was made.
ALTER TABLE waitlist ADD CONSTRAINT waitlist_values_check
  CHECK (
    email_key = lower(email)
    AND (state IS NULL OR state ~ '^[A-Z]{2}$')
    AND ((state_token_hash IS NULL) = (state_token_expires_at IS NULL))
    AND ((invite_token_hash IS NULL) = (invite_expires_at IS NULL))
    AND ((invite_token_hash IS NULL) = (invited_at IS NULL))
  );
