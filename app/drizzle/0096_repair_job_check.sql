ALTER TABLE "repair_jobs" ADD COLUMN "check_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "repair_jobs_one_live_per_check" ON "repair_jobs" USING btree ("customer_id","check_id") WHERE "repair_jobs"."status" <> 'ended';--> statement-breakpoint
-- Hand-written: a job's refund whose outcome is not known no longer holds the one-live index, as
-- the pass's actions_one_refund_in_flight (0029) does not. Its outcome is read from Stripe, and the
-- one replay under the same idempotency key may then be recorded (src/repair-jobs/store.ts).
DROP INDEX actions_one_repair_job_refund;--> statement-breakpoint
CREATE UNIQUE INDEX actions_one_repair_job_refund ON actions ((payload ->> 'jobId'))
  WHERE kind = 'refund.repair_job' AND status IN ('approved', 'sending');