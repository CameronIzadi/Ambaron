-- The reach shown before paying, and the record of who asked (docs/pass.md, "The reach shown
-- before paying" and "Who asked, and the waitlist by state"). Hand-written, as
-- 0001_row_security.sql is: every line here that drizzle-kit does not manage. The table and the
-- column themselves are in the reach's generated migration (pass_reach.sql).
--
-- - pass_asks is a buyer's own: row security, its search paired with the customer id, and a run
--   may read its buyer's row and write nothing. Owner-role code writes it (src/billing/pass-asks.ts).
--   It hangs off customers with ON DELETE CASCADE (the generated migration's key), so a buyer's
--   row goes with the deletion of their customers row.
-- - dealers.site_claimed_until is the lease a reach takes on reading a dealer's site. The run
--   role is given no right on it: the column grant of the dealer list's rights migration names the
--   columns a run may read, and this is not among them.

ALTER TABLE pass_asks ADD CONSTRAINT pass_asks_check
  CHECK (outcome IN ('not_on_sale', 'not_in_state', 'too_few_dealers', 'offered')
    AND zip ~ '^[0-9]{5}$'
    AND (state IS NULL OR state ~ '^[A-Z]{2}$')
    AND char_length(last_ask_key) BETWEEN 1 AND 200
    AND asks >= 1
    AND last_asked_at >= first_asked_at
    -- The reach's numbers are all there or none, and add up.
    AND ((reach_at IS NULL) = (dealers_with_car IS NULL))
    AND ((reach_at IS NULL) = (dealers_looked IS NULL))
    AND ((reach_at IS NULL) = (reachable IS NULL))
    AND ((reach_at IS NULL) = (by_agreed IS NULL))
    AND ((reach_at IS NULL) = (by_published IS NULL))
    AND ((reach_at IS NULL) = (not_reachable IS NULL))
    AND ((reach_at IS NULL) = (said_no IS NULL))
    AND ((reach_at IS NULL) = (not_known IS NULL))
    AND (reach_at IS NULL OR (
      dealers_looked BETWEEN 0 AND dealers_with_car
      AND reachable = by_agreed + by_published
      AND by_agreed >= 0 AND by_published >= 0 AND not_reachable >= 0 AND said_no >= 0
      AND not_known >= 0
      AND reachable + not_reachable + said_no + not_known = dealers_looked))
    -- A reach is worked out only for a Florida buyer whose ask got as far as it.
    AND (reach_at IS NULL OR outcome IN ('too_few_dealers', 'offered'))
    AND (outcome NOT IN ('too_few_dealers', 'offered') OR reach_at IS NOT NULL));
--> statement-breakpoint
ALTER TABLE pass_asks ADD CONSTRAINT pass_asks_search_id_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES searches (customer_id, id)
  ON DELETE SET NULL (search_id);
--> statement-breakpoint
GRANT SELECT ON pass_asks TO ambaron_app;
--> statement-breakpoint
ALTER TABLE pass_asks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pass_asks FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
