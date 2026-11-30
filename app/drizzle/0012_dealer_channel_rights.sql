-- The dealer channel (docs/dealers.md): the values, links, grants, policies and triggers of
-- dealer_threads and dealer_emails, which 0011_dealer_threads.sql makes; the new kind of action,
-- an email to a dealer; and the trust of a run a dealer's email starts. Hand-written, as
-- 0001_row_security.sql is: drizzle-kit does not manage these.
--
-- Every trust there is, on both columns that hold one: 'dealer' is a dealer's email
-- (docs/dealers.md). Trust in src/db/schema.ts names the same five, and test/db-rights.test.ts
-- holds the two to each other. Neither 'alert' nor 'dealer' is a source of a task or an
-- observation, so those two CHECKs are left as they are.
ALTER TABLE events DROP CONSTRAINT events_trust_check;
--> statement-breakpoint
ALTER TABLE events ADD CONSTRAINT events_trust_check
  CHECK (trust IN ('customer', 'third_party', 'system', 'alert', 'dealer'));
--> statement-breakpoint
ALTER TABLE runs ADD CONSTRAINT runs_trust_check
  CHECK (trust IN ('customer', 'third_party', 'system', 'alert', 'dealer'));
--> statement-breakpoint
-- An email to a dealer or a shipper, recorded before it is sent and sent once (AGENTS.md,
-- rule 3; docs/dealers.md). ActionKind in src/db/schema.ts names the same five.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'payment.make', 'signin.link', 'contact.share', 'email.send'));
--> statement-breakpoint
-- A thread is between one buyer and one dealer or shipper, on an address of its own that is
-- lower case and never reused: unique for good, and no role but the owner may delete a row. It
-- is closed or open, and closed exactly when it has a time of closing.
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_counterparty_check
  CHECK (counterparty IN ('dealer', 'shipper'));
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_status_check
  CHECK (status IN ('open', 'closed') AND (status = 'closed') = (closed_at IS NOT NULL));
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_addresses_check
  CHECK (our_address = lower(our_address) AND their_address = lower(their_address)
    AND char_length(our_address) <= 254 AND char_length(their_address) <= 254);
--> statement-breakpoint
CREATE UNIQUE INDEX dealer_threads_customer_and_id ON dealer_threads (customer_id, id);
--> statement-breakpoint
-- An email is in or out. An outgoing one rests on its action and an inbound one on its event,
-- and each carries only what its direction has: the verdicts, whether the sender is the
-- thread's other side and whether it came after the close for an inbound one, and what became
-- of its delivery for an outgoing one.
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_direction_check
  CHECK (
    (direction = 'out' AND action_id IS NOT NULL AND event_id IS NULL AND verdicts IS NULL
      AND sender_matches IS NULL AND after_close IS NULL)
    OR (direction = 'in' AND event_id IS NOT NULL AND action_id IS NULL AND delivery IS NULL
      AND sender_matches IS NOT NULL AND after_close IS NOT NULL)
  );
--> statement-breakpoint
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_delivery_check
  CHECK (delivery IS NULL OR delivery IN ('bounced', 'complained'));
--> statement-breakpoint
-- Every link is paired with the customer id, as in 0001_row_security.sql: a plain foreign key
-- would take another customer's thread, action or event, since its check does not go through
-- row security.
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_event_id_same_customer
  FOREIGN KEY (customer_id, event_id) REFERENCES events (customer_id, id);
--> statement-breakpoint
-- A run may open a thread and read the buyer's threads, and may never write a thread's status
-- or when it closed: closing is code's, as the owner role. A grant on a column list cannot stop
-- an INSERT naming them (Drizzle names every column, with DEFAULT for those not given), so this
-- trigger holds the run role to opening a thread open, as listings_stored_unshown does.
CREATE FUNCTION dealer_threads_run_opens() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND (NEW.status IS DISTINCT FROM 'open' OR NEW.closed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a run opens a thread open, and only the owner closes one';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_threads_run_opens BEFORE INSERT ON dealer_threads
  FOR EACH ROW EXECUTE FUNCTION dealer_threads_run_opens();
--> statement-breakpoint
GRANT SELECT, INSERT ON dealer_threads TO ambaron_app;
--> statement-breakpoint
ALTER TABLE dealer_threads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_threads FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- Emails are kept as stored, as messages are (AGENTS.md, rule 4): the run role may add one and
-- never change or delete one. What became of an outgoing email's delivery is a provider's
-- later report, written by the owner role alone, so a run stores an email with none. And a
-- stored email rests on its own link: an inbound one on a dealer.message event of the same
-- buyer that was sent to this thread's address, an outgoing one on an email.send action of the
-- same buyer that names this thread. The paired foreign keys hold the buyer; this holds the
-- kind and the thread, so no email can take another event's or action's place. It reads as the
-- run role, under row security, which sees only that buyer's rows.
CREATE FUNCTION dealer_emails_run_stores() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  thread_address text;
BEGIN
  IF current_user <> 'ambaron_app' THEN
    RETURN NEW;
  END IF;
  IF NEW.delivery IS NOT NULL THEN
    RAISE EXCEPTION 'a run stores an email with no report of its delivery';
  END IF;
  SELECT our_address INTO thread_address FROM dealer_threads
    WHERE id = NEW.thread_id AND customer_id = NEW.customer_id;
  IF NEW.direction = 'in' AND NOT EXISTS (
       SELECT FROM events
        WHERE id = NEW.event_id AND customer_id = NEW.customer_id AND type = 'dealer.message'
          AND lower(payload ->> 'to') = thread_address) THEN
    RAISE EXCEPTION 'an inbound email rests on a dealer email event sent to its thread';
  END IF;
  IF NEW.direction = 'out' AND NOT EXISTS (
       SELECT FROM actions
        WHERE id = NEW.action_id AND customer_id = NEW.customer_id AND kind = 'email.send'
          AND payload ->> 'threadId' = NEW.thread_id::text) THEN
    RAISE EXCEPTION 'an outgoing email rests on an email action for its thread';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_emails_run_stores BEFORE INSERT ON dealer_emails
  FOR EACH ROW EXECUTE FUNCTION dealer_emails_run_stores();
--> statement-breakpoint
GRANT SELECT, INSERT ON dealer_emails TO ambaron_app;
--> statement-breakpoint
-- The database alone gives an email its place in the order. A column grant that left seq out
-- would refuse every insert Drizzle writes, since it names seq with DEFAULT, and DEFAULT needs
-- the grant too. So seq is unique, and a run's email must carry the number the sequence has
-- just given it in this session: one written with OVERRIDING SYSTEM VALUE carries another, or
-- the same one again, and is refused.
--
-- currval needs a right on the sequence, and the run role has none on any sequence (rule 15 of
-- AGENTS.md; test/db-rights.test.ts). So this trigger function runs with its owner's rights, the
-- user that migrates, who owns the sequence (SECURITY DEFINER, with every name it uses qualified
-- and a search_path of pg_catalog and then pg_temp alone, so that no schema a run may write to is
-- searched, and pg_temp, named last, is not searched first). It does one thing with those rights: compare the row's seq with
-- currval, which is this session's own last number from the sequence, not the role's, and so is
-- the number the identity just gave this insert. Inside it current_user is the owner, so the run
-- role is told by the role this session has set (SET LOCAL ROLE in src/db/scope.ts), which a
-- definer function does not change. A trigger function cannot be called but as a trigger, so a
-- run can learn nothing from it by calling it; EXECUTE is taken from PUBLIC all the same, which
-- the trigger does not need, since a trigger's function is not checked for EXECUTE when it fires.
CREATE UNIQUE INDEX dealer_emails_seq_unique ON dealer_emails (seq);
--> statement-breakpoint
CREATE FUNCTION dealer_emails_seq_given() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF pg_catalog.current_setting('role', true) = 'ambaron_app'
     AND NEW.seq IS DISTINCT FROM pg_catalog.currval('public.dealer_emails_seq_seq'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'an email''s place in the order is the database''s to give';
  END IF;
  RETURN NEW;
EXCEPTION WHEN object_not_in_prerequisite_state THEN
  -- currval before any nextval in this session: the number was not the sequence's.
  RAISE EXCEPTION 'an email''s place in the order is the database''s to give';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dealer_emails_seq_given() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER dealer_emails_seq_given BEFORE INSERT ON dealer_emails
  FOR EACH ROW EXECUTE FUNCTION dealer_emails_seq_given();
--> statement-breakpoint
ALTER TABLE dealer_emails ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_emails FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- An email to a dealer moves only forward, for the run role: written waiting or approved, then
-- approved to sending, sending to sent, failed or unknown, and out of a finished status never.
-- The run role's grant on actions names the status, as every action's progress needs, and a
-- grant cannot say from what to what; without this a run could put a finished email back to
-- approved and the outbox would send it again. Its kind, key and payload never change either.
CREATE FUNCTION actions_dealer_email_forward() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user <> 'ambaron_app' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'email.send' AND NEW.status NOT IN ('awaiting_approval', 'approved') THEN
      RAISE EXCEPTION 'a run writes an email to a dealer as waiting or approved';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.kind <> 'email.send' AND NEW.kind <> 'email.send' THEN
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
    RAISE EXCEPTION 'an email to a dealer keeps its kind, key and payload';
  END IF;
  IF OLD.status IN ('sent', 'failed', 'unknown', 'cancelled') THEN
    RAISE EXCEPTION 'a finished email to a dealer is not changed';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'awaiting_approval' AND NEW.status IN ('approved', 'cancelled', 'failed'))
    OR (OLD.status = 'approved' AND NEW.status IN ('sending', 'failed', 'cancelled'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'unknown'))
  ) THEN
    RAISE EXCEPTION 'an email to a dealer moves only forward';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_dealer_email_forward BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION actions_dealer_email_forward();
