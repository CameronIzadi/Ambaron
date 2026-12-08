-- Step 4: owner alerts (docs/owner-alerts.md): the links, values, rights and policies of what the
-- generated 0086_vehicle_alerts migration adds. Hand-written, as 0001_row_security.sql is:
-- drizzle-kit does not manage these.
--
-- Every row names a customer and one of their saved vehicles, and the link to the vehicle is the
-- pair, so no row can point at another customer's vehicle. A vehicle removed takes its alerts'
-- rows with it (ON DELETE CASCADE): the run role, which may delete its own household_cars rows,
-- needs no right on these tables for that, as a foreign key's action is not the run's own query.
CREATE UNIQUE INDEX household_cars_customer_and_id ON household_cars (customer_id, id);
--> statement-breakpoint
ALTER TABLE vehicle_renewals ADD CONSTRAINT vehicle_renewals_car_same_customer
  FOREIGN KEY (customer_id, car_id) REFERENCES household_cars (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE vehicle_watch ADD CONSTRAINT vehicle_watch_car_same_customer
  FOREIGN KEY (customer_id, car_id) REFERENCES household_cars (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE vehicle_recall_campaigns ADD CONSTRAINT vehicle_recall_campaigns_car_same_customer
  FOREIGN KEY (customer_id, car_id) REFERENCES household_cars (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
-- A ZIP code is five digits, set with its time and cleared with it.
ALTER TABLE vehicle_alert_prefs ADD CONSTRAINT vehicle_alert_prefs_values_check
  CHECK (
    (postal_code IS NULL OR postal_code ~ '^[0-9]{5}$')
    AND ((postal_code IS NULL) = (postal_set_at IS NULL))
  );
--> statement-breakpoint
-- A renewal is one of two kinds, its key is code's (40 hexadecimal characters), and a step told
-- is a day count of VEHICLE_RENEWAL_DAYS's range, set with its time.
ALTER TABLE vehicle_renewals ADD CONSTRAINT vehicle_renewals_values_check
  CHECK (
    kind IN ('registration', 'insurance')
    AND (set_key IS NULL OR set_key ~ '^[0-9a-f]{40}$')
    AND (told_days IS NULL OR told_days BETWEEN 0 AND 365)
    AND ((told_days IS NULL) = (told_at IS NULL))
  );
--> statement-breakpoint
-- The figure told last is whole or absent: a median, its count, where and when, together.
ALTER TABLE vehicle_watch ADD CONSTRAINT vehicle_watch_values_check
  CHECK (
    (recalls_listed IS NULL OR recalls_listed >= 0)
    AND (recalls_listed IS NULL OR recalls_matched IS TRUE)
    AND num_nulls(value_median, value_count, value_postal, value_radius, value_at) IN (0, 5)
    AND (value_median IS NULL OR value_median BETWEEN 1 AND 10000000)
    AND (value_count IS NULL OR value_count >= 1)
    AND (value_postal IS NULL OR value_postal ~ '^[0-9]{5}$')
    AND (value_radius IS NULL OR value_radius BETWEEN 1 AND 500)
  );
--> statement-breakpoint
-- A campaign number of the desk's strict form, a vehicle campaign's (V as the third character),
-- and a news state of the four, told exactly when it has a time told.
ALTER TABLE vehicle_recall_campaigns ADD CONSTRAINT vehicle_recall_campaigns_values_check
  CHECK (
    campaign ~ '^[0-9]{2}V[0-9]{6}$'
    AND news IN ('baseline', 'pending', 'told', 'dropped')
    AND ((news = 'told') = (told_at IS NOT NULL))
  );
--> statement-breakpoint
-- The Vehicles view sets and clears the ZIP code in the customer's scope. Only the owner stops
-- the emails (an email's stop link), so a run can never turn them back on: the run role may
-- update the ZIP code alone, and the trigger below refuses a row it adds with the stop set.
GRANT SELECT, INSERT ON vehicle_alert_prefs TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (postal_code, postal_set_at) ON vehicle_alert_prefs TO ambaron_app;
--> statement-breakpoint
-- A renewal date is set by the owner of the vehicle, on the website or by their own text, as a
-- delete and an insert: the run role reads, adds and removes, and never writes what was told
-- (no UPDATE, and the trigger below refuses a row it adds with a step told).
GRANT SELECT, INSERT, DELETE ON vehicle_renewals TO ambaron_app;
--> statement-breakpoint
-- What only the owner writes, refused in a row the run role adds. A column grant cannot say it:
-- the database handle names every column of an insert, the unset ones as DEFAULT.
CREATE FUNCTION vehicle_alert_prefs_run_inserts() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND NEW.mail_off_at IS NOT NULL THEN
    RAISE EXCEPTION 'a run does not stop vehicle alert emails';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER vehicle_alert_prefs_run_inserts BEFORE INSERT ON vehicle_alert_prefs
  FOR EACH ROW EXECUTE FUNCTION vehicle_alert_prefs_run_inserts();
--> statement-breakpoint
CREATE FUNCTION vehicle_renewals_run_inserts() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND (NEW.told_days IS NOT NULL OR NEW.told_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a run does not record a renewal reminder';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER vehicle_renewals_run_inserts BEFORE INSERT ON vehicle_renewals
  FOR EACH ROW EXECUTE FUNCTION vehicle_renewals_run_inserts();
--> statement-breakpoint
-- What the lookups found and what was told are housekeeping's alone; the run role reads them.
GRANT SELECT ON vehicle_watch TO ambaron_app;
--> statement-breakpoint
GRANT SELECT ON vehicle_recall_campaigns TO ambaron_app;
--> statement-breakpoint
ALTER TABLE vehicle_alert_prefs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON vehicle_alert_prefs FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE vehicle_renewals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON vehicle_renewals FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE vehicle_watch ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON vehicle_watch FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE vehicle_recall_campaigns ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON vehicle_recall_campaigns FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
