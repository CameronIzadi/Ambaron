-- Ambaron's own list of dealers and a dealer's no (docs/dealers.md, "The dealer list"): the
-- values, links, grants, policies and triggers of the tables the dealer list's generated
-- migration (dealer_list.sql) makes, and of the columns it adds to dealer_threads. Hand-written,
-- as 0001_row_security.sql is: drizzle-kit does not manage these. Every hand-written line of the
-- dealer list is in this one file.
--
-- Who may touch what:
-- - dealers and dealer_suppressions are shared: no customer id, the same for every buyer. The
--   run role may read, column by column, only the routing facts a buyer's run needs to say how a
--   dealer is reached and whether it said no (each column's reason is beside its grant below),
--   and may write neither. Nothing it can read says that another buyer had a thread with a
--   dealer, or when: no provenance of an agreement, no time of consent, of asking, of a reading
--   or of a no, and no reason for a no.
-- - dealer_invites and dealer_pending_reports belong to nobody: row security on, no policy, no
--   grant. Only owner-role code (src/dealers/directory.ts) reaches them.
-- - dealer_optins, dealer_suppression_sources, dealer_send_receipts and dealer_future_questions
--   may hold a buyer's id beside a stored email's id or a thread's. They have the customer policy
--   that every table with a customer id has, and no grant at all, so no run can read them.
-- - pass_dealers is a buyer's own: row security, every link paired with the customer id, and its
--   unique keys hold the customer id, so a conflict cannot tell one buyer of another's row.
-- - dealer_threads: from here a run may read its buyer's threads and may not insert one. A
--   thread is opened only by owner-role code after its checks (openDealerThread).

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
-- What a buyer's run may read of a dealer, each for a reason:
--   id: the dealer a thread and a record of the reach name.
--   provider, provider_ref: matching a buyer's car to its dealer by the listings provider's id.
--   name: saying to the buyer which dealer it is.
--   website: whether the dealer has a site at all (reachOf's no_website).
--   published_address, address_kind, address_visible: the published route and which kind it is.
--   agreed_address: the agreed route itself. Not how or when it was agreed, nor which opt-in.
--   site_state, site_refused_step: why a dealer cannot be written to.
--   form_url, form_fields, form_by_script, form_complete: whether its site has a form and whether
--     the form demands a phone, the two facts the reach records.
-- Not readable by a run: first_seen_at, address_source_url, address_title, address_found_at,
-- form_challenge, form_found_at, site_maker, site_read_at, agreed_via, agreed_at,
-- agreed_optin_id and asked_about_future_at: none is needed to route, and the times and the
-- provenance say what other buyers' passes did and when.
GRANT SELECT (id, provider, provider_ref, name, website, published_address, address_kind,
  address_visible, agreed_address, site_state, site_refused_step, form_url, form_fields,
  form_by_script, form_complete) ON dealers TO ambaron_app;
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
-- What a buyer's run may read of a no: only what the grant's and the claim's check needs, which
-- address or which dealer (scope, address, dealer_id). Not its id, its reason or its time, which
-- would say when and how a dealer answered another buyer.
GRANT SELECT (scope, address, dealer_id) ON dealer_suppressions TO ambaron_app;
--> statement-breakpoint
-- What a no was read from. A buyer's email is named with its buyer, paired, so a source cannot
-- name another buyer's email (on dealer_emails_customer_and_id, which the written quotes' rights
-- migration made); and only the owner reads it.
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
-- An invite link's row: nobody's, and no run's. It keeps the address Cameron wrote to with it.
ALTER TABLE dealer_invites ADD CONSTRAINT dealer_invites_check
  CHECK (token_hash ~ '^[0-9a-f]{64}$' AND expires_at > created_at
    AND invited_address = lower(invited_address) AND char_length(invited_address) BETWEEN 3 AND 254);
--> statement-breakpoint
ALTER TABLE dealer_invites ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- A dealer's yes, by one of three doors, used for nobody until it is confirmed. An invite's and
-- a logged reply's carry a confirmation email; a thread's has none and is confirmed on the record.
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_door_check
  CHECK (door IN ('invite', 'logged_reply', 'thread')
    AND (door <> 'invite' OR invite_id IS NOT NULL)
    AND (door = 'thread') = (confirmation IS NULL)
    AND (door = 'thread') = (evidence_email_id IS NOT NULL)
    AND (door = 'logged_reply') = (reply_from IS NOT NULL)
    AND (evidence_email_id IS NULL OR customer_id IS NOT NULL)
    AND (reply_from IS NULL OR (reply_from = lower(reply_from) AND char_length(reply_from) <= 254)));
--> statement-breakpoint
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_status_check
  CHECK (status IN ('unconfirmed', 'confirmed', 'withdrawn')
    AND (confirmed_how IS NULL OR confirmed_how IN ('link', 'by_hand', 'on_record'))
    AND (confirmed_how IS DISTINCT FROM 'on_record' OR door = 'thread')
    AND (status <> 'confirmed' OR (confirmed_how IS NOT NULL AND confirmed_at IS NOT NULL))
    AND (status = 'withdrawn') = (withdrawn_at IS NOT NULL)
    AND (status = 'withdrawn') = (withdrawn_reason IS NOT NULL)
    AND (withdrawn_reason IS NULL
      OR withdrawn_reason IN ('opt_out', 'complaint', 'bounce', 'by_cameron', 'replaced')));
--> statement-breakpoint
ALTER TABLE dealer_optins ADD CONSTRAINT dealer_optins_confirmation_check
  CHECK ((confirmation IS NULL
      OR confirmation IN ('pending', 'held', 'sending', 'sent', 'failed', 'unknown'))
    AND (confirm_token_hash IS NULL OR confirm_token_hash ~ '^[0-9a-f]{64}$')
    AND (confirm_token_hash IS NULL) = (confirm_expires_at IS NULL)
    AND (confirmation IS DISTINCT FROM 'sent' OR confirmation_sent_at IS NOT NULL)
    AND (confirmation_provider_ref IS NULL OR char_length(confirmation_provider_ref) <= 200));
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
-- A report of a bounce or a complaint, held until it matches, and kept as the processed key until
-- it expires: nobody's, and no run's.
ALTER TABLE dealer_pending_reports ADD CONSTRAINT dealer_pending_reports_check
  CHECK (kind IN ('bounce', 'complaint') AND (kind = 'bounce' OR NOT permanent)
    AND char_length(provider) BETWEEN 1 AND 40 AND char_length(provider_ref) BETWEEN 1 AND 200
    AND jsonb_typeof(recipients) = 'array' AND jsonb_array_length(recipients) <= 10
    AND expires_at > received_at AND tries >= 0);
--> statement-breakpoint
ALTER TABLE dealer_pending_reports ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- What owner-role code recorded of each email it sent to a dealer, which reports are matched
-- against: a thread's email (with its buyer, thread, action and dealer) or a confirmation (with
-- its opt-in and dealer).
ALTER TABLE dealer_send_receipts ADD CONSTRAINT dealer_send_receipts_check
  CHECK (kind IN ('email', 'confirmation')
    AND state IN ('sending', 'sent', 'failed', 'unknown')
    AND (kind = 'email') = (action_id IS NOT NULL AND thread_id IS NOT NULL AND customer_id IS NOT NULL)
    AND (kind = 'confirmation') = (optin_id IS NOT NULL)
    AND (state <> 'sent' OR provider_ref IS NOT NULL)
    AND recipient = lower(recipient) AND char_length(recipient) <= 254
    AND char_length(provider) BETWEEN 1 AND 40
    AND (provider_ref IS NULL OR char_length(provider_ref) <= 200));
--> statement-breakpoint
ALTER TABLE dealer_send_receipts ADD CONSTRAINT dealer_send_receipts_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_send_receipts ADD CONSTRAINT dealer_send_receipts_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_send_receipts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_send_receipts FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON dealer_send_receipts FROM ambaron_app;
--> statement-breakpoint
-- The outgoing email that put the fixed question about future requests, one a thread.
ALTER TABLE dealer_future_questions ADD CONSTRAINT dealer_future_questions_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_future_questions ADD CONSTRAINT dealer_future_questions_email_id_same_customer
  FOREIGN KEY (customer_id, email_id) REFERENCES dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_future_questions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_future_questions FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON dealer_future_questions FROM ambaron_app;
--> statement-breakpoint
-- What a pass found about each dealer with a comparable car. Keyed by the buyer and the pass, or,
-- before the buyer has one, by the buyer and the search. Every link paired with the customer id;
-- a car's row may be swept (docs/listings.md, rule 4), and then only the link to it is cleared.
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
-- of four and only on a closed thread.
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_about_check
  CHECK ((pass_id IS NULL OR (dealer_id IS NOT NULL AND wave IS NOT NULL AND reached_by IS NOT NULL))
    AND (wave IS NULL OR wave IN (1, 2))
    AND (reached_by IS NULL OR reached_by IN ('agreed_address', 'published_sales_address',
      'internet_sales_person'))
    AND (reply IS NULL OR reply IN ('no_reply', 'full_quote', 'partial_price',
      'asked_for_phone_or_call', 'asked_to_text', 'visit_required', 'car_gone', 'wrong_car',
      'opt_out'))
    AND (close_reason IS NULL OR (status = 'closed'
      AND close_reason IN ('opt_out', 'complaint', 'bounce', 'stop_unverified'))));
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_pass_id_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_listing_id_same_customer
  FOREIGN KEY (customer_id, listing_id) REFERENCES listings (customer_id, id)
  ON DELETE SET NULL (listing_id);
--> statement-breakpoint
-- A thread exists only by the validated path: openDealerThread opens it as the owner role after
-- its checks (a live pass of that buyer, a car of that buyer at that dealer in Florida, the
-- address reachOf gave, the caps). So a run may no longer insert one at all.
REVOKE INSERT ON dealer_threads FROM ambaron_app;
--> statement-breakpoint
-- Who the dealership is, in the database (docs/dealers.md, rule 23): the same rule as
-- isDealershipSender in src/dealers/sender.ts. The sender is the thread's dealer address, or
-- another on exactly its domain unless that domain is a free mail service's, where anyone can have
-- an address and only the dealer's exact one counts; and the provider authenticated the email:
-- DMARC passed, or, where DMARC was not reported, SPF or DKIM passed. The list of free mail
-- domains is src/dealers/free-mail.ts's, word for word and in its order: test/dealers-sender.test.ts
-- reads it out of this function and compares, so the two are changed together. Executable only by
-- its owner, who alone writes a quote.
CREATE OR REPLACE FUNCTION dealer_sender_is_dealership(from_address text, their_address text, verdicts jsonb)
  RETURNS boolean
  LANGUAGE plpgsql
  IMMUTABLE
  AS $$
DECLARE
  free_mail text[] := ARRAY['gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'comcast.net', 'att.net', 'proton.me', 'protonmail.com'];
  sender text := lower(btrim(coalesce(from_address, '')));
  theirs text := lower(btrim(coalesce(their_address, '')));
  domain text := coalesce(substring(theirs from '@([^@]*)$'), '');
BEGIN
  IF verdicts IS NULL OR domain = '' THEN
    RETURN false;
  END IF;
  IF sender <> theirs AND (coalesce(substring(sender from '@([^@]*)$'), '') <> domain
      OR domain = ANY (free_mail)) THEN
    RETURN false;
  END IF;
  RETURN verdicts ->> 'dmarc' = 'pass'
    OR (verdicts ->> 'dmarc' = 'unknown'
      AND (verdicts ->> 'spf' = 'pass' OR verdicts ->> 'dkim' = 'pass'));
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dealer_sender_is_dealership(text, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
-- The written quotes' check of a quote's source, replaced so that its sender test is the one rule
-- above (the written quotes' rights migration had the domain test without the free mail case).
-- Everything else in it is as that migration wrote it.
CREATE OR REPLACE FUNCTION dealer_quotes_rest_on_email() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
       SELECT FROM dealer_emails e JOIN dealer_threads t
           ON t.id = e.thread_id AND t.customer_id = e.customer_id
        WHERE e.id = NEW.email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in'
          AND (NEW.attachment_ref IS NULL
            OR EXISTS (SELECT FROM jsonb_array_elements(e.attachments) a
                        WHERE a ->> 'ref' = NEW.attachment_ref))) THEN
    RAISE EXCEPTION 'a quote rests on an inbound email of its thread, and on one of its attachments';
  END IF;
  IF NOT EXISTS (
       SELECT FROM dealer_emails e JOIN dealer_threads t
           ON t.id = e.thread_id AND t.customer_id = e.customer_id
        WHERE e.id = NEW.email_id
          AND dealer_sender_is_dealership(e.from_address, t.their_address, e.verdicts)) THEN
    RAISE EXCEPTION 'a quote is taken only from the dealership''s own authenticated email';
  END IF;
  IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM dealer_quotes q
        WHERE q.id = NEW.supersedes_id AND q.customer_id = NEW.customer_id
          AND q.email_id = NEW.email_id AND q.supersedes_id IS NULL
          AND q.attachment_ref IS NOT DISTINCT FROM NEW.attachment_ref) THEN
    RAISE EXCEPTION 'a reading replaces only the first reading of its own source';
  END IF;
  RETURN NEW;
END
$$;
