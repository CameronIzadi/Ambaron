-- Emails to a dealer that wait for the buyer's YES (docs/dealers.md, "Negotiation"): the values,
-- links, rights and rules of what the generated dealer_reply_asks migration adds. Hand-written, as
-- 0001_row_security.sql is: drizzle-kit does not manage these.
--
-- An ask is the owner's to write (src/dealers/reply-asks.ts): the run role may read its own and
-- write none. Its values are four kinds and five states, an ask that left "waiting" says when,
-- and an ask is "yes" only with the question it answered and the buyer's event that said it.
ALTER TABLE dealer_reply_asks ADD CONSTRAINT dealer_reply_asks_values_check
  CHECK (
    kind IN ('counter', 'answer', 'accept', 'draft')
    AND state IN ('waiting', 'yes', 'no', 'void', 'expired')
    AND ((settled_at IS NULL) = (state = 'waiting'))
    AND cardinality(quote_ids) <= 20
    AND (state <> 'yes' OR (question_action_id IS NOT NULL AND yes_event_id IS NOT NULL))
  );
--> statement-breakpoint
-- Every link is paired with the customer id, as in 0001_row_security.sql: a plain foreign key would
-- take another customer's pass, thread, email or action, since its check does not go through row
-- security. The thread's and the basis email's links cascade, so a buyer's deletion that removes
-- their emails and threads removes their asks with them.
ALTER TABLE dealer_reply_asks ADD CONSTRAINT dealer_reply_asks_pass_id_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE dealer_reply_asks ADD CONSTRAINT dealer_reply_asks_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE dealer_reply_asks ADD CONSTRAINT dealer_reply_asks_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_reply_asks ADD CONSTRAINT dealer_reply_asks_question_action_id_same_customer
  FOREIGN KEY (customer_id, question_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_reply_asks ADD CONSTRAINT dealer_reply_asks_basis_email_id_same_customer
  FOREIGN KEY (customer_id, basis_email_id) REFERENCES dealer_emails (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
-- An ask is about an email to a dealer of its own kind in its own thread, the thread is of its
-- pass, its basis is an inbound email of that thread, and its question is a text: whoever writes
-- it, when it is stored and whenever a link changes.
CREATE FUNCTION dealer_reply_asks_about_their_email() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
       SELECT FROM actions a
        WHERE a.id = NEW.action_id AND a.customer_id = NEW.customer_id
          AND a.kind = 'email.send'
          AND a.payload ->> 'threadId' = NEW.thread_id::text
          AND a.payload ->> 'askKind' = NEW.kind) THEN
    RAISE EXCEPTION 'an ask is about an email of its own kind in its own thread';
  END IF;
  IF NOT EXISTS (
       SELECT FROM dealer_threads t
        WHERE t.id = NEW.thread_id AND t.customer_id = NEW.customer_id
          AND t.pass_id = NEW.pass_id) THEN
    RAISE EXCEPTION 'an ask''s thread is of its own pass';
  END IF;
  IF NEW.basis_email_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM dealer_emails e
        WHERE e.id = NEW.basis_email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in') THEN
    RAISE EXCEPTION 'an ask''s basis is an inbound email of its own thread';
  END IF;
  IF NEW.question_action_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM actions q
        WHERE q.id = NEW.question_action_id AND q.customer_id = NEW.customer_id
          AND q.kind = 'message.send') THEN
    RAISE EXCEPTION 'an ask''s question is a text to the buyer';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_reply_asks_about_their_email
  BEFORE INSERT OR UPDATE OF customer_id, pass_id, thread_id, action_id, kind, basis_email_id,
    question_action_id ON dealer_reply_asks
  FOR EACH ROW EXECUTE FUNCTION dealer_reply_asks_about_their_email();
--> statement-breakpoint
-- An ask moves out of waiting once, and never back.
CREATE FUNCTION dealer_reply_asks_settle_once() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.state <> 'waiting' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'a settled ask does not change';
  END IF;
  IF NEW.action_id IS DISTINCT FROM OLD.action_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.quote_ids IS DISTINCT FROM OLD.quote_ids
     OR NEW.basis_email_id IS DISTINCT FROM OLD.basis_email_id THEN
    RAISE EXCEPTION 'an ask keeps its email, kind, basis and quotes';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_reply_asks_settle_once BEFORE UPDATE ON dealer_reply_asks
  FOR EACH ROW EXECUTE FUNCTION dealer_reply_asks_settle_once();
--> statement-breakpoint
-- An email that waits for the buyer's YES (its payload carries askKind) is recorded by the owner
-- alone, and only as waiting; it moves to approved only by the owner, and only while its ask is
-- answered yes (src/dealers/reply-asks.ts writes the yes and the approval in one transaction).
-- Every other role may move one only to cancelled or failed from waiting, and then as any email to
-- a dealer (actions_dealer_email_forward). Nobody gives an email an askKind, or takes one away,
-- after it is stored, and its payload never changes for any role: what the buyer read is what goes
-- (the stop link is put in at send time, outside the payload). The owner is read from the table
-- itself, as for a plan of first emails.
CREATE FUNCTION actions_reply_ask_owner_records() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  is_owner boolean := current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner)
                                        FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'email.send' AND (NEW.payload -> 'askKind') IS NOT NULL THEN
      IF NOT is_owner THEN
        RAISE EXCEPTION 'only the owner records an email that waits for the buyer''s YES';
      END IF;
      IF NEW.status <> 'awaiting_approval' THEN
        RAISE EXCEPTION 'an email that waits for the buyer''s YES is recorded waiting';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.kind = 'email.send' OR OLD.kind = 'email.send')
     AND (NEW.payload -> 'askKind') IS DISTINCT FROM (OLD.payload -> 'askKind') THEN
    RAISE EXCEPTION 'an email keeps whether it waits for the buyer''s YES';
  END IF;
  IF OLD.kind = 'email.send' AND (OLD.payload -> 'askKind') IS NOT NULL
     AND NEW.payload IS DISTINCT FROM OLD.payload THEN
    RAISE EXCEPTION 'an email the buyer was shown keeps its words';
  END IF;
  IF NEW.kind = 'email.send' AND (NEW.payload -> 'askKind') IS NOT NULL
     AND OLD.status = 'awaiting_approval' AND NEW.status = 'approved' THEN
    IF NOT is_owner THEN
      RAISE EXCEPTION 'only the owner approves an email that waits for the buyer''s YES';
    END IF;
    IF NOT EXISTS (
         SELECT FROM dealer_reply_asks r
          WHERE r.action_id = NEW.id AND r.customer_id = NEW.customer_id
            AND r.state = 'yes') THEN
      RAISE EXCEPTION 'an email that waits for the buyer''s YES is approved only by that YES';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_reply_ask_owner_records BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION actions_reply_ask_owner_records();
--> statement-breakpoint
-- A run may read the buyer's asks, for the note of the buyer's own run, and write none.
GRANT SELECT ON dealer_reply_asks TO ambaron_app;
--> statement-breakpoint
ALTER TABLE dealer_reply_asks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_reply_asks FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
