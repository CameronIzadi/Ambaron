-- "Continue with Google" (docs/account.md, "Signing in with Google"): the rights and values of
-- google_links, and of the two columns it added to signups. Hand-written, as the rights of
-- signin_links and web_sessions are in 0001_row_security.sql: drizzle-kit does not manage these.
--
-- google_links holds a customer id, so it follows the rule of every such table: row security,
-- and a policy that would hold the run role to its own customer's rows. With no grant the policy
-- is never reached. It is there so that a grant added by mistake later would still not show one
-- customer another's rows. Only owner-role code (src/account/service.ts, and src/account/signups.ts
-- in the router's own transaction at the buyer's first text) reads or writes it: no run, no tool.
ALTER TABLE google_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON google_links FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON google_links FROM ambaron_app;
--> statement-breakpoint
-- Google's id for an account is a non-empty string of at most 255 characters, and the address
-- is held to a typed sign-up's length, as the flow keeps them.
ALTER TABLE google_links ADD CONSTRAINT google_links_values_check
  CHECK (length(sub) BETWEEN 1 AND 255 AND length(email) BETWEEN 3 AND 254);
--> statement-breakpoint
-- A sign-up made with Google has both of its Google columns, and a typed one neither. The run
-- role has no right on signups at all, so the new columns need no grant.
ALTER TABLE signups ADD CONSTRAINT signups_google_check
  CHECK (
    (google_sub IS NULL) = (google_authoritative IS NULL)
    AND (google_sub IS NULL OR length(google_sub) BETWEEN 1 AND 255)
  );
