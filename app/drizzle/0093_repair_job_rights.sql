-- The one-off repair job (docs/repair-job.md): the values, links, rights and rules of what the
-- generated 0092_repair_jobs.sql adds, and the refund of a job as a kind of action of its own.
-- Hand-written, as 0059_plan_grants_rights.sql is: drizzle-kit does not manage these.
--
-- Both tables are the owner's to write (src/repair-jobs/store.ts). The run role may read a
-- customer's own rows, all but the provider's ids, and write none.
--
-- A job's values: its status and end in their words; ended exactly when it has an end and the time
-- of it; the money in whole cents above zero; a ZIP code of five digits; a state of two capital
-- letters. A job paid has its payment's id and amount, so a payment that cannot be found at the
-- provider is impossible here; an end that refunds has its refund's state and amount, and only
-- such an end has one; a refund's state and reason are among their words.
ALTER TABLE repair_jobs ADD CONSTRAINT repair_jobs_values_check
  CHECK (
    status IN ('offered', 'paid', 'working', 'ended')
    AND (end_reason IS NULL OR end_reason IN ('checkout_expired', 'saving_found', 'no_saving',
      'cancelled', 'not_started', 'refunded_at_provider', 'disputed'))
    AND ((status = 'ended') = (end_reason IS NOT NULL))
    AND ((status = 'ended') = (ended_at IS NOT NULL))
    AND estimate_total_cents > 0
    AND price_cents > 0
    AND zip ~ '^[0-9]{5}$'
    AND (state IS NULL OR state ~ '^[A-Z]{2}$')
    AND (mileage IS NULL OR mileage >= 0)
    AND (vehicle_year IS NULL OR vehicle_year BETWEEN 1900 AND 2100)
    AND jsonb_typeof(job_lines) = 'array'
    AND (shops IS NULL OR jsonb_typeof(shops) = 'array')
    AND ((paid_at IS NULL) = (provider_payment_id IS NULL))
    AND ((paid_at IS NULL) = (amount_paid_cents IS NULL))
    AND (amount_paid_cents IS NULL OR amount_paid_cents > 0)
    AND (paid_at IS NOT NULL OR status = 'offered'
      OR coalesce(end_reason = 'checkout_expired', false))
    AND (status <> 'offered' OR provider_session_id IS NOT NULL)
    AND (paid_at IS NULL OR ends_by IS NOT NULL)
    AND (approved_at IS NULL OR status IN ('working', 'ended'))
    AND ((refund_state IS NOT NULL)
      = coalesce(end_reason IN ('no_saving', 'cancelled', 'not_started'), false))
    AND ((refund_state IS NULL) = (refund_amount_cents IS NULL))
    AND (refund_amount_cents IS NULL
      OR (refund_amount_cents > 0 AND refund_amount_cents <= coalesce(amount_paid_cents, 0)))
    AND (refund_state IS NULL
      OR refund_state IN ('owed', 'requested', 'gone_through', 'needs_owner', 'stopped'))
    AND (coalesce(refund_state = 'needs_owner', false) = (refund_reason IS NOT NULL))
    AND (refund_reason IS NULL OR refund_reason ~ '^[a-z_]{1,40}$')
    AND (refund_detail IS NULL OR refund_detail ~ '^[a-z_]{1,60}$')
    AND (saving_cents IS NULL
      OR (saving_cents > 0 AND coalesce(end_reason = 'saving_found', false)))
    AND ((end_reason = 'saving_found') IS NOT TRUE
      OR (best_quote_cents IS NOT NULL AND saving_cents IS NOT NULL))
  );
--> statement-breakpoint
-- A job moves only forward: offered, then paid, then working, then ended, any of the earlier ones
-- able to end. It keeps whose it is, its facts and its price, and once paid keeps its payment.
CREATE FUNCTION repair_jobs_keep() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.job_lines IS DISTINCT FROM OLD.job_lines
     OR NEW.vehicle_year IS DISTINCT FROM OLD.vehicle_year
     OR NEW.vehicle_make IS DISTINCT FROM OLD.vehicle_make
     OR NEW.vehicle_model IS DISTINCT FROM OLD.vehicle_model
     OR NEW.state IS DISTINCT FROM OLD.state
     OR NEW.zip IS DISTINCT FROM OLD.zip
     OR NEW.mileage IS DISTINCT FROM OLD.mileage
     OR NEW.estimate_total_cents IS DISTINCT FROM OLD.estimate_total_cents
     OR NEW.price_cents IS DISTINCT FROM OLD.price_cents
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.offered_at IS DISTINCT FROM OLD.offered_at THEN
    RAISE EXCEPTION 'a repair job keeps its customer, facts and price';
  END IF;
  IF OLD.provider_session_id IS NOT NULL
     AND NEW.provider_session_id IS DISTINCT FROM OLD.provider_session_id THEN
    RAISE EXCEPTION 'a repair job keeps its checkout';
  END IF;
  IF OLD.paid_at IS NOT NULL AND (NEW.paid_at IS DISTINCT FROM OLD.paid_at
     OR NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id
     OR NEW.amount_paid_cents IS DISTINCT FROM OLD.amount_paid_cents) THEN
    RAISE EXCEPTION 'a paid repair job keeps its payment';
  END IF;
  IF OLD.status = 'ended' AND (NEW.status IS DISTINCT FROM OLD.status
     OR NEW.end_reason IS DISTINCT FROM OLD.end_reason
     OR NEW.ended_at IS DISTINCT FROM OLD.ended_at) THEN
    RAISE EXCEPTION 'an ended repair job stays ended as it ended';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'offered' AND NEW.status IN ('paid', 'ended'))
    OR (OLD.status = 'paid' AND NEW.status IN ('working', 'ended'))
    OR (OLD.status = 'working' AND NEW.status = 'ended')
  ) THEN
    RAISE EXCEPTION 'a repair job moves only forward';
  END IF;
  IF OLD.refund_state IN ('gone_through', 'stopped')
     AND NEW.refund_state IS DISTINCT FROM OLD.refund_state THEN
    RAISE EXCEPTION 'a settled refund stays settled';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER repair_jobs_keep BEFORE UPDATE ON repair_jobs
  FOR EACH ROW EXECUTE FUNCTION repair_jobs_keep();
--> statement-breakpoint
-- An outcome's job is paired with the customer id, as in 0001_row_security.sql: a plain foreign key
-- would take another customer's job, since its check does not go through row security.
CREATE UNIQUE INDEX repair_jobs_customer_id_id ON repair_jobs (customer_id, id);
--> statement-breakpoint
ALTER TABLE repair_job_outcomes ADD CONSTRAINT repair_job_outcomes_job_same_customer
  FOREIGN KEY (customer_id, job_id) REFERENCES repair_jobs (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
-- An outcome is one of the shop-call port's kinds; an amount only with a quote, and above zero.
-- It is recorded once and never changed.
ALTER TABLE repair_job_outcomes ADD CONSTRAINT repair_job_outcomes_values_check
  CHECK (
    kind IN ('quoted', 'booked', 'no_answer', 'voicemail', 'busy', 'wrong_number', 'closed',
      'refused_ai', 'asked_not_to_call', 'failed')
    AND (amount_cents IS NULL OR (kind = 'quoted' AND amount_cents > 0))
    AND char_length(shop_id) BETWEEN 1 AND 200
    AND char_length(call_id) BETWEEN 1 AND 200
    AND (summary IS NULL OR char_length(summary) <= 600)
    AND (transcript_id IS NULL OR char_length(transcript_id) <= 200)
  );
--> statement-breakpoint
CREATE FUNCTION repair_job_outcomes_keep() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'a call''s outcome is recorded once and never changed';
END
$$;
--> statement-breakpoint
CREATE TRIGGER repair_job_outcomes_keep BEFORE UPDATE ON repair_job_outcomes
  FOR EACH ROW EXECUTE FUNCTION repair_job_outcomes_keep();
--> statement-breakpoint
-- A run may read the customer's jobs, all but the provider's ids, and their outcomes; it writes none.
GRANT SELECT (id, customer_id, status, end_reason, vehicle_year, vehicle_make, vehicle_model,
  job_lines, estimate_total_cents, state, zip, mileage, price_cents, offered_at, paid_at, shops,
  approved_at, ends_by, calls_done_at, ended_at, best_quote_cents, saving_cents, refund_state,
  refund_amount_cents, updated_at) ON repair_jobs TO ambaron_app;
--> statement-breakpoint
GRANT SELECT ON repair_job_outcomes TO ambaron_app;
--> statement-breakpoint
ALTER TABLE repair_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON repair_jobs FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE repair_job_outcomes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON repair_job_outcomes FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A job's refund: the new kind of action. This list is the whole of actions_kind_check as it
-- stood at 0077 (step 3 added dealer_text.send), with refund.repair_job added; a later migration
-- that redefines it must keep both.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'payment.make', 'signin.link', 'contact.share', 'email.send',
    'refund.make', 'outreach.start', 'mail.send', 'dealer_text.send', 'refund.repair_job'));
--> statement-breakpoint
-- A job's refund names its job, a uuid, and nothing else decides what is refunded: the refunder
-- reads the amount and the payment from the stored job.
ALTER TABLE actions ADD CONSTRAINT actions_repair_job_refund_payload
  CHECK (kind <> 'refund.repair_job'
    OR coalesce((payload ->> 'jobId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false));
--> statement-breakpoint
-- At most one refund of a job being sent or not yet known at a time, of any role.
CREATE UNIQUE INDEX actions_one_repair_job_refund ON actions ((payload ->> 'jobId'))
  WHERE kind = 'refund.repair_job' AND status IN ('approved', 'sending', 'unknown');
--> statement-breakpoint
-- Only the owner records a job's refund. The outbox moves it as it moves a pass's refund, under the
-- customer's scope: forward only, keeping its kind, key and payload (0029's rule for refund.make).
-- The table's owner passes; every other role is held to that.
CREATE FUNCTION actions_repair_job_refund_owner() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                     WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'refund.repair_job' THEN
      RAISE EXCEPTION 'only the owner records a repair job''s refund';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.kind <> 'refund.repair_job' AND NEW.kind <> 'refund.repair_job' THEN
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
    RAISE EXCEPTION 'a repair job''s refund keeps its kind, key and payload';
  END IF;
  IF OLD.status IN ('sent', 'failed', 'unknown', 'cancelled') THEN
    RAISE EXCEPTION 'a finished repair job''s refund is not changed';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'approved' AND NEW.status IN ('sending', 'failed'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'unknown'))
  ) THEN
    RAISE EXCEPTION 'a repair job''s refund moves only forward';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_repair_job_refund_owner BEFORE INSERT OR UPDATE ON actions
  FOR EACH ROW EXECUTE FUNCTION actions_repair_job_refund_owner();
