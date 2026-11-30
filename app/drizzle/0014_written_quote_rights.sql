-- Written quotes (docs/dealers.md, "The written quote"): the values, links, rights, policies
-- and triggers of dealer_quotes and dealer_quote_lines, which the generated written_quotes
-- migration makes. Hand-written, as 0001_row_security.sql is: drizzle-kit does not manage these.
-- Everything hand-written for written quotes is in this one file, so the generated one can be
-- made again.
--
-- What a quote holds is code's alone: the lines read into cents by code, checkQuote's answer, what
-- code established about the source and the facts it was held against. So the run role may read
-- quotes and never write one: it has no INSERT at all, and the one write is
-- src/dealers/quote-store.ts, as the owner role, which works all of it out itself from the lines
-- it is given. A run cannot store a quote whose check it chose. And once stored, a quote is sealed
-- for every role, the owner too.
--
-- The fixed codes of a quote: checkQuote's problems (QuoteProblem in src/dealers/quotes.ts), the
-- facts' flags (QUOTE_FLAGS) and why the tax was not judged (TAX_REASONS, both in
-- src/dealers/quote-facts.ts). test/dealers-quote-store.test.ts holds these lists to the code's.
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_codes_check
  CHECK (
    problems <@ ARRAY['no_lines', 'too_many_lines', 'amount_not_real', 'wrong_sign',
      'label_not_clean', 'no_price', 'two_prices', 'no_tax_or_fee', 'no_total',
      'total_not_real', 'lines_do_not_sum']::text[]
    AND flags <@ ARRAY['tax_as_expected', 'tax_within_range', 'tax_higher', 'tax_lower',
      'dealer_fee_above_typical', 'has_add_ons', 'price_above_listing', 'price_below_listing',
      'dealer_fee_above_listing', 'sign_assumed']::text[]
    AND source_check IS NOT NULL
    AND source_check IN ('amounts_in_text', 'not_checked')
  );
--> statement-breakpoint
-- The tax was judged, with both ends of the expected range, low first, and no reason; or it was
-- not, with a reason and neither end. Each branch says IS NOT NULL outright: a CHECK passes on a
-- NULL, so a null reason with null ends must fail both branches to be refused.
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_tax_check
  CHECK (
    (tax_reason IS NULL AND expected_tax_low_cents IS NOT NULL
      AND expected_tax_high_cents IS NOT NULL AND expected_tax_low_cents >= 0
      AND expected_tax_low_cents <= expected_tax_high_cents)
    OR (tax_reason IS NOT NULL
      AND tax_reason IN ('not_florida', 'no_price', 'unknown_zip', 'no_single_rate', 'tax_only',
          'quote_not_itemised', 'no_tax_line', 'no_listing', 'no_buyer_zip',
          'unclassified_charges')
      AND expected_tax_low_cents IS NULL AND expected_tax_high_cents IS NULL)
  );
--> statement-breakpoint
-- What checkQuote can answer, and nothing it cannot: a total no larger than any line may be, a
-- quote that adds up is off by nothing, an itemised one has a total above zero, a line count
-- that fits a quote, and a reading that replaces another is not itself.
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_check_check
  CHECK (
    (stated_total_cents IS NULL OR abs(stated_total_cents) <= 100000000)
    AND (NOT sums OR (difference_cents IS NOT NULL AND difference_cents = 0))
    AND (NOT itemised OR (stated_total_cents IS NOT NULL AND stated_total_cents > 0))
    AND (attachment_ref IS NULL OR char_length(attachment_ref) <= 200)
    AND line_count >= 0 AND line_count <= 60
    AND (supersedes_id IS NULL OR supersedes_id <> id)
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
ALTER TABLE dealer_quotes ADD CONSTRAINT dealer_quotes_supersedes_id_same_customer
  FOREIGN KEY (customer_id, supersedes_id) REFERENCES dealer_quotes (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_quote_lines ADD CONSTRAINT dealer_quote_lines_quote_id_same_customer
  FOREIGN KEY (customer_id, quote_id) REFERENCES dealer_quotes (customer_id, id);
--> statement-breakpoint
-- One first reading for one source (an email's own words, or one of its attachments), and at
-- most one reading that replaces it: a source is read at most twice.
CREATE UNIQUE INDEX dealer_quotes_one_first_reading
  ON dealer_quotes (email_id, coalesce(attachment_ref, '')) WHERE supersedes_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX dealer_quotes_one_replacement ON dealer_quotes (supersedes_id);
--> statement-breakpoint
-- A quote rests on an inbound email of its own thread, from the dealership, and on an attachment
-- that email lists, whoever writes it. From the dealership: the thread's own address of the
-- dealer or another on its domain, and authenticated by the stored verdicts (DMARC passed, or,
-- where DMARC was not reported, SPF or DKIM passed), the rule isDealershipSender in
-- src/dealers/sender.ts holds code to. A reading that replaces another names a first reading of
-- the same source.
CREATE FUNCTION dealer_quotes_rest_on_email() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
       SELECT FROM dealer_emails e JOIN dealer_threads t
           ON t.id = e.thread_id AND t.customer_id = e.customer_id
        WHERE e.id = NEW.email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in'
          AND (NEW.attachment_ref IS NULL
            OR EXISTS (SELECT FROM jsonb_array_elements(e.attachments) a
                        WHERE a ->> 'ref' = NEW.attachment_ref))) THEN
    RAISE EXCEPTION 'a quote rests on an inbound email of its thread, and on one of its attachments';
  END IF;
  IF NOT EXISTS (
       SELECT FROM dealer_emails e JOIN dealer_threads t
           ON t.id = e.thread_id AND t.customer_id = e.customer_id
        WHERE e.id = NEW.email_id
          AND (lower(e.from_address) = t.their_address
            OR split_part(lower(e.from_address), '@', 2) = split_part(t.their_address, '@', 2))
          AND (e.verdicts ->> 'dmarc' = 'pass'
            OR (e.verdicts ->> 'dmarc' = 'unknown'
              AND (e.verdicts ->> 'spf' = 'pass' OR e.verdicts ->> 'dkim' = 'pass')))) THEN
    RAISE EXCEPTION 'a quote is taken only from the dealership''s own authenticated email';
  END IF;
  IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM dealer_quotes q
        WHERE q.id = NEW.supersedes_id AND q.customer_id = NEW.customer_id
          AND q.email_id = NEW.email_id AND q.supersedes_id IS NULL
          AND q.attachment_ref IS NOT DISTINCT FROM NEW.attachment_ref) THEN
    RAISE EXCEPTION 'a reading replaces only the first reading of its own source';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_quotes_rest_on_email BEFORE INSERT ON dealer_quotes
  FOR EACH ROW EXECUTE FUNCTION dealer_quotes_rest_on_email();
--> statement-breakpoint
-- A stored quote is sealed, for every role, the owner too: no quote is changed or deleted, and
-- no line is changed, deleted or added after the quote's own transaction. The one change ever
-- allowed is the database's own: when the stored car's row is deleted, the paired key sets the
-- quote's car to null. That change is told apart from a plain update by three things together:
-- it comes from inside another trigger (the key's own action, so pg_trigger_depth is above 1), it
-- changes the car to null and nothing else, and the car's row is gone.
CREATE FUNCTION dealer_quotes_sealed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
     AND OLD.listing_id IS NOT NULL AND NEW.listing_id IS NULL
     AND (to_jsonb(NEW) - 'listing_id') = (to_jsonb(OLD) - 'listing_id')
     AND NOT EXISTS (SELECT FROM listings l WHERE l.id = OLD.listing_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a written quote is sealed: a dealer''s next quote is a new one';
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_quotes_sealed BEFORE UPDATE OR DELETE ON dealer_quotes
  FOR EACH ROW EXECUTE FUNCTION dealer_quotes_sealed();
--> statement-breakpoint
CREATE FUNCTION dealer_quote_lines_sealed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'a written quote is sealed: its lines are never changed';
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_quote_lines_sealed BEFORE UPDATE OR DELETE ON dealer_quote_lines
  FOR EACH ROW EXECUTE FUNCTION dealer_quote_lines_sealed();
--> statement-breakpoint
-- A quote's lines are all inserted in the quote's own transaction, and never after. The quote
-- stores how many it has; at the commit of any transaction that inserted the quote or one of its
-- lines, the lines must number exactly that, so a line added later, in any transaction, is
-- refused when that transaction commits. A deferred count was chosen over a seal column the
-- insert sets last: setting a seal is an update, and every update of a quote is refused.
CREATE FUNCTION dealer_quote_lines_counted() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  -- Read through to_jsonb: the two tables' rows have different columns, and a field one lacks
  -- may not be named.
  counted uuid := (CASE WHEN TG_TABLE_NAME = 'dealer_quotes' THEN to_jsonb(NEW) ->> 'id'
                        ELSE to_jsonb(NEW) ->> 'quote_id' END)::uuid;
BEGIN
  IF (SELECT count(*) FROM dealer_quote_lines WHERE quote_id = counted)
     IS DISTINCT FROM (SELECT line_count::bigint FROM dealer_quotes WHERE id = counted) THEN
    RAISE EXCEPTION 'a written quote''s lines are all stored with it, and none after';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER dealer_quotes_lines_counted AFTER INSERT ON dealer_quotes
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION dealer_quote_lines_counted();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER dealer_quote_lines_counted AFTER INSERT ON dealer_quote_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION dealer_quote_lines_counted();
--> statement-breakpoint
-- The database alone gives a quote its place in the order, for every role, the owner too: the
-- trigger sets seq from the sequence on every insert, whatever the insert named, so no writer can
-- pick a number. The sequence is the migrating user's and no role has a right on it but its
-- owner (AGENTS.md, rule 15), so the function runs with its owner's rights (SECURITY DEFINER,
-- every name it uses qualified, and a search_path of pg_catalog and then pg_temp alone, so that no
-- schema a run may write to is searched and pg_temp is not searched first). It does one thing with
-- those rights: take the sequence's next number. EXECUTE is taken from PUBLIC: a trigger's
-- function is not checked for EXECUTE when it fires, and nobody needs to call it.
CREATE SEQUENCE dealer_quotes_seq_seq AS bigint;
--> statement-breakpoint
CREATE FUNCTION dealer_quotes_seq_given() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  NEW.seq := pg_catalog.nextval('public.dealer_quotes_seq_seq'::pg_catalog.regclass);
  RETURN NEW;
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
