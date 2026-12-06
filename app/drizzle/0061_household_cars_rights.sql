-- The cars a household keeps (docs/vehicles.md): the values, rights and policy of what the
-- generated household_cars migration adds. Hand-written, as 0001_row_security.sql is: drizzle-kit
-- does not manage these.
--
-- A car is the customer's own, written by code under the customer's lock in their scope
-- (src/vehicles/cars.ts), from the website's cars page or a payer's text. Its facts come from the
-- decoder or from the customer's own words, and never change once stored: the run role may read,
-- add and remove a row of its own customer's and has no UPDATE, so a car is changed by removing it
-- and adding it again, and no later write can put a model's words into a decoded car's facts.
--
-- A VIN is 17 characters of the letters and digits 49 CFR 565.13 allows (no I, O or Q), in upper
-- case. A car added by its VIN carries its decode's codes and time; a typed car carries no VIN,
-- no code, no time and none of the three facts only a decoder gives. Every text is bounded and
-- holds no control character.
ALTER TABLE household_cars ADD CONSTRAINT household_cars_values_check
  CHECK (
    (vin IS NULL OR vin ~ '^[A-HJ-NPR-Z0-9]{17}$')
    AND model_year BETWEEN 1900 AND 2100
    AND char_length(make) BETWEEN 1 AND 60 AND make !~ '[[:cntrl:]]'
    AND char_length(model) BETWEEN 1 AND 60 AND model !~ '[[:cntrl:]]'
    AND ("trim" IS NULL OR (char_length("trim") BETWEEN 1 AND 60 AND "trim" !~ '[[:cntrl:]]'))
    AND (body_class IS NULL
         OR (char_length(body_class) BETWEEN 1 AND 100 AND body_class !~ '[[:cntrl:]]'))
    AND (fuel IS NULL OR (char_length(fuel) BETWEEN 1 AND 60 AND fuel !~ '[[:cntrl:]]'))
    AND (decode_codes IS NULL OR decode_codes ~ '^[0-9]{1,4}(,[0-9]{1,4}){0,9}$')
    AND entered IN ('vin', 'typed')
    AND (entered <> 'vin'
         OR (vin IS NOT NULL AND decode_codes IS NOT NULL AND decoded_at IS NOT NULL))
    AND (entered <> 'typed'
         OR (vin IS NULL AND decode_codes IS NULL AND decoded_at IS NULL
             AND "trim" IS NULL AND body_class IS NULL AND fuel IS NULL))
  );
--> statement-breakpoint
-- A run reads, adds and removes its own customer's cars, and changes none.
GRANT SELECT, INSERT, DELETE ON household_cars TO ambaron_app;
--> statement-breakpoint
ALTER TABLE household_cars ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON household_cars FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
