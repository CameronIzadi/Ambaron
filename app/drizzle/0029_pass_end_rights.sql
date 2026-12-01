-- The Buying Pass's end and its refunds (docs/pass.md, rules 7 to 13): the values of the
-- columns the generated migration pass_end adds to passes, what the run role may read of them,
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
-- A request to end a pass waits only on a live pass, and has its reason, its time, the key of its
-- question and the question's own action together or none of them.
ALTER TABLE passes ADD CONSTRAINT passes_end_asked_check
  CHECK ((end_asked_reason IS NULL OR end_asked_reason IN ('cancel', 'bought_a_car'))
    AND (end_asked_reason IS NULL) = (end_asked_at IS NULL)
    AND (end_asked_reason IS NULL) = (end_question_key IS NULL)
    AND (end_asked_reason IS NULL) = (end_question_action_id IS NULL)
    AND (end_asked_reason IS NULL OR status = 'live'));
--> statement-breakpoint
-- The question is the action the owner recorded for it, paired with the customer id, so a text a
-- run wrote under the same key is never taken for it (Sol's finding 6). The buyer's deletion
-- removes the action with the buyer; then the link is cleared and nothing else.
ALTER TABLE passes ADD CONSTRAINT passes_end_question_same_customer
  FOREIGN KEY (customer_id, end_question_action_id) REFERENCES actions (customer_id, id)
  ON DELETE SET NULL (end_question_action_id);
--> statement-breakpoint
-- A refund's case is one of its words and has the time it was decided or found; a pass refunded
-- by us or at the provider has ended with the reason refunded, or ended for another reason
-- before the provider refunded it.
ALTER TABLE passes ADD CONSTRAINT passes_refund_check
  CHECK ((refund_case IS NULL OR refund_case IN ('cancel_before_outreach', 'our_failure', 'at_provider'))
    AND (refund_case IS NULL) = (refund_decided_at IS NULL)
    AND (refund_case IS NULL OR status = 'ended')
    AND (refund_made_at IS NULL OR refund_case IS NOT NULL)
    AND (refunded_cents IS NULL OR refunded_cents >= 0));
--> statement-breakpoint
-- A refund has its state and its amount from the moment it is decided; a state is one of its words;
-- a reason belongs to its state (stopped or needs_owner, each with its own words, and no reason for
-- any other state); the amount is never more than was paid; a detail for the owner only with
-- needs_owner; a replay only after a first request (docs/pass.md, rule 12, and "Every outcome of a
-- refund"). A refund made at the provider has a state only when its question is reopened for the
-- owner, and when it is closed again.
ALTER TABLE passes ADD CONSTRAINT passes_refund_state_check
  CHECK ((refund_state IS NULL OR refund_state IN ('owed', 'requested', 'gone_through', 'stopped', 'needs_owner'))
    AND (refund_state IS NULL
      OR coalesce(refund_case IN ('cancel_before_outreach', 'our_failure'), false)
      OR coalesce(refund_case = 'at_provider' AND refund_state IN ('needs_owner', 'stopped'), false))
    AND ((refund_state IS NULL) = (refund_amount_cents IS NULL))
    AND (refund_amount_cents IS NULL
      OR (refund_amount_cents >= 0 AND refund_amount_cents <= coalesce(amount_paid_cents, 0)))
    AND (provider_refund_status IS NULL OR provider_refund_status IN ('pending', 'requires_action',
      'succeeded', 'failed', 'canceled'))
    AND (coalesce(refund_state = 'stopped' AND refund_reason IN ('disputed', 'refunded_elsewhere',
          'paid_another_way'), false)
      OR coalesce(refund_state = 'needs_owner' AND refund_reason IN ('balance_short', 'balance_gave_up',
          'requires_action', 'returned', 'stopped_by_hand', 'mismatch', 'unknown_after_a_day',
          'unknown_after_replay', 'refused', 'found_other_refunds', 'ambiguous_refunds',
          'provider_refund_failed'), false)
      OR (coalesce(refund_state NOT IN ('stopped', 'needs_owner'), true) AND refund_reason IS NULL))
    AND (refund_detail IS NULL
      OR (refund_state = 'needs_owner' AND length(refund_detail) BETWEEN 1 AND 200))
    AND (refund_replayed_at IS NULL OR refund_requested_at IS NOT NULL));
--> statement-breakpoint
-- A refund moves only forward, for every role, the owner too, and its amount never changes once
-- set (Sol's finding 11): not yet decided to owed, to gone through for a pass that took no money,
-- or to the owner for a refund made at the provider that later failed; owed to requested, gone
-- through, stopped or the owner; requested to gone through, stopped or the owner; the owner's to
-- gone through or stopped, and back to requested only from a short balance Stripe then processes;
-- gone through to the owner only when Stripe later fails it; a refund made elsewhere to the owner
-- when it later fails. Stopped otherwise is final.
CREATE FUNCTION passes_refund_moves() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.refund_amount_cents IS NOT NULL
     AND NEW.refund_amount_cents IS DISTINCT FROM OLD.refund_amount_cents THEN
    RAISE EXCEPTION 'a refund''s amount does not change once it is set';
  END IF;
  IF NEW.refund_state IS NOT DISTINCT FROM OLD.refund_state THEN
    RETURN NEW;
  END IF;
  IF NOT (
       (OLD.refund_state IS NULL AND NEW.refund_state IN ('owed', 'gone_through', 'needs_owner'))
    OR (OLD.refund_state = 'owed' AND NEW.refund_state IN ('requested', 'gone_through', 'stopped', 'needs_owner'))
    OR (OLD.refund_state = 'requested' AND NEW.refund_state IN ('gone_through', 'stopped', 'needs_owner'))
    OR (OLD.refund_state = 'needs_owner' AND NEW.refund_state IN ('gone_through', 'stopped'))
    OR (OLD.refund_state = 'needs_owner' AND OLD.refund_reason = 'balance_short'
        AND NEW.refund_state = 'requested')
    OR (OLD.refund_state = 'gone_through' AND NEW.refund_state = 'needs_owner')
    OR (OLD.refund_state = 'stopped' AND OLD.refund_reason = 'refunded_elsewhere'
        AND NEW.refund_state = 'needs_owner')
  ) THEN
    RAISE EXCEPTION 'a refund moves only forward';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER passes_refund_moves BEFORE UPDATE ON passes
  FOR EACH ROW EXECUTE FUNCTION passes_refund_moves();
--> statement-breakpoint
-- A refund the owner paid another way names who, how and when, all three, only with that reason.
ALTER TABLE passes ADD CONSTRAINT passes_paid_another_way_check
  CHECK ((paid_another_way_at IS NULL) = (paid_another_way_by IS NULL)
    AND (paid_another_way_at IS NULL) = (paid_another_way_how IS NULL)
    AND (paid_another_way_at IS NULL) = (refund_reason IS DISTINCT FROM 'paid_another_way')
    AND (paid_another_way_by IS NULL OR length(paid_another_way_by) BETWEEN 1 AND 100)
    AND (paid_another_way_how IS NULL OR length(paid_another_way_how) BETWEEN 1 AND 500));
--> statement-breakpoint
-- "The payment cannot be found" is ruled out, not a state (the changes of 2026-11-30, B.4): a pass
-- that was ever bought (live, or ended after being live) has its payment's id, unless a code made it
-- free.
-- An explicit zero: a NULL amount does not pass (Sol's finding 11).
ALTER TABLE passes ADD CONSTRAINT passes_bought_has_payment
  CHECK (bought_at IS NULL OR provider_payment_id IS NOT NULL
    OR coalesce(amount_paid_cents = 0, false));
--> statement-breakpoint
-- The run role reads what a buyer's own run says of a pass: now also whether a question to end it
-- is waiting, and since when. Nothing of the provider's word or the key.
GRANT SELECT (end_asked_reason, end_asked_at) ON passes TO ambaron_app;
--> statement-breakpoint
-- And where a refund stands, as codes only, so the buyer's own run is told it truly (the note's
-- refund label, docs/pass.md): never the amount, the provider's ids or the key.
GRANT SELECT (refund_case, refund_state, refund_reason) ON passes TO ambaron_app;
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
-- A refund names its pass in a typed column the database reads from the payload
-- (actions.refund_pass_id, generated), and a refund without one is refused. The link to the pass is
-- paired with the customer id, as every link is (0001_row_security.sql), so a refund cannot name
-- another buyer's pass.
ALTER TABLE actions ADD CONSTRAINT actions_refund_names_pass
  CHECK (kind <> 'refund.make' OR refund_pass_id IS NOT NULL);
--> statement-breakpoint
-- On passes_customer_and_id, which the dealer list's rights made. The buyer's deletion removes the
-- pass and its refunds with the buyer.
ALTER TABLE actions ADD CONSTRAINT actions_refund_pass_same_customer
  FOREIGN KEY (customer_id, refund_pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
-- One refund of a pass on its way at a time: approved or being sent. One that ended unknown is
-- never sent again, and a new one is recorded only after the provider's own record of the
-- refunds says the last attempt failed or was cancelled.
CREATE UNIQUE INDEX actions_one_refund_in_flight ON actions (refund_pass_id)
  WHERE kind = 'refund.make' AND status IN ('approved', 'sending');
--> statement-breakpoint
-- Only the owner, the user that migrated and owns the table, records a refund (src/billing/
-- pass-store.ts). Every other role, the run role and any role nobody thought of, may move one the
-- owner recorded forward and no other way, as the outbox does when it sends it: approved to sending
-- or failed, sending to sent, failed or unknown, and out of a finished status never. Its kind, key
-- and payload never change. The owner is read from the table itself, so no role name is written
-- here but the run role's.
CREATE FUNCTION actions_refund_owner_records() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                     WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'refund.make' THEN
      RAISE EXCEPTION 'only the owner records a refund';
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
-- An email's place in the order is given by the database alone, for every role, the owner too, as
-- a written quote's is (the written quotes' rights migration): the trigger sets seq from the
-- sequence on every insert, whatever the insert named, so no writer can pick a number, and the
-- column is no longer an identity (the generated migration pass_end drops it). This replaces the
-- check of 2026-11-29 that compared seq with currval, which proved only what this connection had
-- last taken from the sequence. The sequence is made again under the identity's old name, if
-- dropping the identity dropped it, and started past every number already given. The function
-- keeps what 0012_dealer_channel_rights.sql gave it: SECURITY DEFINER, since no role has a right on
-- the sequence but its owner (AGENTS.md, rule 15); every name qualified; a search_path of
-- pg_catalog and then pg_temp alone; and no EXECUTE for PUBLIC. CREATE OR REPLACE keeps its owner,
-- its rights and its trigger.
CREATE SEQUENCE IF NOT EXISTS dealer_emails_seq_seq AS bigint;
--> statement-breakpoint
SELECT pg_catalog.setval('public.dealer_emails_seq_seq',
  (SELECT coalesce(pg_catalog.max(seq), 0) + 1 FROM public.dealer_emails), false);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dealer_emails_seq_given() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  NEW.seq := pg_catalog.nextval('public.dealer_emails_seq_seq'::pg_catalog.regclass);
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dealer_emails_seq_given() FROM PUBLIC;
--> statement-breakpoint
-- Why a failed email to a dealer is a failure of ours, beside the fixed words of its error, and
-- when it was found (docs/pass.md, "When a failure of ours prevents outreach"): only on a failed
-- email.send, only one of OurFailureCode's four words, and the two together. They are what a
-- refund for a failure of ours rests on, so only owner code writes them (the outbox, after the
-- failure is settled): the run role has no right on either (Sol's finding 6).
ALTER TABLE actions ADD CONSTRAINT actions_failure_code_check
  CHECK ((failure_code IS NULL) = (failure_at IS NULL)
    AND (failure_code IS NULL OR (kind = 'email.send' AND status = 'failed'
      AND failure_code IN ('provider_refused', 'email_fault', 'channel_off', 'waited_too_long'))));
--> statement-breakpoint
-- Each text about a pass the buyer did not ask for, kept so that nothing of it is lost to STOP or
-- the night (docs/pass.md, rule 14). Only the owner writes it: the run role has no right at all, so
-- nothing a run writes decides what the catch-up tells. Every link is paired with the customer id;
-- the buyer's deletion removes the rows with the buyer, and an action's removal clears only its
-- link.
ALTER TABLE pass_notices ADD CONSTRAINT pass_notices_check
  CHECK (kind IN ('refund_gone_through', 'disputed', 'refunded_elsewhere', 'our_failure', 'pass_live',
      'pass_ending', 'pass_ended')
    AND (done IS NULL OR done IN ('told', 'dropped'))
    AND (done IS NULL) = (done_at IS NULL));
--> statement-breakpoint
ALTER TABLE pass_notices ADD CONSTRAINT pass_notices_pass_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE pass_notices ADD CONSTRAINT pass_notices_action_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id)
  ON DELETE SET NULL (action_id);
--> statement-breakpoint
ALTER TABLE pass_notices ADD CONSTRAINT pass_notices_reserved_same_customer
  FOREIGN KEY (customer_id, reserved_action_id) REFERENCES actions (customer_id, id)
  ON DELETE SET NULL (reserved_action_id);
--> statement-breakpoint
ALTER TABLE pass_notices ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pass_notices FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON pass_notices FROM ambaron_app;
