ALTER TABLE "pass_credits" ADD COLUMN "checkout_session_id" text;
--> statement-breakpoint
-- The rest is hand-written, as 0073_pass_credit_attempts.sql is: drizzle-kit does not manage these.
--
-- The Buying Pass's 90 days of Plus taken as $30 off the first bill of a plan's checkout
-- (docs/billing.md, "The free quarter with a Buying Pass"; output/research/credit-toward-family.md):
-- the checkout carries a one-time coupon made for this one credit, and the credit is set aside for
-- that checkout (checkout_session_id) from the moment the checkout is stored. It is redeemed as
-- 'checkout' only when a read of the checkout shows it complete with the coupon, and its
-- provider_ref is then that checkout. The run role neither reads nor writes the new column: 0059
-- granted it the columns of pass_credits by name, and this one is not among them.
ALTER TABLE pass_credits DROP CONSTRAINT pass_credits_values_check;
--> statement-breakpoint
ALTER TABLE pass_credits ADD CONSTRAINT pass_credits_values_check
  CHECK (
    lapses_at > granted_at
    AND (redeemed_as IS NULL OR redeemed_as IN ('grant', 'balance', 'checkout'))
    AND ((redeemed_at IS NULL) = (redeemed_as IS NULL))
    AND (provider_ref IS NULL OR redeemed_as IN ('balance', 'checkout'))
    AND (checkout_session_id IS NULL OR checkout_session_id ~ '^[A-Za-z0-9_]{1,200}$')
    AND (redeemed_as IS DISTINCT FROM 'checkout' OR provider_ref = checkout_session_id)
  );
--> statement-breakpoint
-- What 0073's trigger held, and, for the checkout:
-- - a checkout is set aside only on a credit that is unredeemed, has no open balance attempt, has
--   not lapsed and whose pass was neither refunded nor disputed, and only where none is set aside
--   already (one is cleared first, when a read shows it expired);
-- - a balance attempt never starts while a checkout holds the credit;
-- - a credit is redeemed as 'checkout' only for the checkout that holds it;
-- - once redeemed, the checkout it names stays.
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
     OR NEW.redeem_event_id IS DISTINCT FROM OLD.redeem_event_id
     OR NEW.checkout_session_id IS DISTINCT FROM OLD.checkout_session_id) THEN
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
    IF NEW.checkout_session_id IS NOT NULL THEN
      RAISE EXCEPTION 'a credit set aside for a checkout is not asked for on the balance';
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
  IF NEW.checkout_session_id IS NOT NULL
     AND NEW.checkout_session_id IS DISTINCT FROM OLD.checkout_session_id THEN
    IF OLD.checkout_session_id IS NOT NULL THEN
      RAISE EXCEPTION 'a credit set aside for one checkout is cleared before it is set aside for another';
    END IF;
    IF NEW.redeemed_at IS NOT NULL OR NEW.redeem_started_at IS NOT NULL THEN
      RAISE EXCEPTION 'only a credit that is unredeemed and not being asked for is set aside for a checkout';
    END IF;
    IF NEW.lapses_at <= now() OR EXISTS (
      SELECT 1 FROM passes p
      WHERE p.id = NEW.pass_id AND p.customer_id = NEW.customer_id
        AND (p.refund_case IS NOT NULL OR p.end_reason IN ('refunded', 'disputed')
          OR p.disputed_at IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'a credit that has lapsed or whose pass was refunded or disputed is not set aside';
    END IF;
  END IF;
  IF OLD.redeemed_at IS NULL AND NEW.redeemed_as = 'checkout'
     AND (OLD.checkout_session_id IS NULL
       OR NEW.checkout_session_id IS DISTINCT FROM OLD.checkout_session_id) THEN
    RAISE EXCEPTION 'a credit is redeemed at a checkout only by the checkout it is set aside for';
  END IF;
  RETURN NEW;
END
$$;
