-- One account for Google and for an address a mailed code proves (docs/account.md, "One account,
-- two ways to prove it"): the values of the columns 0043_web_accounts.sql added, and how a
-- session was started. Hand-written, as the rights of google_accounts are in
-- 0040_google_accounts_rights.sql: drizzle-kit does not manage these. Row security, the policy
-- and the revoke on google_accounts are 0040's and are unchanged: no grant is added here.
--
-- Nothing is renamed in the database. The table stays google_accounts and its columns sub, email
-- and email_authoritative, which the code calls googleSub, googleEmail and googleAuthoritative;
-- web_sessions.google_account_id and signups.google_account_id stay too. The server of the
-- version before this one (AGENTS.md, "Schema change") asks for every one of them by name while a
-- deploy runs.
--
-- What that server writes, and why each CHECK below passes it:
-- - It inserts an account with sub, email and email_authoritative all set, and never touches
--   proved_email, proved_email_key or email_proved_at. So the Google columns are set together,
--   the proved ones together (all null), and the account has an identity.
-- - It updates email and email_authoritative to values that are set, and customer_id with
--   connected_at together (0040's google_accounts_connected_check, unchanged).
-- - It deletes an account on Disconnect, whatever the account holds, where this version keeps an
--   account that also has a proved address and clears only its Google side. That is a known limit
--   of the deploy window (docs/account.md), and it cannot happen before BUYER_MAIL is set, which is
--   only after the deploy that carries this migration has finished.
-- - It starts a session with a customer and no account, or an account and no customer, and writes
--   no via. So web_sessions.via is nullable with no default, and the CHECK accepts a null via; a
--   session's way in is read as via, or 'link' when it names a customer and 'google' otherwise
--   (sessionVia in src/account/service.ts), which is true of every row that server writes.
--
-- What the server of the version before this one shows of a row this version writes, until it
-- stops: an account that has only a proved address is shown on its account page as a Google
-- account with no address, and a session a code started opens that buyer's page there as a Google
-- session would. Both end when that server does (docs/account.md, the known limits).
--
-- The order of the statements in 0043_web_accounts.sql is not drizzle-kit's: the one on
-- web_sessions comes before every one on google_accounts, and this file keeps that order. The
-- running server's sweep (Account.sweep) deletes from signups, then from web_sessions, and only
-- then reads and deletes google_accounts, in one transaction; the migrations run in one
-- transaction too, and each ALTER TABLE takes its table whole, so taken in the sweep's own order
-- the migration waits for the sweep or the sweep for the migration, and neither waits on the
-- other in a circle. Neither file touches signups. A "Continue with Google" at the same moment
-- takes google_accounts and then web_sessions, the other order: PostgreSQL ends one of the two,
-- and when it is the migration the deploy stops before the new server starts and the server still
-- running carries on. A sign-in is rare and short; the sweep runs at every pass.
ALTER TABLE web_sessions ADD CONSTRAINT web_sessions_via_check
  CHECK (
    via IS NULL
    OR (via IN ('link', 'google', 'email') AND (via = 'link') = (customer_id IS NOT NULL))
  );
--> statement-breakpoint
-- A proved address is held to a typed sign-up's length, as cleanSignUpEmail keeps it, and its key
-- is exactly the address in lower case, so the unique index on the key holds the address.
ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_proved_values_check
  CHECK (
    length(proved_email) BETWEEN 3 AND 254
    AND proved_email_key = lower(proved_email)
  );
--> statement-breakpoint
-- A proved address is the address, its key and when it was proved: all three or none.
ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_proved_together_check
  CHECK (
    (proved_email IS NULL) = (proved_email_key IS NULL)
    AND (proved_email IS NULL) = (email_proved_at IS NULL)
  );
--> statement-breakpoint
-- Google's side is its id, its address and whether Google is authoritative for that address: all
-- three or none. Disconnecting Google from an account that keeps a proved address clears the
-- three together.
ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_google_together_check
  CHECK (
    (sub IS NULL) = (email IS NULL)
    AND (sub IS NULL) = (email_authoritative IS NULL)
  );
--> statement-breakpoint
-- An account is opened by something: a Google account, a proved address, or both. One with
-- neither could open nothing and would be found only by its id.
ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_identity_check
  CHECK (sub IS NOT NULL OR proved_email_key IS NOT NULL);
