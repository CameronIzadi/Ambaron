-- Reaching a dealer or a shop by phone, and the Desk link (restructure step 3; docs/reaching.md,
-- docs/voice.md and docs/dealers.md, "The Desk link"): the values, links, rights and rules of what
-- 0076_reaching_by_phone.sql adds. Hand-written, as 0001_row_security.sql is: drizzle-kit does not
-- manage these.
--
-- Who may touch what:
-- - dealer_phones, phone_lines, phone_suppressions and text_numbers are shared and belong to no
--   customer: row security on, no policy, no grant. Only owner-role code reaches them
--   (src/reaching/ and src/voice/).
-- - dealer_text_lines, dealer_texts, reach_asks and voice_calls are a customer's: the customer
--   policy every table with a customer id has, every link paired with the customer id, and a
--   grant to read. Every write is owner-role code, but one: a run stores the text to a dealer it
--   has just recorded as sent (dealer_texts_run_stores_sent).
-- - dealer_emails gains "via": a row typed on the Desk page is written by the owner alone.

-- A United States number as code writes one: "+1", then ten digits whose area code and exchange
-- do not start with 0 or 1 (the North American Numbering Plan).
CREATE FUNCTION is_us_phone(phone text) RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  AS $$ SELECT phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$' $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION is_us_phone(text) TO ambaron_app;
--> statement-breakpoint
-- The shared tables.
ALTER TABLE dealer_phones ADD CONSTRAINT dealer_phones_values_check
  CHECK (
    is_us_phone(phone)
    AND purpose IN ('sales', 'main')
    AND source IN ('site', 'dealer', 'owner')
    AND (source_url IS NULL OR (source_url ~ '^https://' AND char_length(source_url) <= 500))
    AND (source = 'dealer' OR source_url IS NOT NULL)
  );
--> statement-breakpoint
ALTER TABLE dealer_phones ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON dealer_phones FROM ambaron_app;
--> statement-breakpoint
ALTER TABLE phone_lines ADD CONSTRAINT phone_lines_values_check
  CHECK (
    is_us_phone(phone)
    AND line_type IN ('landline', 'mobile', 'voip', 'toll_free', 'unknown')
    AND char_length(provider) BETWEEN 1 AND 40
  );
--> statement-breakpoint
ALTER TABLE phone_lines ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON phone_lines FROM ambaron_app;
--> statement-breakpoint
-- A no holds one number or one party, for one channel, and names nothing else.
ALTER TABLE phone_suppressions ADD CONSTRAINT phone_suppressions_values_check
  CHECK (
    channel IN ('text', 'call')
    AND reason IN ('stop', 'asked_not_to_call', 'complaint', 'wrong_number', 'manual')
    AND (source_ref IS NULL OR char_length(source_ref) BETWEEN 1 AND 200)
    AND (
      (scope = 'phone' AND phone IS NOT NULL AND is_us_phone(phone)
        AND party_kind IS NULL AND party_ref IS NULL)
      OR (scope = 'party' AND phone IS NULL AND party_kind IN ('dealer', 'shop')
        AND char_length(party_ref) BETWEEN 1 AND 100)
    )
  );
--> statement-breakpoint
ALTER TABLE phone_suppressions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON phone_suppressions FROM ambaron_app;
--> statement-breakpoint
-- A no is never taken back by code: no role but the database's owner may delete or change one.
CREATE FUNCTION phone_suppressions_kept() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'a do-not-text or do-not-call row is never changed or deleted';
END
$$;
--> statement-breakpoint
CREATE TRIGGER phone_suppressions_kept BEFORE UPDATE OR DELETE ON phone_suppressions
  FOR EACH ROW EXECUTE FUNCTION phone_suppressions_kept();
--> statement-breakpoint
ALTER TABLE text_numbers ADD CONSTRAINT text_numbers_values_check
  CHECK (
    is_us_phone(phone)
    AND status IN ('active', 'retired')
    AND ((status = 'retired') = (retired_at IS NOT NULL))
  );
--> statement-breakpoint
ALTER TABLE text_numbers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON text_numbers FROM ambaron_app;
--> statement-breakpoint
-- A line: one of our numbers lent to one buyer's thread with one dealer.
CREATE UNIQUE INDEX dealer_text_lines_customer_and_id ON dealer_text_lines (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_text_lines ADD CONSTRAINT dealer_text_lines_values_check
  CHECK (
    is_us_phone(our_phone) AND is_us_phone(their_phone)
    AND ((released_at IS NULL) = (release_reason IS NULL))
    AND (release_reason IS NULL
      OR release_reason IN ('thread_closed', 'pass_ended', 'stopped', 'number_retired'))
  );
--> statement-breakpoint
ALTER TABLE dealer_text_lines ADD CONSTRAINT dealer_text_lines_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
-- A line pairs the thread's own dealer with the number's own phone, and is released once, for good.
CREATE FUNCTION dealer_text_lines_hold_together() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.released_at IS NOT NULL
      OR NEW.customer_id <> OLD.customer_id OR NEW.thread_id <> OLD.thread_id
      OR NEW.dealer_id <> OLD.dealer_id OR NEW.number_id <> OLD.number_id
      OR NEW.our_phone <> OLD.our_phone OR NEW.their_phone <> OLD.their_phone
      OR NEW.opened_at <> OLD.opened_at) THEN
    RAISE EXCEPTION 'a line changes only by its release, once';
  END IF;
  IF TG_OP = 'INSERT' AND NOT EXISTS (
       SELECT FROM dealer_threads t
        WHERE t.id = NEW.thread_id AND t.customer_id = NEW.customer_id
          AND t.dealer_id = NEW.dealer_id AND t.status = 'open') THEN
    RAISE EXCEPTION 'a line is lent to an open thread with its own dealer';
  END IF;
  IF TG_OP = 'INSERT' AND NOT EXISTS (
       SELECT FROM text_numbers n
        WHERE n.id = NEW.number_id AND n.phone = NEW.our_phone AND n.status = 'active') THEN
    RAISE EXCEPTION 'a line is on one of our active numbers, by its own phone';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_text_lines_hold_together BEFORE INSERT OR UPDATE ON dealer_text_lines
  FOR EACH ROW EXECUTE FUNCTION dealer_text_lines_hold_together();
--> statement-breakpoint
GRANT SELECT ON dealer_text_lines TO ambaron_app;
--> statement-breakpoint
ALTER TABLE dealer_text_lines ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_text_lines FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A text is in or out, and carries only what its direction has, as an email does.
ALTER TABLE dealer_texts ADD CONSTRAINT dealer_texts_values_check
  CHECK (
    is_us_phone(from_phone) AND is_us_phone(to_phone)
    AND char_length(body) BETWEEN 1 AND 2000
    AND (provider_ref IS NULL OR char_length(provider_ref) BETWEEN 1 AND 200)
    AND (delivery IS NULL OR delivery IN ('delivered', 'failed'))
    AND (
      (direction = 'out' AND action_id IS NOT NULL AND event_id IS NULL AND after_release IS NULL)
      OR (direction = 'in' AND event_id IS NOT NULL AND action_id IS NULL AND delivery IS NULL
        AND after_release IS NOT NULL)
    )
  );
--> statement-breakpoint
ALTER TABLE dealer_texts ADD CONSTRAINT dealer_texts_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_texts ADD CONSTRAINT dealer_texts_line_id_same_customer
  FOREIGN KEY (customer_id, line_id) REFERENCES dealer_text_lines (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_texts ADD CONSTRAINT dealer_texts_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_texts ADD CONSTRAINT dealer_texts_event_id_same_customer
  FOREIGN KEY (customer_id, event_id) REFERENCES events (customer_id, id);
--> statement-breakpoint
-- A text is kept as stored: only the owner records a delivery report on an outgoing one, and
-- nothing else of a stored text ever changes.
CREATE FUNCTION dealer_texts_kept() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.id <> OLD.id OR NEW.customer_id <> OLD.customer_id OR NEW.thread_id <> OLD.thread_id
      OR NEW.line_id <> OLD.line_id OR NEW.direction <> OLD.direction
      OR NEW.from_phone <> OLD.from_phone OR NEW.to_phone <> OLD.to_phone
      OR NEW.body <> OLD.body OR NEW.provider_ref IS DISTINCT FROM OLD.provider_ref
      OR NEW.action_id IS DISTINCT FROM OLD.action_id OR NEW.event_id IS DISTINCT FROM OLD.event_id
      OR NEW.after_release IS DISTINCT FROM OLD.after_release
      OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'a stored text is kept as stored';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_texts_kept BEFORE UPDATE ON dealer_texts
  FOR EACH ROW EXECUTE FUNCTION dealer_texts_kept();
--> statement-breakpoint
-- A run stores the outgoing text in the step that records its action as sent (the outbox's
-- finalize, docs/reaching.md), as an email to a dealer is stored: only that, of its own action
-- of kind dealer_text.send just marked sent, into the thread and on the line the action names,
-- from our number to theirs. An incoming text is the owner's.
CREATE FUNCTION dealer_texts_run_stores_sent() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND NOT (
       NEW.direction = 'out'
       AND EXISTS (
         SELECT FROM actions a
          WHERE a.id = NEW.action_id AND a.customer_id = NEW.customer_id
            AND a.kind = 'dealer_text.send' AND a.status = 'sent'
            AND a.payload ->> 'threadId' = NEW.thread_id::text)
       AND EXISTS (
         SELECT FROM dealer_text_lines l
          WHERE l.id = NEW.line_id AND l.customer_id = NEW.customer_id
            AND l.thread_id = NEW.thread_id
            AND l.our_phone = NEW.from_phone AND l.their_phone = NEW.to_phone)) THEN
    RAISE EXCEPTION 'a run stores only the text it has just sent, on its own line';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_texts_run_stores_sent BEFORE INSERT ON dealer_texts
  FOR EACH ROW EXECUTE FUNCTION dealer_texts_run_stores_sent();
--> statement-breakpoint
GRANT SELECT, INSERT ON dealer_texts TO ambaron_app;
--> statement-breakpoint
ALTER TABLE dealer_texts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_texts FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A text to a dealer, recorded before it is sent and sent once (AGENTS.md, rule 3;
-- docs/reaching.md). ActionKind in src/db/schema.ts names the same nine.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'payment.make', 'signin.link', 'contact.share', 'email.send',
    'refund.make', 'outreach.start', 'mail.send', 'dealer_text.send'));
--> statement-breakpoint
-- Only the owner records a text to a dealer, or approves one: a run never inserts one, never
-- changes its kind or its words, and moves it only forward through the outbox's own steps (the
-- claim, the mark, a hold, a stale approval), as actions_dealer_email_forward holds an email.
CREATE FUNCTION actions_dealer_text_owner_records() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app'
      AND (NEW.kind = 'dealer_text.send' OR (TG_OP = 'UPDATE' AND OLD.kind = 'dealer_text.send')) THEN
    IF TG_OP = 'INSERT' OR OLD.kind IS DISTINCT FROM NEW.kind
        OR OLD.payload IS DISTINCT FROM NEW.payload
        OR NOT (OLD.status = NEW.status
          OR (OLD.status = 'approved' AND NEW.status IN ('sending', 'failed'))
          OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'unknown'))) THEN
      RAISE EXCEPTION 'a text to a dealer is recorded and moved by the owner alone';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_dealer_text_owner_records BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION actions_dealer_text_owner_records();
--> statement-breakpoint
-- The voice engine's calls.
CREATE UNIQUE INDEX voice_calls_customer_and_id ON voice_calls (customer_id, id);
--> statement-breakpoint
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_values_check
  CHECK (
    char_length(call_key) BETWEEN 1 AND 200
    AND purpose IN ('quote', 'book', 'confirm_open', 'dealer_car_and_quote')
    AND party_kind IN ('shop', 'dealer')
    AND char_length(party_ref) BETWEEN 1 AND 100
    AND ((party_kind = 'dealer') = (purpose = 'dealer_car_and_quote'))
    AND ((party_kind = 'dealer') = (thread_id IS NOT NULL))
    AND is_us_phone(phone)
    AND status IN ('awaiting_approval', 'approved', 'placing', 'placed', 'ended', 'refused',
      'failed', 'unknown')
    AND ((status = 'refused') = (refusal IS NOT NULL))
    AND (refusal IS NULL OR refusal IN ('do_not_call', 'mobile_number', 'outside_window',
      'cap_reached', 'not_configured'))
    AND not_before < not_after
    AND (provider_call_id IS NULL OR (provider IS NOT NULL
      AND char_length(provider_call_id) BETWEEN 1 AND 200))
    AND ((outcome_kind IS NULL) = (outcome IS NULL))
    AND (outcome_kind IS NULL OR outcome_kind IN ('quoted', 'booked', 'confirmed', 'no_answer',
      'voicemail', 'busy', 'wrong_number', 'closed', 'refused_ai', 'asked_not_to_call', 'failed'))
    AND (status <> 'ended' OR outcome_kind IS NOT NULL)
    AND (duration_seconds IS NULL OR duration_seconds >= 0)
    AND (cost_cents IS NULL OR cost_cents >= 0)
    AND (error IS NULL OR char_length(error) <= 500)
  );
--> statement-breakpoint
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
-- A call is placed once: once it has left approved it never goes back to approved or
-- awaiting_approval, and what it was asked to say and to whom never changes.
CREATE FUNCTION voice_calls_forward() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.customer_id <> OLD.customer_id OR NEW.call_key <> OLD.call_key
      OR NEW.purpose <> OLD.purpose OR NEW.party_kind <> OLD.party_kind
      OR NEW.party_ref <> OLD.party_ref OR NEW.thread_id IS DISTINCT FROM OLD.thread_id
      OR NEW.phone <> OLD.phone OR NEW.brief <> OLD.brief THEN
    RAISE EXCEPTION 'what a call says and to whom never changes';
  END IF;
  IF OLD.status NOT IN ('awaiting_approval', 'approved')
      AND NEW.status IN ('awaiting_approval', 'approved') THEN
    RAISE EXCEPTION 'a call that left approved is never approved again';
  END IF;
  IF OLD.status = 'approved' AND NEW.status = 'awaiting_approval' THEN
    RAISE EXCEPTION 'an approved call does not wait for approval again';
  END IF;
  IF OLD.status IN ('ended', 'refused', 'failed') AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'a call that ended, was refused or failed stays so';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER voice_calls_forward BEFORE UPDATE ON voice_calls
  FOR EACH ROW EXECUTE FUNCTION voice_calls_forward();
--> statement-breakpoint
GRANT SELECT ON voice_calls TO ambaron_app;
--> statement-breakpoint
ALTER TABLE voice_calls ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON voice_calls FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- The buyer's YES that a first text or a call waits for.
ALTER TABLE reach_asks ADD CONSTRAINT reach_asks_values_check
  CHECK (
    kind IN ('text', 'call')
    AND state IN ('waiting', 'yes', 'no', 'void', 'expired')
    AND ((settled_at IS NULL) = (state = 'waiting'))
    AND ((kind = 'text') = (action_id IS NOT NULL))
    AND ((kind = 'call') = (call_id IS NOT NULL))
    AND (kind <> 'text' OR (thread_id IS NOT NULL AND pass_id IS NOT NULL))
    AND (state <> 'yes' OR (question_action_id IS NOT NULL AND yes_event_id IS NOT NULL))
  );
--> statement-breakpoint
ALTER TABLE reach_asks ADD CONSTRAINT reach_asks_pass_id_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE reach_asks ADD CONSTRAINT reach_asks_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE reach_asks ADD CONSTRAINT reach_asks_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE reach_asks ADD CONSTRAINT reach_asks_question_action_id_same_customer
  FOREIGN KEY (customer_id, question_action_id) REFERENCES actions (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE reach_asks ADD CONSTRAINT reach_asks_call_id_same_customer
  FOREIGN KEY (customer_id, call_id) REFERENCES voice_calls (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
-- An ask is about a text to a dealer in its own thread, its question is a text to the buyer, and
-- it moves out of waiting once, never back.
CREATE FUNCTION reach_asks_hold_together() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.kind = 'text' AND NOT EXISTS (
       SELECT FROM actions a
        WHERE a.id = NEW.action_id AND a.customer_id = NEW.customer_id
          AND a.kind = 'dealer_text.send'
          AND a.payload ->> 'threadId' = NEW.thread_id::text) THEN
    RAISE EXCEPTION 'a text ask is about a text to a dealer in its own thread';
  END IF;
  IF NEW.question_action_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM actions q
        WHERE q.id = NEW.question_action_id AND q.customer_id = NEW.customer_id
          AND q.kind = 'message.send') THEN
    RAISE EXCEPTION 'an ask''s question is a text to the buyer';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state <> 'waiting' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'an ask moves out of waiting once';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER reach_asks_hold_together BEFORE INSERT OR UPDATE ON reach_asks
  FOR EACH ROW EXECUTE FUNCTION reach_asks_hold_together();
--> statement-breakpoint
GRANT SELECT ON reach_asks TO ambaron_app;
--> statement-breakpoint
ALTER TABLE reach_asks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON reach_asks FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- The Desk link (docs/dealers.md, "The Desk link"): a row of dealer_emails typed on the thread's
-- Desk page is an inbound row with no event, verdicts, attachments or delivery, whose sender is
-- the thread's dealer and which came while the thread was open. The direction check is replaced
-- with one that keeps both branches of an email as they were and adds the Desk's. The server of
-- the version before this one writes only emails, whose "via" is the column's default.
ALTER TABLE dealer_emails DROP CONSTRAINT dealer_emails_direction_check;
--> statement-breakpoint
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_direction_check
  CHECK (
    (via = 'email' AND direction = 'out' AND action_id IS NOT NULL AND event_id IS NULL
      AND verdicts IS NULL AND sender_matches IS NULL AND after_close IS NULL)
    OR (via = 'email' AND direction = 'in' AND event_id IS NOT NULL AND action_id IS NULL
      AND delivery IS NULL AND sender_matches IS NOT NULL AND after_close IS NOT NULL)
    OR (via = 'desk' AND direction = 'in' AND event_id IS NULL AND action_id IS NULL
      AND delivery IS NULL AND verdicts IS NULL AND sender_matches = true AND after_close = false
      AND attachments = '[]'::jsonb AND envelope_domain IS NULL
      AND cardinality(dkim_domains) = 0)
  );
--> statement-breakpoint
-- A run stores emails only: a Desk row is the owner's.
CREATE FUNCTION dealer_emails_run_stores_email() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND NEW.via IS DISTINCT FROM 'email' THEN
    RAISE EXCEPTION 'a run stores an email, never a row typed on the Desk page';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_emails_run_stores_email BEFORE INSERT ON dealer_emails
  FOR EACH ROW EXECUTE FUNCTION dealer_emails_run_stores_email();
--> statement-breakpoint
-- The written quotes' check of a quote's source, replaced so that a quote may rest on a Desk row
-- of its thread as well: such a row is the dealership's by the Desk link's token, which code
-- checked before it wrote the row, and never has an attachment. Everything else is as the dealer
-- email fixes' rights migration (0050) wrote it.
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
          AND (e.via = 'desk'
            OR dealer_sender_is_dealership(e.from_address, t.their_address, e.verdicts,
              e.envelope_domain, e.dkim_domains))) THEN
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
