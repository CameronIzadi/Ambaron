ALTER TABLE "pass_credits" ADD COLUMN "balance_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pass_credits" ADD COLUMN "balance_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pass_credits" ADD COLUMN "redeem_event_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_credits_redeem_event" ON "pass_credits" USING btree ("redeem_event_id");
--> statement-breakpoint
-- The rest is hand-written, as 0059_plan_grants_rights.sql is: drizzle-kit does not manage these.
--
-- A balance credit's request is recorded as an attempt before it is sent (docs/billing.md, "The free
-- quarter with a Buying Pass"): an attempt starts by setting redeem_started_at and adding one to
-- balance_attempts, together, and at no other time does the count change. An attempt is never
-- started on a credit that has lapsed or whose pass was refunded or disputed, so code that forgets
-- the check still sends nothing to the provider for it. The event whose tool call took a credit
-- (redeem_event_id) is kept while its attempt is open and once the credit is redeemed, so a retry of
-- that event finds it. The run role writes none of this.
CREATE OR REPLACE FUNCTION pass_credits_keep() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.pass_id IS DISTINCT FROM OLD.pass_id
     OR NEW.granted_at IS DISTINCT FROM OLD.granted_at
     OR NEW.lapses_at IS DISTINCT FROM OLD.lapses_at THEN
    RAISE EXCEPTION 'a credit keeps its customer, pass and dates';
  END IF;
  IF OLD.redeemed_at IS NOT NULL AND (NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at
     OR NEW.redeemed_as IS DISTINCT FROM OLD.redeemed_as
     OR NEW.provider_ref IS DISTINCT FROM OLD.provider_ref
     OR NEW.redeem_event_id IS DISTINCT FROM OLD.redeem_event_id) THEN
    RAISE EXCEPTION 'a redeemed credit stays as it was redeemed';
  END IF;
  IF OLD.redeem_started_at IS NOT NULL AND NEW.redeem_started_at IS NOT NULL
     AND NEW.redeem_event_id IS DISTINCT FROM OLD.redeem_event_id THEN
    RAISE EXCEPTION 'an open attempt keeps the event that took it';
  END IF;
  IF OLD.redeem_started_at IS NULL AND NEW.redeem_started_at IS NOT NULL THEN
    IF NEW.balance_attempts <> OLD.balance_attempts + 1 THEN
      RAISE EXCEPTION 'an attempt at a balance credit is counted once, as it starts';
    END IF;
    IF NEW.lapses_at <= now() OR EXISTS (
      SELECT 1 FROM passes p
      WHERE p.id = NEW.pass_id AND p.customer_id = NEW.customer_id
        AND (p.refund_case IS NOT NULL OR p.end_reason IN ('refunded', 'disputed')
          OR p.disputed_at IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'a credit that has lapsed or whose pass was refunded or disputed is not asked for';
    END IF;
  ELSIF NEW.balance_attempts <> OLD.balance_attempts THEN
    RAISE EXCEPTION 'an attempt at a balance credit is counted once, as it starts';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- A dispute opened after a pass ended keeps the pass's end reason and sets only disputed_at, so the
-- credit's one check of eligibility reads it, in a run's scope too (src/billing/pass-credit.ts).
GRANT SELECT (disputed_at) ON passes TO ambaron_app;
