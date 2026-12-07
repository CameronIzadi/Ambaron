-- The plans of 6 December 2026 (docs/billing.md, "Plans"): Plus is retired, and a customer's plan
-- is free, the owner plan for fewer cars or for more, or the fleet plan. Hand-written, as
-- 0001_row_security.sql is: drizzle-kit does not manage a CHECK or a rename.
--
-- No buyer has ever paid for Plus (nothing is hosted), so a row that still says plus is moved to
-- free and nothing else is kept of it. The CHECK is dropped first, so the update is not refused by
-- the old one, and put back with the four words.
--
-- The two columns of the last checkout are renamed, not added beside the old ones. The rule for a
-- rename (AGENTS.md, "Schema change") is that the server still running during a deploy must not
-- read the old name: nothing is deployed, so there is no such server, and this migration is not
-- written for an overlap (docs/deploy.md says the same of 0049 to 0052).
ALTER TABLE customers DROP CONSTRAINT customers_plan_check;
--> statement-breakpoint
UPDATE customers SET plan = 'free' WHERE plan = 'plus';
--> statement-breakpoint
ALTER TABLE customers ADD CONSTRAINT customers_plan_check
  CHECK (plan IN ('free', 'owner_small', 'owner_household', 'fleet'));
--> statement-breakpoint
ALTER TABLE billing_accounts RENAME COLUMN plus_checkout_id TO plan_checkout_id;
--> statement-breakpoint
ALTER TABLE billing_accounts RENAME COLUMN plus_checkout_expires_at TO plan_checkout_expires_at;
--> statement-breakpoint
-- The price the last checkout was made for: a checkout for another plan or term is not the one to
-- answer again, so the open one is expired first (src/billing/service.ts, planCheckoutFor).
ALTER TABLE billing_accounts ADD COLUMN plan_checkout_price text;
--> statement-breakpoint
-- How often the paid subscription is billed, read from its item's price with the rest of the
-- provider's answer: the account page names the term beside the plan.
ALTER TABLE billing_accounts ADD COLUMN plan_term text;
--> statement-breakpoint
ALTER TABLE billing_accounts ADD CONSTRAINT billing_accounts_plan_term_check
  CHECK (plan_term IS NULL OR plan_term IN ('quarter', 'year'));
