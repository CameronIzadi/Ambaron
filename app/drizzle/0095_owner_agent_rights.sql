-- Step 4: owner agent (docs/owner-agent.md): the links, values, rights and policies of what the
-- generated 0094_owner_agent migration adds. Hand-written, as 0001_row_security.sql is:
-- drizzle-kit does not manage these.
--
-- Every link to a saved vehicle or a shop search is the pair with the customer id, so no row can
-- point at another customer's. A vehicle removed takes its choice row with it (ON DELETE
-- CASCADE): the run role, which may delete its own household_cars rows, needs no right here for
-- that, as a foreign key's action is not the run's own query. A shop search is deleted only with
-- its customer, in DELETION_ORDER, after these rows.
ALTER TABLE covered_cars ADD CONSTRAINT covered_cars_car_same_customer
  FOREIGN KEY (customer_id, car_id) REFERENCES household_cars (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE shop_estimates ADD CONSTRAINT shop_estimates_search_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES shop_searches (customer_id, id);
--> statement-breakpoint
ALTER TABLE owner_savings ADD CONSTRAINT owner_savings_search_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES shop_searches (customer_id, id);
--> statement-breakpoint
-- A place in the owner's order is small and not negative.
ALTER TABLE covered_cars ADD CONSTRAINT covered_cars_values_check
  CHECK (position BETWEEN 0 AND 99);
--> statement-breakpoint
-- An estimate is a whole amount of cents a repair can cost, under a key of code's (40
-- hexadecimal characters).
ALTER TABLE shop_estimates ADD CONSTRAINT shop_estimates_values_check
  CHECK (amount_cents BETWEEN 1 AND 10000000 AND said_key ~ '^[0-9a-f]{40}$');
--> statement-breakpoint
-- A saving is of the one kind, and is the baseline less what the shop quoted, above nothing.
ALTER TABLE owner_savings ADD CONSTRAINT owner_savings_values_check
  CHECK (
    kind = 'shop_quote'
    AND baseline_cents BETWEEN 1 AND 10000000
    AND paid_cents BETWEEN 1 AND 10000000
    AND saved_cents = baseline_cents - paid_cents
    AND saved_cents > 0
  );
--> statement-breakpoint
-- A booking time is the owner's own words, short, and only on an ask to book.
ALTER TABLE shop_call_asks ADD CONSTRAINT shop_call_asks_book_when_check
  CHECK (
    book_when IS NULL
    OR (purpose = 'book' AND char_length(book_when) BETWEEN 1 AND 60)
  );
--> statement-breakpoint
-- The owner chooses the covered vehicles on the Vehicles view, in their own scope, as a delete
-- and an insert; code allows a change once every CARS_COVER_CHANGE_DAYS under the customer's lock.
GRANT SELECT, INSERT, DELETE ON covered_cars TO ambaron_app;
--> statement-breakpoint
-- The owner's own estimate is added by a run of their own text and never changed: a newer row
-- counts.
GRANT SELECT, INSERT ON shop_estimates TO ambaron_app;
--> statement-breakpoint
-- A saving is written by owner-role code alone, in the transaction that records a booking.
GRANT SELECT ON owner_savings TO ambaron_app;
--> statement-breakpoint
ALTER TABLE covered_cars ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON covered_cars FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE shop_estimates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON shop_estimates FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE owner_savings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON owner_savings FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
