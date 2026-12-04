-- The Buying Pass's waitlist from the website (docs/pass-waitlist.md): its rights and its values.
-- Hand-written, as 0033_waitlist_rights.sql is for the sign-up cap's waitlist: drizzle-kit does
-- not manage these.
--
-- No run may read or write pass_waitlist. A buyer's row names the buyer and goes with them by its
-- cascade, but nothing in a run needs it: the website reads and writes it as the owner role
-- (src/billing/pass-waitlist.ts), and a visitor's row is nobody's. So row security is on with no
-- policy at all, which shows the run role no row even after a mistaken grant, and the run role is
-- given no grant of any kind, as signups and waitlist are.
ALTER TABLE pass_waitlist ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON pass_waitlist FROM ambaron_app;
--> statement-breakpoint
-- And from PUBLIC, which every role is in: a database whose default privileges grant something on
-- new tables to everyone would otherwise give a run that right here (found by the review of
-- 2026-12-01, which truncated the table as the run role on such a database).
REVOKE ALL ON pass_waitlist FROM PUBLIC;
--> statement-breakpoint
-- A row is a buyer's (customer_id) or a visitor's address (email), never both. A row with neither
-- is one a visitor's leave emptied: the address is gone, and the row stays for a day as a counted
-- place under the day's limits, so that leaving frees none (src/billing/pass-waitlist.ts).
-- email_key is the whole address in lower case, set with it and only with it, so code cannot store
-- a key that splits one address in two. A state is two capital letters.
ALTER TABLE pass_waitlist ADD CONSTRAINT pass_waitlist_values_check
  CHECK (
    (customer_id IS NULL OR email IS NULL)
    AND ((email IS NULL) = (email_key IS NULL))
    AND (email_key IS NULL OR email_key = lower(email))
    AND state ~ '^[A-Z]{2}$'
  );
