-- The Buying Pass's free quarter and the plans it grants (docs/billing.md, "The free quarter with a
-- Buying Pass"): the values, links, rights and rules of what the generated 0058_plan_grants.sql
-- adds. Hand-written, as 0054_dealer_reply_asks_rights.sql is: drizzle-kit does not manage these.
--
-- Both tables are the owner's to write (src/billing/pass-credit.ts): a credit when its pass goes
-- live, a grant when a credit is redeemed on a free account. The run role may read its own, to know
-- the buyer's plan and what they may still redeem, and write none.
ALTER TABLE pass_credits ADD CONSTRAINT pass_credits_values_check
  CHECK (
    lapses_at > granted_at
    AND (redeemed_as IS NULL OR redeemed_as IN ('grant', 'balance'))
    AND ((redeemed_at IS NULL) = (redeemed_as IS NULL))
    AND (provider_ref IS NULL OR redeemed_as = 'balance')
  );
--> statement-breakpoint
-- The pass is paired with the customer id, as in 0001_row_security.sql: a plain foreign key would
-- take another customer's pass, since its check does not go through row security.
ALTER TABLE pass_credits ADD CONSTRAINT pass_credits_pass_id_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
-- A credit keeps whose it is, its pass and its dates, and once redeemed stays redeemed as it was.
CREATE FUNCTION pass_credits_keep() RETURNS trigger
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
     OR NEW.provider_ref IS DISTINCT FROM OLD.provider_ref) THEN
    RAISE EXCEPTION 'a redeemed credit stays as it was redeemed';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pass_credits_keep BEFORE UPDATE ON pass_credits
  FOR EACH ROW EXECUTE FUNCTION pass_credits_keep();
--> statement-breakpoint
-- A run may read the buyer's credits, all but the provider's id, and write none.
GRANT SELECT (id, customer_id, pass_id, granted_at, lapses_at, redeem_started_at, redeemed_at,
  redeemed_as, reminded_at, created_at) ON pass_credits TO ambaron_app;
--> statement-breakpoint
ALTER TABLE pass_credits ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pass_credits FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A grant is of a paid plan, and it ends after it starts.
ALTER TABLE plan_grants ADD CONSTRAINT plan_grants_values_check
  CHECK (
    plan IN ('owner_small', 'owner_household', 'fleet')
    AND ends_at > starts_at
  );
--> statement-breakpoint
-- Paired with the customer id, as the credit's pass is. It cascades, so a pass's rows that go take
-- its grant with them.
ALTER TABLE plan_grants ADD CONSTRAINT plan_grants_source_pass_id_same_customer
  FOREIGN KEY (customer_id, source_pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
-- A grant keeps whose it is, what it grants, where it came from and when it starts.
CREATE FUNCTION plan_grants_keep() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.plan IS DISTINCT FROM OLD.plan
     OR NEW.source_pass_id IS DISTINCT FROM OLD.source_pass_id
     OR NEW.starts_at IS DISTINCT FROM OLD.starts_at THEN
    RAISE EXCEPTION 'a grant keeps its customer, plan, pass and start';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER plan_grants_keep BEFORE UPDATE ON plan_grants
  FOR EACH ROW EXECUTE FUNCTION plan_grants_keep();
--> statement-breakpoint
-- A run may read the buyer's grants, for the plan it works under, and write none.
GRANT SELECT ON plan_grants TO ambaron_app;
--> statement-breakpoint
ALTER TABLE plan_grants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON plan_grants FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
