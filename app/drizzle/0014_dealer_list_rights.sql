-- Ambaron's own list of dealers and a dealer's no (docs/dealers.md, "The dealer list"): the
-- values, links, grants, policies and triggers of the tables the dealer list's generated migration (dealer_list.sql) makes, and of
-- the columns it adds to dealer_threads. Hand-written, as 0001_row_security.sql is: drizzle-kit
-- does not manage these. Every hand-written line of the dealer list is in this one file.
--
-- Who may touch what:
-- - dealers and dealer_suppressions are shared: no customer id, the same for every buyer. The
--   run role may read them, so a buyer's run can ask how a dealer is reached and whether it said
--   no, and may write neither. Neither holds a buyer's id or a buyer's email's id.
-- - dealer_invites and dealer_pending_reports belong to nobody: row security on, no policy, no
--   grant. Only owner-role code (src/dealers/directory.ts) reaches them.
-- - dealer_optins and dealer_suppression_sources may hold a buyer's id beside a stored email's
--   id (the evidence of a yes or a no given in a buyer's thread). They have the customer policy
--   that every table with a customer id has, and no grant at all, so no run can read them.
-- - pass_dealers is a buyer's own: row security, every link paired with the customer id.

-- The shared list. One row a dealer, as the listings provider knows it.
ALTER TABLE dealers ADD CONSTRAINT dealers_identity_check
  CHECK (char_length(provider) BETWEEN 1 AND 40 AND char_length(provider_ref) BETWEEN 1 AND 100
    AND char_length(name) BETWEEN 1 AND 120 AND (website IS NULL OR char_length(website) <= 500));
--> statement-breakpoint
ALTER TABLE dealers ADD CONSTRAINT dealers_site_check
  CHECK (site_state IN ('unread', 'read', 'refused', 'unreadable')
    AND (site_refused_step IS NULL OR (site_state = 'refused'
      AND site_refused_step IN ('robots', 'home', 'later_page')))
    AND (site_maker IS NULL OR char_length(site_maker) <= 60));
--> statement-breakpoint
ALTER TABLE dealers ADD CONSTRAINT dealers_address_check
  CHECK ((published_address IS NULL) = (address_kind IS NULL)
    AND (address_kind IS NULL OR address_kind IN ('role', 'internet_sales_staff'))
    AND (published_address IS NULL OR (published_address = lower(published_address)
      AND char_length(published_address) <= 254))
    AND (address_title IS NULL OR char_length(address_title) <= 120));
--> statement-breakpoint
ALTER TABLE dealers ADD CONSTRAINT dealers_agreed_check
  CHECK ((agreed_address IS NULL) = (agreed_via IS NULL)
    AND (agreed_address IS NULL) = (agreed_at IS NULL)
    AND (agreed_address IS NULL) = (agreed_optin_id IS NULL)
    AND (agreed_via IS NULL OR agreed_via IN ('invite', 'logged_reply', 'thread'))
    AND (agreed_address IS NULL OR (agreed_address = lower(agreed_address)
      AND char_length(agreed_address) <= 254)));
--> statement-breakpoint
ALTER TABLE dealers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY shared_read ON dealers FOR SELECT TO ambaron_app USING (true);
--> statement-breakpoint
GRANT SELECT ON dealers TO ambaron_app;
--> statement-breakpoint
-- A dealer's no: an address or a whole dealer, once each, for a fixed reason.
ALTER TABLE dealer_suppressions ADD CONSTRAINT dealer_suppressions_scope_check
  CHECK ((scope = 'address' AND address IS NOT NULL AND dealer_id IS NULL
      AND address = lower(address) AND char_length(address) <= 254)
    OR (scope = 'dealer' AND dealer_id IS NOT NULL AND address IS NULL));
--> statement-breakpoint
ALTER TABLE dealer_suppressions ADD CONSTRAINT dealer_suppressions_reason_check
  CHECK (reason IN ('opt_out', 'complaint', 'bounce', 'manual'));
--> statement-breakpoint
ALTER TABLE dealer_suppressions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY shared_read ON dealer_suppressions FOR SELECT TO ambaron_app USING (true);
--> statement-breakpoint
GRANT SELECT ON dealer_suppressions TO ambaron_app;
--> statement-breakpoint
-- What a no was read from. A buyer's email is named with its buyer, paired, so a source cannot
-- name another buyer's email; and only the owner reads it.
CREATE UNIQUE INDEX dealer_emails_customer_and_id ON dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_suppression_sources ADD CONSTRAINT dealer_suppression_sources_email_id_same_customer
  FOREIGN KEY (customer_id, email_id) REFERENCES dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_suppression_sources ADD CONSTRAINT dealer_suppression_sources_check
  CHECK ((email_id IS NULL OR customer_id IS NOT NULL)
    AND (report_ref IS NULL OR char_length(report_ref) <= 200)
    AND (note IS NULL OR char_length(note) <= 200)
    AND (email_id IS NOT NULL OR report_ref IS NOT NULL OR note IS NOT NULL));
--> statement-breakpoint
ALTER TABLE dealer_suppression_sources ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_suppression_sources FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON dealer_suppression_sources FROM ambaron_app;
--> statement-breakpoint
-- An invite link's row: nobody's, and no run's.
ALTER TABLE dealer_invites ADD CONSTRAINT dealer_invites_check
  CHECK (token_hash ~ '^[0-9a-f]{64}$' AND expires_at > created_at);
--> statement-breakpoint
ALTER TABLE dealer_invites ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A dealer's yes, by one of three doors, used for nobody until it is confirmed.
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_door_check
  CHECK (door IN ('invite', 'logged_reply', 'thread')
    AND (door = 'invite') = (invite_id IS NOT NULL)
    AND (door = 'invite') = (confirmation IS NOT NULL)
    AND (door = 'thread') = (evidence_email_id IS NOT NULL)
    AND (evidence_email_id IS NULL OR customer_id IS NOT NULL));
--> statement-breakpoint
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_status_check
  CHECK (status IN ('unconfirmed', 'confirmed', 'withdrawn')
    AND (confirmed_how IS NULL OR confirmed_how IN ('link', 'by_hand', 'on_record'))
    AND (status <> 'confirmed' OR (confirmed_how IS NOT NULL AND confirmed_at IS NOT NULL))
    AND (status = 'withdrawn') = (withdrawn_at IS NOT NULL)
    AND (status = 'withdrawn') = (withdrawn_reason IS NOT NULL)
    AND (withdrawn_reason IS NULL
      OR withdrawn_reason IN ('opt_out', 'complaint', 'bounce', 'by_cameron', 'replaced')));
--> statement-breakpoint
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_confirmation_check
  CHECK ((confirmation IS NULL OR confirmation IN ('pending', 'sending', 'sent', 'failed', 'unknown'))
    AND (confirm_token_hash IS NULL OR confirm_token_hash ~ '^[0-9a-f]{64}$')
    AND (confirm_token_hash IS NULL) = (confirm_expires_at IS NULL)
    AND (confirmation IS DISTINCT FROM 'sent' OR confirmation_sent_at IS NOT NULL));
--> statement-breakpoint
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_values_check
  CHECK (designated_address = lower(designated_address) AND char_length(designated_address) <= 254
    AND (agreed_by_name IS NULL OR char_length(agreed_by_name) <= 100)
    AND (agreed_by_role IS NULL OR char_length(agreed_by_role) <= 100)
    AND (evidence IS NULL OR char_length(evidence) <= 4000)
    AND (confirmation_message_id IS NULL OR char_length(confirmation_message_id) <= 500));
--> statement-breakpoint
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_evidence_email_id_same_customer
  FOREIGN KEY (customer_id, evidence_email_id) REFERENCES dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_optins ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_optins FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON dealer_optins FROM ambaron_app;
--> statement-breakpoint
-- A report of a bounce or a complaint that matched nothing yet: nobody's, and no run's.
ALTER TABLE dealer_pending_reports ADD CONSTRAINT dealer_pending_reports_check
  CHECK (kind IN ('bounce', 'complaint') AND (kind = 'bounce' OR NOT permanent)
    AND char_length(provider) BETWEEN 1 AND 40 AND char_length(provider_ref) BETWEEN 1 AND 200
    AND jsonb_typeof(recipients) = 'array' AND jsonb_array_length(recipients) <= 10
    AND expires_at > received_at);
--> statement-breakpoint
ALTER TABLE dealer_pending_reports ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- What a pass found about each dealer with a comparable car. Keyed by the pass, or, before the
-- buyer has one, by the search. Every link paired with the customer id; a car's row may be swept
-- (docs/listings.md, rule 4), and then only the link to it is cleared.
CREATE UNIQUE INDEX passes_customer_and_id ON passes (customer_id, id);
--> statement-breakpoint
ALTER TABLE pass_dealers ADD CONSTRAINT pass_dealers_check
  CHECK ((pass_id IS NOT NULL OR search_id IS NOT NULL)
    AND reach IN ('agreed_address', 'published_sales_address', 'internet_sales_person',
      'not_reachable', 'suppressed')
    AND (reach = 'not_reachable') = (reach_reason IS NOT NULL)
    AND (reach_reason IS NULL OR reach_reason IN ('no_visible_address', 'site_refused',
      'site_unreadable', 'no_website', 'not_read_yet'))
    AND (refused_step IS NULL OR (reach_reason = 'site_refused'
      AND refused_step IN ('robots', 'home', 'later_page')))
    AND has_form IN ('yes', 'no', 'unknown')
    AND form_demands_phone IN ('yes', 'no', 'unknown'));
--> statement-breakpoint
ALTER TABLE pass_dealers ADD CONSTRAINT pass_dealers_pass_id_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id);
--> statement-breakpoint
ALTER TABLE pass_dealers ADD CONSTRAINT pass_dealers_search_id_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES searches (customer_id, id);
--> statement-breakpoint
ALTER TABLE pass_dealers ADD CONSTRAINT pass_dealers_listing_id_same_customer
  FOREIGN KEY (customer_id, listing_id) REFERENCES listings (customer_id, id)
  ON DELETE SET NULL (listing_id);
--> statement-breakpoint
GRANT SELECT, INSERT ON pass_dealers TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (listing_id, reach, reach_reason, refused_step, has_form, form_demands_phone, looked_at)
  ON pass_dealers TO ambaron_app;
--> statement-breakpoint
ALTER TABLE pass_dealers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pass_dealers FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- What a dealer's thread is about. A thread of a pass names its dealer, its wave and how the
-- dealer was reached; the reply is one of addendum 2's words; code's reason for closing it is one
-- of three and only on a closed thread.
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_about_check
  CHECK ((pass_id IS NULL OR (dealer_id IS NOT NULL AND wave IS NOT NULL AND reached_by IS NOT NULL))
    AND (wave IS NULL OR wave IN (1, 2))
    AND (reached_by IS NULL OR reached_by IN ('agreed_address', 'published_sales_address',
      'internet_sales_person'))
    AND (reply IS NULL OR reply IN ('no_reply', 'full_quote', 'partial_price',
      'asked_for_phone_or_call', 'asked_to_text', 'visit_required', 'car_gone', 'wrong_car',
      'opt_out'))
    AND (close_reason IS NULL OR (status = 'closed'
      AND close_reason IN ('opt_out', 'complaint', 'bounce'))));
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_pass_id_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_listing_id_same_customer
  FOREIGN KEY (customer_id, listing_id) REFERENCES listings (customer_id, id)
  ON DELETE SET NULL (listing_id);
--> statement-breakpoint
-- A run opens a thread open, with no reply and no reason for closing (both are code's, as the
-- owner), and never to an address or a dealer that said no: the code that opens one asks first
-- (openDealerThread), and this is the database's backstop. It reads the shared do-not-contact
-- record as the run role, which may read it.
CREATE OR REPLACE FUNCTION dealer_threads_run_opens() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND (NEW.status IS DISTINCT FROM 'open' OR NEW.closed_at IS NOT NULL
       OR NEW.reply IS NOT NULL OR NEW.close_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'a run opens a thread open, and only the owner closes one';
  END IF;
  IF current_user = 'ambaron_app' AND EXISTS (
       SELECT FROM dealer_suppressions s
        WHERE (s.scope = 'address' AND s.address = NEW.their_address)
           OR (s.scope = 'dealer' AND s.dealer_id = NEW.dealer_id)) THEN
    RAISE EXCEPTION 'a thread is never opened to a dealer or an address that asked not to be contacted';
  END IF;
  RETURN NEW;
END
$$;
