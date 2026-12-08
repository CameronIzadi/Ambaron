ALTER TABLE "repair_jobs" ADD COLUMN "check_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "repair_jobs_one_live_per_check" ON "repair_jobs" USING btree ("customer_id","check_id") WHERE "repair_jobs"."status" <> 'ended';--> statement-breakpoint
-- Hand-written: a job's refund whose outcome is not known no longer holds the one-live index, as
-- the pass's actions_one_refund_in_flight (0029) does not. Its outcome is read from Stripe, and the
-- one replay under the same idempotency key may then be recorded (src/repair-jobs/store.ts).
DROP INDEX actions_one_repair_job_refund;--> statement-breakpoint
CREATE UNIQUE INDEX actions_one_repair_job_refund ON actions ((payload ->> 'jobId'))
  WHERE kind = 'refund.repair_job' AND status IN ('approved', 'sending');--> statement-breakpoint
-- Hand-written: a call's job may be as long as the caller says one (SHOP_JOB_MAX_CHARS in
-- src/voice/shop-caller.ts, 200), so a repair job's shops are asked to quote every line of its
-- estimate and never a cut part of it. The constraint is 0090's whole, with that one bound changed.
ALTER TABLE shop_calls DROP CONSTRAINT shop_calls_values_check;--> statement-breakpoint
ALTER TABLE shop_calls ADD CONSTRAINT shop_calls_values_check
  CHECK (
    state IN ('approved', 'placing', 'placed', 'refused', 'done')
    AND purpose IN ('quote', 'book', 'confirm_open')
    AND char_length(origin) BETWEEN 1 AND 40 AND origin ~ '^[a-z_]+$'
    AND (origin_ref IS NULL OR char_length(origin_ref) BETWEEN 1 AND 100)
    AND (origin <> 'text' OR ask_id IS NOT NULL)
    AND phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'
    AND char_length(job) BETWEEN 1 AND 200 AND job !~ '[[:cntrl:]]'
    AND model_year BETWEEN 1900 AND 2100
    AND char_length(make) BETWEEN 1 AND 60
    AND char_length(model) BETWEEN 1 AND 60
    AND (mileage IS NULL OR mileage BETWEEN 0 AND 2000000)
    AND (first_name IS NULL OR char_length(first_name) BETWEEN 1 AND 40)
    AND not_before < not_after
    AND (refusal IS NULL OR refusal IN ('do_not_call', 'mobile_number', 'outside_window',
                                        'cap_reached', 'not_configured', 'changed'))
    AND (state <> 'refused' OR refusal IS NOT NULL)
    AND (outcome_kind IS NULL OR outcome_kind IN ('quoted', 'booked', 'no_answer', 'voicemail',
          'busy', 'wrong_number', 'closed', 'refused_ai', 'asked_not_to_call', 'failed'))
    AND ((outcome_kind IS NULL) = (outcome IS NULL) AND (outcome IS NULL) = (outcome_at IS NULL))
    AND (state <> 'done' OR outcome_kind IS NOT NULL)
  );
