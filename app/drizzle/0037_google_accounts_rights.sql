-- "Continue with Google" (docs/account.md, "Signing in with Google"): the rights and values of
-- google_accounts, and the rule that a session is a customer's or a Google account's. Hand-written,
-- as the rights of signin_links and web_sessions are in 0001_row_security.sql: drizzle-kit does
-- not manage these.
--
-- The server still running during a deploy (AGENTS.md, "Schema change"): no server in production
-- ever ran with google_links, which was made and replaced on this branch before it was merged, so
-- nothing is renamed or carried over here, only made. The old server writes a session with a
-- customer and no Google account, which the CHECK below accepts, and never reads a session the
-- new server started for a Google account alone, since it finds a session's buyer through
-- web_sessions.customer_id, which such a session leaves null. signups.google_account_id and
-- signups.web_session_id are nullable with no default, and the old server neither reads nor
-- writes them.
--
-- The order of the statements in 0036_google_accounts.sql is not drizzle-kit's: they were put in
-- order by hand so that every statement on signups comes before any statement on web_sessions
-- (the foreign key from signups.web_session_id, which locks web_sessions too, last among those on
-- signups). The sweep of the server version still running during a deploy (Account.sweep) deletes
-- from signups and then from web_sessions in one transaction; a migration that locked web_sessions
-- first and then waited for signups could wait on that sweep while the sweep waited on it, and
-- PostgreSQL would end one of the two. Taken in the sweep's own order, the migration waits for the
-- sweep to finish, or the sweep waits for the migration. This file's own statements touch
-- google_accounts and web_sessions only.
--
-- google_accounts holds a customer id, so it follows the rule of every such table: row security,
-- and a policy that would hold the run role to its own customer's rows. With no grant the policy
-- is never reached. It is there so that a grant added by mistake later would still not show one
-- customer another's rows; a row with no customer yet matches no run's customer at all. Only
-- owner-role code (src/account/service.ts, src/account/google-connect.ts and the router's
-- owner-role step) reads or writes it: no run and no tool.
ALTER TABLE google_accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON google_accounts FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON google_accounts FROM ambaron_app;
--> statement-breakpoint
-- Google's id for an account is a non-empty string of at most 255 characters, and the address
-- is held to a typed sign-up's length, as the flow keeps them.
ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_values_check
  CHECK (length(sub) BETWEEN 1 AND 255 AND length(email) BETWEEN 3 AND 254);
--> statement-breakpoint
-- A Google account is tied to a customer at a moment: connected_at is set exactly when
-- customer_id is, by the phone's YES or by Connect Google.
ALTER TABLE google_accounts ADD CONSTRAINT google_accounts_connected_check
  CHECK ((customer_id IS NULL) = (connected_at IS NULL));
--> statement-breakpoint
-- A session is exactly one of: a customer's, started by a texted link, or a Google account's,
-- started by "Continue with Google" and its customer's only through the Google account. There is
-- no pairing key between the two, as there was for google_links: a Google account's session has
-- no customer of its own to pair, and it follows the account to whichever customer the account is
-- tied to when the session is read. Removing the Google account deletes its sessions (the foreign
-- key's ON DELETE CASCADE in 0036_google_accounts.sql).
ALTER TABLE web_sessions ADD CONSTRAINT web_sessions_owner_check
  CHECK ((customer_id IS NULL) <> (google_account_id IS NULL));
