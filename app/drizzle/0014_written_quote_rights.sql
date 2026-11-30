-- Written quotes (docs/dealers.md, "The written quote"): the values, links, rights, policies
-- and triggers of dealer_quotes and dealer_quote_lines, which 0013_written_quotes.sql makes.
-- Hand-written, as 0001_row_security.sql is: drizzle-kit does not manage these. Everything
-- hand-written for written quotes is in this one file, so the generated one can be made again.
--
-- What a quote holds is code's alone: the lines read into cents by code, checkQuote's answer and
-- the facts it was held against. So the run role may read quotes and never write one: it has no
-- INSERT at all, and the one write is src/dealers/quote-store.ts, as the owner role, which works
-- the check out itself from the lines it is given. A run cannot store a quote whose check it
-- chose.
--
-- The fixed codes of a quote: checkQuote's problems (QuoteProblem in src/dealers/quotes.ts), the
-- facts' flags (QUOTE_FLAGS) and why the tax was not judged (TAX_REASONS, both in
-- src/dealers/quote-facts.ts). test/dealers-quote-store.test.ts holds these lists to the code's.
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_codes_check
  CHECK (
    problems <@ ARRAY['no_lines', 'too_many_lines', 'amount_not_real', 'wrong_sign',
      'label_not_clean', 'no_price', 'two_prices', 'no_tax_or_fee', 'no_total',
      'total_not_real', 'lines_do_not_sum']::text[]
    AND flags <@ ARRAY['tax_as_expected', 'tax_higher', 'tax_lower', 'dealer_fee_above_typical',
      'has_add_ons', 'price_above_listing', 'price_below_listing',
      'dealer_fee_above_listing']::text[]
  );
--> statement-breakpoint
-- The tax was judged, with both ends of the expected range, low first, and no reason; or it was
-- not, with a reason and neither end.
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_tax_check
  CHECK (
    (tax_reason IS NULL AND expected_tax_low_cents IS NOT NULL
      AND expected_tax_high_cents IS NOT NULL AND expected_tax_low_cents >= 0
      AND expected_tax_low_cents <= expected_tax_high_cents)
    OR (tax_reason IN ('not_florida', 'no_price', 'unknown_zip', 'no_single_rate', 'tax_only',
          'quote_not_itemised', 'no_listing', 'no_buyer_zip')
      AND expected_tax_low_cents IS NULL AND expected_tax_high_cents IS NULL)
  );
--> statement-breakpoint
-- What checkQuote can answer, and nothing it cannot: a total no larger than any line may be, a
-- quote that adds up is off by nothing, and an itemised one has a total above zero.
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_check_check
  CHECK (
    (stated_total_cents IS NULL OR abs(stated_total_cents) <= 100000000)
    AND (NOT sums OR (difference_cents IS NOT NULL AND difference_cents = 0))
    AND (NOT itemised OR (stated_total_cents IS NOT NULL AND stated_total_cents > 0))
    AND (attachment_ref IS NULL OR char_length(attachment_ref) <= 200)
  );
--> statement-breakpoint
ALTER TABLE dealer_quote_lines ADD CONSTRAINT dealer_quote_lines_values_check
  CHECK (
    kind IN ('price', 'dealer_fee', 'add_on', 'tax', 'state_fee', 'discount', 'trade_in', 'other')
    AND char_length(label) <= 80
    AND position >= 0 AND position < 60
    AND abs(cents) <= 100000000
  );
--> statement-breakpoint
-- Every link is paired with the customer id, as in 0001_row_security.sql: a plain foreign key
-- would take another customer's thread, email, car or quote, since its check does not go
-- through row security. A stored car's row is deleted when its time is up (docs/listings.md,
-- rule 4): the quote keeps everything else and its car becomes null.
CREATE UNIQUE INDEX dealer_emails_customer_and_id ON dealer_emails (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX dealer_quotes_customer_and_id ON dealer_quotes (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_email_id_same_customer
  FOREIGN KEY (customer_id, email_id) REFERENCES dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_listing_id_same_customer
  FOREIGN KEY (customer_id, listing_id) REFERENCES listings (customer_id, id)
  ON DELETE SET NULL (listing_id);
--> statement-breakpoint
ALTER TABLE dealer_quote_lines ADD CONSTRAINT dealer_quote_lines_quote_id_same_customer
  FOREIGN KEY (customer_id, quote_id) REFERENCES dealer_quotes (customer_id, id);
--> statement-breakpoint
-- A quote rests on an inbound email of its own thread, and an attachment it was read from is
-- one that email lists, whoever writes it. The paired keys hold the buyer; this holds the
-- direction, the thread and the attachment.
CREATE FUNCTION dealer_quotes_rest_on_email() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
       SELECT FROM dealer_emails e
        WHERE e.id = NEW.email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in'
          AND (NEW.attachment_ref IS NULL
            OR EXISTS (SELECT FROM jsonb_array_elements(e.attachments) a
                        WHERE a ->> 'ref' = NEW.attachment_ref))) THEN
    RAISE EXCEPTION 'a quote rests on an inbound email of its thread, and on one of its attachments';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_quotes_rest_on_email BEFORE INSERT ON dealer_quotes
  FOR EACH ROW EXECUTE FUNCTION dealer_quotes_rest_on_email();
--> statement-breakpoint
-- A quote is never changed, by any role. The one change allowed is the one the database makes
-- itself when the stored car's row is deleted: its car becomes null and nothing else moves. A
-- line is never changed at all.
CREATE FUNCTION dealer_quotes_never_changed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  -- Asked of the quotes' table alone: a line has no car to lose.
  IF TG_TABLE_NAME = 'dealer_quotes' THEN
    IF (to_jsonb(NEW) ->> 'listing_id') IS NULL
       AND (to_jsonb(NEW) - 'listing_id') = (to_jsonb(OLD) - 'listing_id') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'a written quote is never changed: a corrected one is a new quote';
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_quotes_never_changed BEFORE UPDATE ON dealer_quotes
  FOR EACH ROW EXECUTE FUNCTION dealer_quotes_never_changed();
--> statement-breakpoint
CREATE TRIGGER dealer_quote_lines_never_changed BEFORE UPDATE ON dealer_quote_lines
  FOR EACH ROW EXECUTE FUNCTION dealer_quotes_never_changed();
--> statement-breakpoint
-- The database alone gives a quote its place in the order, as dealer_emails.seq is held in
-- 0012_dealer_channel_rights.sql, but for every role, the owner too: a row whose seq is not the
-- number the sequence has just given this session is refused whoever writes it, so the check
-- fails closed. seq is unique, so the same number twice is refused as well.
--
-- currval needs a right on the sequence, which the run role has on none (AGENTS.md, rule 15), so
-- the function runs with its owner's rights, the user that migrates, who owns the sequence
-- (SECURITY DEFINER, every name it uses qualified, and a search_path of pg_catalog and then
-- pg_temp alone, so that no schema a run may write to is searched and pg_temp is not searched
-- first). It does one thing with those rights: compare the row's seq with currval, this
-- session's own last number from the sequence. EXECUTE is taken from PUBLIC: a trigger's
-- function is not checked for EXECUTE when it fires, and nobody needs to call it.
CREATE FUNCTION dealer_quotes_seq_given() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NEW.seq IS DISTINCT FROM pg_catalog.currval('public.dealer_quotes_seq_seq'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'a quote''s place in the order is the database''s to give';
  END IF;
  RETURN NEW;
EXCEPTION WHEN object_not_in_prerequisite_state THEN
  -- currval before any nextval in this session: the number was not the sequence's.
  RAISE EXCEPTION 'a quote''s place in the order is the database''s to give';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dealer_quotes_seq_given() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER dealer_quotes_seq_given BEFORE INSERT ON dealer_quotes
  FOR EACH ROW EXECUTE FUNCTION dealer_quotes_seq_given();
--> statement-breakpoint
-- A run may read the buyer's quotes and their lines, and write neither.
GRANT SELECT ON dealer_quotes TO ambaron_app;
--> statement-breakpoint
GRANT SELECT ON dealer_quote_lines TO ambaron_app;
--> statement-breakpoint
ALTER TABLE dealer_quotes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_quotes FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
ALTER TABLE dealer_quote_lines ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_quote_lines FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
