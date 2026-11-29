-- The dealer channel (docs/dealers.md): the values, links, grants, policies and triggers of
-- dealer_threads and dealer_emails, which 0008_dealer_threads.sql makes; the new kind of action,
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
-- later report, written by the owner role alone, so a run stores an email with none.
CREATE FUNCTION dealer_emails_run_stores() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND NEW.delivery IS NOT NULL THEN
    RAISE EXCEPTION 'a run stores an email with no report of its delivery';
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
ALTER TABLE dealer_emails ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_emails FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
