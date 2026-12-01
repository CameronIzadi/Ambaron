-- "Continue with Google" (docs/account.md, "Signing in with Google"): the rights and values of
-- google_links, and the pairing of a session with the link it came from. Hand-written, as the
-- rights of signin_links and web_sessions are in 0001_row_security.sql: drizzle-kit does not
-- manage these.
--
-- google_links holds a customer id, so it follows the rule of every such table: row security,
-- and a policy that would hold the run role to its own customer's rows. With no grant the policy
-- is never reached. It is there so that a grant added by mistake later would still not show one
-- customer another's rows. Only owner-role code (src/account/service.ts) reads or writes it: no
-- run, no tool, and not the router.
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
-- A session started by a Google sign-in names the link it came from, and that link must be the
-- same customer's: the plain foreign key in 0032_website_plan_and_google.sql would accept another
-- customer's link id. Removing the link deletes every session it started, through either key. A session a
-- texted link started has no link, and then this is not checked: with a null in it a foreign key
-- holds.
CREATE UNIQUE INDEX google_links_customer_and_id ON google_links (customer_id, id);
--> statement-breakpoint
ALTER TABLE web_sessions ADD CONSTRAINT web_sessions_google_link_id_same_customer
  FOREIGN KEY (customer_id, google_link_id) REFERENCES google_links (customer_id, id)
  ON DELETE CASCADE;
