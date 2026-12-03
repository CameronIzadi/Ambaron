-- Asking dealers (docs/pass.md, "Asking dealers"; docs/dealers.md): the values, links, rules and
-- rights of what the generated migration pass_outreach adds: a listing's stock number, the plan of
-- first emails the buyer approves by one tap and its dealers, the new kind of action that releases
-- a plan, a dealer's new class, and the second wave's news. Hand-written, as 0001_row_security.sql
-- is: drizzle-kit does not manage these. Everything hand-written for asking dealers is in this one
-- file, so the generated one can be made again.
--
-- A stock number is kept only in the form the desk takes (src/listings/desk.ts): 1 to 40 letters,
-- digits and dashes. It goes into the first email to a dealer, so the database holds every writer
-- to the same form. The run role may insert it with a car, as it may any fact of a car it stores,
-- and gets no UPDATE on it: like the other facts, only the check, as the owner, refreshes it.
ALTER TABLE listings ADD CONSTRAINT listings_stock_number_check
  CHECK (stock_number IS NULL OR stock_number ~ '^[A-Za-z0-9-]{1,40}$');
--> statement-breakpoint
-- A plan of first emails is an action of its own kind: the tap releases one outreach.start, and
-- sending it sends nothing but releases the plan (src/actions/outbox.ts). ActionKind in
-- src/db/schema.ts names the same seven.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'payment.make', 'signin.link', 'contact.share', 'email.send',
    'refund.make', 'outreach.start'));
--> statement-breakpoint
-- Only the owner, the user that migrated and owns the table, records a plan's action (the plan's
-- code, src/billing/pass-plan.ts). Every other role may move one forward and no other way, as the
-- approval's tap and the outbox do: waiting for the tap to approved, cancelled or failed; approved
-- to sending, failed or cancelled; sending to sent, failed or unknown; out of a finished status
-- never. Its kind, key and payload never change, so the plan a link releases is the plan the buyer
-- was shown. It moves to approved only once a link of it has been used: the tap marks its link used
-- and then moves the action, in one transaction (src/approvals/service.ts), so no other role can
-- approve a plan the buyer did not tap. The owner is read from the table itself, as for a refund.
CREATE FUNCTION actions_outreach_owner_records() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                     WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'outreach.start' THEN
      RAISE EXCEPTION 'only the owner records a plan of first emails';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.kind <> 'outreach.start' AND NEW.kind <> 'outreach.start' THEN
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
    RAISE EXCEPTION 'a plan of first emails keeps its kind, key and payload';
  END IF;
  IF OLD.status IN ('sent', 'failed', 'unknown', 'cancelled') THEN
    RAISE EXCEPTION 'a finished plan of first emails is not changed';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'awaiting_approval' AND NEW.status IN ('approved', 'cancelled', 'failed'))
    OR (OLD.status = 'approved' AND NEW.status IN ('sending', 'failed', 'cancelled'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'unknown'))
  ) THEN
    RAISE EXCEPTION 'a plan of first emails moves only forward';
  END IF;
  IF OLD.status = 'awaiting_approval' AND NEW.status = 'approved' AND NOT EXISTS (
       SELECT FROM approvals ap
        WHERE ap.action_id = NEW.id AND ap.customer_id = NEW.customer_id
          AND ap.used_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a plan of first emails is approved only by a used link of its own';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_outreach_owner_records BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION actions_outreach_owner_records();
--> statement-breakpoint
-- Code's own emails to a dealer (the first email, the follow-up and the closing note, marked by the
-- payload's codeKind) are recorded by the owner alone, the user that migrated and owns the table:
-- housekeeping's sending step and the recorder of a pass's end (src/billing/pass-send.ts,
-- src/dealers/outgoing.ts). Every other role may record an email to a dealer only without one, and
-- may never give one to an email, or change it, after it is stored: the claim lets a closing note
-- into a closed thread, so a closing note a run wrote would get past what holds every other email.
CREATE FUNCTION actions_code_email_owner_records() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                     WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'email.send' AND (NEW.payload -> 'codeKind') IS NOT NULL THEN
      RAISE EXCEPTION 'only the owner records code''s own email to a dealer';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.kind = 'email.send' OR OLD.kind = 'email.send')
     AND (NEW.payload -> 'codeKind') IS DISTINCT FROM (OLD.payload -> 'codeKind') THEN
    RAISE EXCEPTION 'only the owner records code''s own email to a dealer';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_code_email_owner_records BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION actions_code_email_owner_records();
--> statement-breakpoint
-- A thread's reply and an inbound email's class gain the dealer who asks who or what Ambaron is
-- (asked_about_ambaron). Everything else is as the dealer run's rights migration wrote it.
ALTER TABLE dealer_threads DROP CONSTRAINT dealer_threads_about_check;
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_about_check
  CHECK ((pass_id IS NULL OR (dealer_id IS NOT NULL AND wave IS NOT NULL AND reached_by IS NOT NULL))
    AND (wave IS NULL OR wave IN (1, 2))
    AND (reached_by IS NULL OR reached_by IN ('agreed_address', 'published_sales_address',
      'internet_sales_person'))
    AND (reply IS NULL OR reply IN ('no_reply', 'full_quote', 'partial_price',
      'asked_for_phone_or_call', 'asked_to_text', 'visit_required', 'car_gone', 'wrong_car',
      'opt_out', 'quote_in_attachment', 'needs_free_text', 'asked_about_ambaron'))
    AND (close_reason IS NULL OR (status = 'closed'
      AND close_reason IN ('opt_out', 'complaint', 'bounce', 'stop_unverified'))));
--> statement-breakpoint
ALTER TABLE dealer_emails DROP CONSTRAINT dealer_emails_reply_class_check;
--> statement-breakpoint
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_reply_class_check
  CHECK (
    (reply_class IS NULL OR (direction = 'in'
      AND reply_class IN ('full_quote', 'partial_price', 'asked_for_phone_or_call', 'asked_to_text',
        'visit_required', 'car_gone', 'wrong_car', 'opt_out', 'quote_in_attachment',
        'needs_free_text', 'asked_about_ambaron', 'other')))
    AND (no_run_reason IS NULL OR (direction = 'in' AND char_length(no_run_reason) <= 200))
    AND (run_at IS NULL OR direction = 'in')
  );
--> statement-breakpoint
-- News gains the second wave's, which is code's alone and about no email: it is recorded with the
-- pass's first thread of the second wave, once for that thread (the generated unique index), and
-- code records it once for the pass. Every other kind is about an inbound email, as before.
ALTER TABLE dealer_news DROP CONSTRAINT dealer_news_values_check;
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_values_check
  CHECK (
    kind IN ('asked_to_talk', 'car_gone', 'wrong_car', 'visit_required', 'quote_arrived',
      'quote_in_attachment', 'needs_buyer', 'second_wave')
    AND ((email_id IS NULL) = (kind = 'second_wave'))
    AND ((topic IS NOT NULL) = (kind = 'needs_buyer'))
    AND (topic IS NULL OR topic IN ('payment', 'trade_in', 'contact', 'visit', 'deposit',
      'car_choice', 'other'))
    AND ((quote_id IS NOT NULL) = (kind = 'quote_arrived'))
    AND state IN ('waiting', 'queued', 'sent', 'unknown')
    AND ((action_id IS NULL) = (state = 'waiting'))
    AND tries >= 0 AND (state = 'waiting' OR tries >= 1)
  );
--> statement-breakpoint
-- News is about an inbound email of its own thread, and a quote's news about a quote of that
-- email, as before; the second wave's is about a thread of the second wave of a pass, and no email.
-- CREATE OR REPLACE keeps the trigger that calls it.
CREATE OR REPLACE FUNCTION dealer_news_about_its_thread() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.kind = 'second_wave' THEN
    IF NOT EXISTS (
         SELECT FROM dealer_threads t
          WHERE t.id = NEW.thread_id AND t.customer_id = NEW.customer_id
            AND t.pass_id IS NOT NULL AND t.wave = 2) THEN
      RAISE EXCEPTION 'the second wave''s news is about a thread of the second wave';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
       SELECT FROM dealer_emails e
        WHERE e.id = NEW.email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in') THEN
    RAISE EXCEPTION 'news is about an inbound email of its own thread';
  END IF;
  IF NEW.quote_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM dealer_quotes q
        WHERE q.id = NEW.quote_id AND q.customer_id = NEW.customer_id
          AND q.email_id = NEW.email_id) THEN
    RAISE EXCEPTION 'a quote''s news is about a quote of its own email';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- The plan. Every link is paired with the customer id, as in 0001_row_security.sql: a plain foreign
-- key would take another customer's pass, action, search, plan, car, thread or email, since its
-- check does not go through row security. The pass and the plan go with their pass; the action is
-- the plan's own and the plan goes with it; a search's or a car's removal clears only its link.
CREATE UNIQUE INDEX pass_plans_customer_and_id ON pass_plans (customer_id, id);
--> statement-breakpoint
-- What a plan's dealers point at: the plan and its pass together, so a row's pass is its plan's.
CREATE UNIQUE INDEX pass_plans_customer_pass_and_id ON pass_plans (customer_id, pass_id, id);
--> statement-breakpoint
ALTER TABLE pass_plans ADD CONSTRAINT pass_plans_pass_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE pass_plans ADD CONSTRAINT pass_plans_action_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE pass_plans ADD CONSTRAINT pass_plans_search_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES searches (customer_id, id)
  ON DELETE SET NULL (search_id);
--> statement-breakpoint
-- A plan's state is one of its four words with the times that go with it: a waiting plan has
-- neither a release nor an end; a released one its release and no end; a replaced one an end and
-- no release (only a waiting plan is replaced); a void one an end, and its release if it had one.
ALTER TABLE pass_plans ADD CONSTRAINT pass_plans_check
  CHECK (state IN ('waiting', 'released', 'replaced', 'void')
    AND (state <> 'waiting' OR (released_at IS NULL AND ended_at IS NULL))
    AND (state <> 'released' OR (released_at IS NOT NULL AND ended_at IS NULL))
    AND (state <> 'replaced' OR (released_at IS NULL AND ended_at IS NOT NULL))
    AND (state <> 'void' OR ended_at IS NOT NULL));
--> statement-breakpoint
-- A plan moves only forward, for every role, the owner too: waiting to released, replaced or void;
-- released to void; replaced and void are final. It is made waiting, about its own outreach.start
-- action, which names it and its pass. What it is about never changes: its buyer, pass, action and
-- when it was made; its search only to nothing, when the search's row goes.
CREATE FUNCTION pass_plans_moves() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'waiting' THEN
      RAISE EXCEPTION 'a plan is made waiting for the buyer''s approval';
    END IF;
    IF NOT EXISTS (
         SELECT FROM actions a
          WHERE a.id = NEW.action_id AND a.customer_id = NEW.customer_id
            AND a.kind = 'outreach.start'
            AND a.payload ->> 'planId' = NEW.id::text
            AND a.payload ->> 'passId' = NEW.pass_id::text) THEN
      RAISE EXCEPTION 'a plan is released by its own outreach.start action';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.pass_id IS DISTINCT FROM OLD.pass_id
     OR NEW.action_id IS DISTINCT FROM OLD.action_id OR NEW.made_at IS DISTINCT FROM OLD.made_at
     OR (NEW.search_id IS DISTINCT FROM OLD.search_id AND NEW.search_id IS NOT NULL) THEN
    RAISE EXCEPTION 'a plan keeps what it is about';
  END IF;
  IF NEW.state IS NOT DISTINCT FROM OLD.state THEN
    IF NEW.released_at IS DISTINCT FROM OLD.released_at
       OR NEW.ended_at IS DISTINCT FROM OLD.ended_at THEN
      RAISE EXCEPTION 'a plan''s times change only with its state';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT (
       (OLD.state = 'waiting' AND NEW.state IN ('released', 'replaced', 'void'))
    OR (OLD.state = 'released' AND NEW.state = 'void')
  ) THEN
    RAISE EXCEPTION 'a plan moves only forward';
  END IF;
  IF OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at THEN
    RAISE EXCEPTION 'a plan''s release is not changed';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pass_plans_moves BEFORE INSERT OR UPDATE ON pass_plans
  FOR EACH ROW EXECUTE FUNCTION pass_plans_moves();
--> statement-breakpoint
ALTER TABLE pass_plan_dealers ADD CONSTRAINT pass_plan_dealers_plan_same_customer
  FOREIGN KEY (customer_id, pass_id, plan_id) REFERENCES pass_plans (customer_id, pass_id, id)
  ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE pass_plan_dealers ADD CONSTRAINT pass_plan_dealers_listing_same_customer
  FOREIGN KEY (customer_id, listing_id) REFERENCES listings (customer_id, id)
  ON DELETE SET NULL (listing_id);
--> statement-breakpoint
ALTER TABLE pass_plan_dealers ADD CONSTRAINT pass_plan_dealers_thread_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE pass_plan_dealers ADD CONSTRAINT pass_plan_dealers_first_email_same_customer
  FOREIGN KEY (customer_id, first_email_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
-- A dealer of a plan: wave 1 or 2, a position from 1, and where it stands with what goes with it.
-- Planned: nothing decided. Asked: its thread and its first email, and no reason. Not asked: one of
-- the fixed reasons (PASS_PLAN_REASONS in src/db/schema/pass.ts) and no first email; a thread may
-- have been opened before the email could be recorded. Asked or not, when it was decided.
ALTER TABLE pass_plan_dealers ADD CONSTRAINT pass_plan_dealers_check
  CHECK (wave IN (1, 2) AND position >= 1
    AND state IN ('planned', 'asked', 'not_asked')
    AND (reason IS NULL OR reason IN ('no_pass', 'not_buyers_car', 'dealer_not_in_florida',
      'buyer_not_in_florida', 'not_on_list', 'suppressed', 'not_reachable', 'dealers_max',
      'wave_full', 'car_gone', 'car_not_stored', 'pass_ended', 'plan_replaced'))
    AND ((state = 'planned') = (decided_at IS NULL))
    AND (state <> 'planned' OR (reason IS NULL AND thread_id IS NULL
      AND first_email_action_id IS NULL))
    AND (state <> 'asked' OR (reason IS NULL AND thread_id IS NOT NULL
      AND first_email_action_id IS NOT NULL))
    AND (state <> 'not_asked' OR (reason IS NOT NULL AND first_email_action_id IS NULL)));
--> statement-breakpoint
-- A dealer of a plan moves only forward, for every role, the owner too: planned to asked or not
-- asked, and both final. It is added planned, to a plan still waiting for the tap. It is asked only
-- while its plan is released, in a thread of its own pass and dealer, with a first email of code's
-- recorded for that thread and that row. What it is about never changes: its buyer, plan, pass,
-- dealer, wave and place; its car only to nothing, when the car's row goes.
CREATE FUNCTION pass_plan_dealers_moves() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'planned' THEN
      RAISE EXCEPTION 'a dealer of a plan is added planned';
    END IF;
    IF NOT EXISTS (
         SELECT FROM pass_plans p
          WHERE p.id = NEW.plan_id AND p.customer_id = NEW.customer_id AND p.state = 'waiting') THEN
      RAISE EXCEPTION 'a dealer is added only to a plan waiting for the buyer''s approval';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.plan_id IS DISTINCT FROM OLD.plan_id
     OR NEW.pass_id IS DISTINCT FROM OLD.pass_id OR NEW.dealer_id IS DISTINCT FROM OLD.dealer_id
     OR NEW.wave IS DISTINCT FROM OLD.wave OR NEW.position IS DISTINCT FROM OLD.position
     OR (NEW.listing_id IS DISTINCT FROM OLD.listing_id AND NEW.listing_id IS NOT NULL) THEN
    RAISE EXCEPTION 'a dealer of a plan keeps what it is about';
  END IF;
  IF OLD.state <> 'planned' THEN
    IF NEW.state IS DISTINCT FROM OLD.state OR NEW.reason IS DISTINCT FROM OLD.reason
       OR NEW.thread_id IS DISTINCT FROM OLD.thread_id
       OR NEW.first_email_action_id IS DISTINCT FROM OLD.first_email_action_id
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
      RAISE EXCEPTION 'a dealer of a plan, once decided, is not changed';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state = 'asked' THEN
    IF NOT EXISTS (
         SELECT FROM pass_plans p
          WHERE p.id = NEW.plan_id AND p.customer_id = NEW.customer_id AND p.state = 'released') THEN
      RAISE EXCEPTION 'a dealer is asked only under a released plan';
    END IF;
    IF NOT EXISTS (
         SELECT FROM dealer_threads t
          WHERE t.id = NEW.thread_id AND t.customer_id = NEW.customer_id
            AND t.pass_id = NEW.pass_id AND t.dealer_id = NEW.dealer_id) THEN
      RAISE EXCEPTION 'a dealer is asked in a thread of its own pass and dealer';
    END IF;
    IF NOT EXISTS (
         SELECT FROM actions a
          WHERE a.id = NEW.first_email_action_id AND a.customer_id = NEW.customer_id
            AND a.kind = 'email.send'
            AND a.payload ->> 'threadId' = NEW.thread_id::text
            AND a.payload ->> 'codeKind' = 'first'
            AND a.payload ->> 'planDealerId' = NEW.id::text) THEN
      RAISE EXCEPTION 'a dealer is asked by code''s first email for its own row and thread';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pass_plan_dealers_moves BEFORE INSERT OR UPDATE ON pass_plan_dealers
  FOR EACH ROW EXECUTE FUNCTION pass_plan_dealers_moves();
--> statement-breakpoint
-- A run may read the buyer's plan and its dealers, for the note of the buyer's own run, and write
-- none: every write is the owner's (src/billing/pass-plan.ts and the pass's housekeeping).
GRANT SELECT ON pass_plans TO ambaron_app;
--> statement-breakpoint
ALTER TABLE pass_plans ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pass_plans FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT ON pass_plan_dealers TO ambaron_app;
--> statement-breakpoint
ALTER TABLE pass_plan_dealers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pass_plan_dealers FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
