-- The Buying Pass's end and its refunds (docs/pass.md, "How a pass ends" and "Refunds"): the
-- values of the columns 0013_pass_end.sql adds to passes, what the run role may read of them,
-- the two kinds of timer that tell the buyer about the end, and the new kind of action, a
-- refund. Hand-written, as 0001_row_security.sql is: drizzle-kit does not manage these.
--
-- A pass ends for one of six reasons now: 'cancelled' is a pass the buyer ended after dealer
-- outreach had begun, which is not refunded.
ALTER TABLE passes DROP CONSTRAINT passes_end_reason_check;
--> statement-breakpoint
ALTER TABLE passes ADD CONSTRAINT passes_end_reason_check
  CHECK (end_reason IS NULL OR end_reason IN ('expired', 'purchased', 'cancelled', 'refunded', 'disputed', 'checkout_expired'));
--> statement-breakpoint
-- A request to end a pass waits only on a live pass, and has its reason, its time and the key of
-- its question together or none of them.
ALTER TABLE passes ADD CONSTRAINT passes_end_asked_check
  CHECK ((end_asked_reason IS NULL OR end_asked_reason IN ('cancel', 'bought_a_car'))
    AND (end_asked_reason IS NULL) = (end_asked_at IS NULL)
    AND (end_asked_reason IS NULL) = (end_question_key IS NULL)
    AND (end_asked_reason IS NULL OR status = 'live'));
--> statement-breakpoint
-- A refund's case is one of its words and has the time it was decided or found; a pass refunded
-- by us or at the provider has ended with the reason refunded, or ended for another reason
-- before the provider refunded it.
ALTER TABLE passes ADD CONSTRAINT passes_refund_check
  CHECK ((refund_case IS NULL OR refund_case IN ('cancel_before_outreach', 'our_failure', 'at_provider'))
    AND (refund_case IS NULL) = (refund_decided_at IS NULL)
    AND (refund_case IS NULL OR status = 'ended')
    AND (refund_made_at IS NULL OR refund_case IS NOT NULL)
    AND refund_attempts >= 0
    AND (refunded_cents IS NULL OR refunded_cents >= 0));
--> statement-breakpoint
-- The run role reads what a buyer's own run says of a pass: now also whether a question to end it
-- is waiting, and since when. Nothing of the refund's record, the provider's word or the key.
GRANT SELECT (end_asked_reason, end_asked_at) ON passes TO ambaron_app;
--> statement-breakpoint
-- The notice before a pass ends and the text once it has ended (docs/pass.md). TimerKind in
-- src/db/schema.ts names the same three.
ALTER TABLE timers DROP CONSTRAINT timers_kind_check;
--> statement-breakpoint
ALTER TABLE timers ADD CONSTRAINT timers_kind_check
  CHECK (kind IN ('still_looking', 'pass_ending', 'pass_ended'));
--> statement-breakpoint
-- A refund of a pass's payment, recorded before it is sent and sent once (AGENTS.md, rule 3).
-- ActionKind in src/db/schema.ts names the same six.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'payment.make', 'signin.link', 'contact.share', 'email.send', 'refund.make'));
--> statement-breakpoint
-- One refund of a pass on its way at a time: approved or being sent. One that ended unknown is
-- never sent again, and a new one is recorded only after the provider says the payment is whole.
CREATE UNIQUE INDEX actions_one_refund_in_flight ON actions ((payload ->> 'passId'))
  WHERE kind = 'refund.make' AND status IN ('approved', 'sending');
--> statement-breakpoint
-- A run never records a refund: only the owner does (src/billing/pass-store.ts). A run sends one
-- the owner recorded, through the outbox, so it may move one forward and no other way: approved
-- to sending or failed, sending to sent, failed or unknown, and out of a finished status never.
-- Its kind, key and payload never change.
CREATE FUNCTION actions_refund_owner_records() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user <> 'ambaron_app' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'refund.make' THEN
      RAISE EXCEPTION 'a run does not record a refund';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.kind <> 'refund.make' AND NEW.kind <> 'refund.make' THEN
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
    RAISE EXCEPTION 'a refund keeps its kind, key and payload';
  END IF;
  IF OLD.status IN ('sent', 'failed', 'unknown', 'cancelled') THEN
    RAISE EXCEPTION 'a finished refund is not changed';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'approved' AND NEW.status IN ('sending', 'failed'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'unknown'))
  ) THEN
    RAISE EXCEPTION 'a refund moves only forward';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_refund_owner_records BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION actions_refund_owner_records();
--> statement-breakpoint
-- An email's place in the order is the database's to give, whoever inserts it (the lead's
-- hardening of 2026-11-29, which replaces the function 0012_dealer_channel_rights.sql made).
-- There the check ran only while the session's role was the run role's, and let every other role
-- through; here it holds every role, the owner's among them, so it fails closed for a role nobody
-- thought of. A row whose seq is not the number the sequence has just given this session is
-- refused. Every insert of ours takes the database's own number, so none is refused. The rest is
-- as 0012 made it: SECURITY DEFINER, so currval is read with the owner's right, which the run
-- role has not; every name qualified; a search_path of pg_catalog and then pg_temp alone; and no
-- EXECUTE for PUBLIC. CREATE OR REPLACE keeps the function's owner, its rights and its trigger.
CREATE OR REPLACE FUNCTION dealer_emails_seq_given() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NEW.seq IS DISTINCT FROM pg_catalog.currval('public.dealer_emails_seq_seq'::pg_catalog.regclass) THEN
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
