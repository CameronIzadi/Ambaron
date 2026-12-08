-- Repair shops and calls to them (docs/shops.md): the values, rights and policies of what
-- 0089_shops.sql adds. Hand-written, as 0001_row_security.sql is: drizzle-kit does not manage
-- these. Every write to these tables is owner-role code in src/shops/store.ts.
--
-- shops is Ambaron's own list, the same for every customer, as dealers is: no customer id, and
-- nothing of a person, only a business's name, address, number, site, hours and what calls to it
-- came to. A shop's "do not call" and a wrong number hold for every customer, so they cannot be
-- kept per customer.
ALTER TABLE shops ADD CONSTRAINT shops_values_check
  CHECK (
    char_length(name) BETWEEN 1 AND 120 AND name !~ '[[:cntrl:]]'
    AND (street IS NULL OR (char_length(street) BETWEEN 1 AND 160 AND street !~ '[[:cntrl:]]'))
    AND (city IS NULL OR (char_length(city) BETWEEN 1 AND 80 AND city !~ '[[:cntrl:]]'))
    AND (zip IS NULL OR zip ~ '^[0-9]{5}$')
    AND phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'
    AND (website IS NULL OR (char_length(website) <= 500 AND website LIKE 'https://%'))
    AND (source_url IS NULL OR (char_length(source_url) <= 500 AND source_url LIKE 'https://%'))
    AND kind IN ('independent', 'chain', 'dealer', 'unknown')
    AND site_state IN ('confirmed', 'not_on_site', 'refused', 'unreadable', 'no_site',
                       'not_checked')
    AND (site_state <> 'confirmed' OR phone_confirmed_at IS NOT NULL)
    AND hours_source IN ('page', 'default')
    AND jsonb_typeof(hours) = 'array' AND jsonb_array_length(hours) = 7
    AND char_length(time_zone) BETWEEN 1 AND 64
    AND calls_count >= 0
    AND (last_outcome IS NULL OR char_length(last_outcome) <= 40)
  );
--> statement-breakpoint
ALTER TABLE shops ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY shared_read ON shops FOR SELECT TO ambaron_app USING (true);
--> statement-breakpoint
-- What a customer's run may read of a shop: what its cards and its question show, and whether it
-- may be called (id, name, street, city, zip, phone, phone_confirmed_at, phone_bad_at,
-- website, source_url, kind, hours, hours_source, time_zone, asked_not_to_call_at, closed_at).
-- Not checked_at, site_state, calls_count, last_outcome or their times: those say what calls for
-- other customers came to, and when.
GRANT SELECT (id, name, street, city, zip, phone, phone_confirmed_at, phone_bad_at, website,
  source_url, kind, hours, hours_source, time_zone, asked_not_to_call_at, closed_at) ON shops TO ambaron_app;
--> statement-breakpoint
-- The day's record of what searches cost: no customer, no shop, only when and how much. Closed:
-- row security on, no policy and no grant, so only the owner reads or writes it.
ALTER TABLE shop_lookups ADD CONSTRAINT shop_lookups_values_check
  CHECK (state IN ('asking', 'ok', 'failed') AND (cost_micros IS NULL OR cost_micros >= 0));
--> statement-breakpoint
ALTER TABLE shop_lookups ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON shop_lookups FROM ambaron_app;
--> statement-breakpoint
-- A customer's searches, questions and calls: their own, read by their runs and written only by
-- the owner (a run never writes a call, an approval or a search's results).
ALTER TABLE shop_searches ADD CONSTRAINT shop_searches_values_check
  CHECK (
    state IN ('asking', 'done', 'failed')
    AND char_length(search_key) = 40
    AND model_year BETWEEN 1900 AND 2100
    AND char_length(make) BETWEEN 1 AND 60 AND make !~ '[[:cntrl:]]'
    AND char_length(model) BETWEEN 1 AND 60 AND model !~ '[[:cntrl:]]'
    AND ("trim" IS NULL OR (char_length("trim") BETWEEN 1 AND 60 AND "trim" !~ '[[:cntrl:]]'))
    AND char_length(job) BETWEEN 1 AND 120 AND job !~ '[[:cntrl:]]'
    AND zip ~ '^[0-9]{5}$'
    AND jsonb_typeof(shown) = 'array'
    AND (cost_micros IS NULL OR cost_micros >= 0)
    AND (failure IS NULL OR char_length(failure) <= 200)
    AND (state = 'asking' OR settled_at IS NOT NULL)
  );
--> statement-breakpoint
CREATE UNIQUE INDEX shop_searches_customer_and_id ON shop_searches (customer_id, id);
--> statement-breakpoint
GRANT SELECT ON shop_searches TO ambaron_app;
--> statement-breakpoint
ALTER TABLE shop_searches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON shop_searches FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE shop_call_asks ADD CONSTRAINT shop_call_asks_values_check
  CHECK (
    state IN ('waiting', 'yes', 'no', 'lapsed', 'void')
    AND purpose IN ('quote', 'book', 'confirm_open')
    AND char_length(ask_key) = 40
    AND cardinality(shop_ids) BETWEEN 1 AND 5
    AND char_length(digest) = 64
    AND (first_name IS NULL OR (char_length(first_name) BETWEEN 1 AND 40
                                AND first_name !~ '[[:cntrl:]]'))
    AND (state = 'waiting' OR settled_at IS NOT NULL)
    AND (state NOT IN ('yes', 'no') OR answer_event_id IS NOT NULL)
  );
--> statement-breakpoint
CREATE UNIQUE INDEX shop_call_asks_customer_and_id ON shop_call_asks (customer_id, id);
--> statement-breakpoint
ALTER TABLE shop_call_asks ADD CONSTRAINT shop_call_asks_search_id_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES shop_searches (customer_id, id);
--> statement-breakpoint
ALTER TABLE shop_call_asks ADD CONSTRAINT shop_call_asks_question_action_id_same_customer
  FOREIGN KEY (customer_id, question_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE shop_call_asks ADD CONSTRAINT shop_call_asks_conversation_id_same_customer
  FOREIGN KEY (customer_id, conversation_id) REFERENCES conversations (customer_id, id);
--> statement-breakpoint
GRANT SELECT ON shop_call_asks TO ambaron_app;
--> statement-breakpoint
ALTER TABLE shop_call_asks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON shop_call_asks FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A call's outcome is final once stored: no role but a superuser can change it afterwards, the
-- owner included, so a repeat of record() can never overwrite what a shop said.
ALTER TABLE shop_calls ADD CONSTRAINT shop_calls_values_check
  CHECK (
    state IN ('approved', 'placing', 'placed', 'refused', 'done')
    AND purpose IN ('quote', 'book', 'confirm_open')
    AND char_length(origin) BETWEEN 1 AND 40 AND origin ~ '^[a-z_]+$'
    AND (origin_ref IS NULL OR char_length(origin_ref) BETWEEN 1 AND 100)
    AND (origin <> 'text' OR ask_id IS NOT NULL)
    AND phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'
    AND char_length(job) BETWEEN 1 AND 120 AND job !~ '[[:cntrl:]]'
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
--> statement-breakpoint
ALTER TABLE shop_calls ADD CONSTRAINT shop_calls_ask_id_same_customer
  FOREIGN KEY (customer_id, ask_id) REFERENCES shop_call_asks (customer_id, id);
--> statement-breakpoint
ALTER TABLE shop_calls ADD CONSTRAINT shop_calls_told_action_id_same_customer
  FOREIGN KEY (customer_id, told_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
GRANT SELECT ON shop_calls TO ambaron_app;
--> statement-breakpoint
ALTER TABLE shop_calls ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON shop_calls FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
CREATE FUNCTION shop_calls_outcome_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.outcome_kind IS NOT NULL AND (NEW.outcome_kind IS DISTINCT FROM OLD.outcome_kind
      OR NEW.outcome IS DISTINCT FROM OLD.outcome OR NEW.outcome_at IS DISTINCT FROM OLD.outcome_at) THEN
    RAISE EXCEPTION 'a call''s outcome is final once stored';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER shop_calls_outcome_final BEFORE UPDATE ON shop_calls
  FOR EACH ROW EXECUTE FUNCTION shop_calls_outcome_final();
