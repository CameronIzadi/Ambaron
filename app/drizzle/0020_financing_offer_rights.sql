-- Financing offers (docs/pass.md, "The financing comparison"): the values, links, rights, policy
-- and triggers of financing_offers, which the generated financing_offers migration makes.
-- Hand-written, as 0001_row_security.sql is: drizzle-kit does not manage these. Everything
-- hand-written for financing offers is in this one file, so the generated one can be made again.
--
-- What an offer holds is code's alone: the figures read by code's strict readers, what code found
-- of them in the words they were taken from, and the stated payment held against the rate. So the
-- run role may read offers and never write one: the one write is src/dealers/financing-store.ts,
-- as the owner role. Once stored, an offer is never changed, by any role, except that a current
-- one may be withdrawn when a corrected one replaces it. There is no column for a credit score, an
-- income, a date of birth or anything else a credit application asks, and none is to be added.
ALTER TABLE financing_offers ADD CONSTRAINT financing_offers_values_check
  CHECK (
    source IS NOT NULL AND source IN ('buyer', 'dealer')
    AND status IS NOT NULL AND status IN ('current', 'withdrawn')
    AND source_check IS NOT NULL
    AND source_check IN ('in_buyer_words', 'amounts_in_text', 'not_checked')
    AND char_length(lender) BETWEEN 1 AND 60
    -- A buyer's lender is a name and nothing else: no digit, so no score, date, income or
    -- identity number rides in on it. A dealer's is the stored car's dealer name, as listed.
    AND (source <> 'buyer' OR lender !~ '[[:digit:]]')
    AND apr_thousandths BETWEEN 0 AND 30000
    AND term_months BETWEEN 12 AND 96
    AND (amount_cents IS NULL OR (amount_cents > 0 AND amount_cents <= 100000000))
    AND (monthly_cents IS NULL OR (monthly_cents > 0 AND monthly_cents <= 100000000))
    AND (attachment_ref IS NULL OR char_length(attachment_ref) <= 200)
  );
--> statement-breakpoint
-- The stated payment is held against the rate only when the offer states a payment and an amount
-- to work one out from, and then the check and its difference are both set; otherwise neither.
-- Each branch says IS NOT NULL outright: a CHECK passes on a NULL.
ALTER TABLE financing_offers ADD CONSTRAINT financing_offers_payment_check
  CHECK (
    (payment_check IS NULL AND payment_difference_cents IS NULL)
    OR (payment_check IS NOT NULL
      AND payment_check IN ('matches_rate', 'payment_above_rate', 'payment_below_rate')
      AND payment_difference_cents IS NOT NULL
      AND monthly_cents IS NOT NULL AND amount_cents IS NOT NULL)
  );
--> statement-breakpoint
-- A buyer's offer rests on the buyer's own message and on nothing of a dealer's, and its figures
-- were found there. A dealer's offer rests on a thread and an email of it and on no message of the
-- buyer's: its figures were found in the email's own words, or it was read from an attachment and
-- not checked.
ALTER TABLE financing_offers ADD CONSTRAINT financing_offers_source_check
  CHECK (
    (source = 'buyer' AND message_id IS NOT NULL AND thread_id IS NULL AND email_id IS NULL
      AND attachment_ref IS NULL AND source_check = 'in_buyer_words')
    OR (source = 'dealer' AND thread_id IS NOT NULL AND email_id IS NOT NULL
      AND message_id IS NULL
      AND ((attachment_ref IS NULL AND source_check = 'amounts_in_text')
        OR (attachment_ref IS NOT NULL AND source_check = 'not_checked')))
  );
--> statement-breakpoint
-- Every link is paired with the customer id, as in 0001_row_security.sql: a plain foreign key
-- would take another customer's thread, email or message, since its check does not go through
-- row security.
CREATE UNIQUE INDEX messages_customer_and_id ON messages (customer_id, id);
--> statement-breakpoint
ALTER TABLE financing_offers ADD CONSTRAINT financing_offers_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE financing_offers ADD CONSTRAINT financing_offers_email_id_same_customer
  FOREIGN KEY (customer_id, email_id) REFERENCES dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE financing_offers ADD CONSTRAINT financing_offers_message_id_same_customer
  FOREIGN KEY (customer_id, message_id) REFERENCES messages (customer_id, id);
--> statement-breakpoint
-- At most one current offer for one lender and term from the buyer, and for one thread and term
-- from a dealer: a corrected offer withdraws the one it corrects in the same transaction. Code
-- compares lenders' names more loosely (payeeKey); this is the database's backstop.
CREATE UNIQUE INDEX financing_offers_one_current_buyer
  ON financing_offers (customer_id, lower(lender), term_months)
  WHERE status = 'current' AND source = 'buyer';
--> statement-breakpoint
CREATE UNIQUE INDEX financing_offers_one_current_dealer
  ON financing_offers (customer_id, thread_id, term_months)
  WHERE status = 'current' AND source = 'dealer';
--> statement-breakpoint
-- An offer is stored current, and rests on what its source says, whoever writes it: a buyer's on
-- a message the buyer sent; a dealer's on an inbound email of its own thread, from the
-- dealership (its thread's address or that address's domain, authenticated by the stored verdicts,
-- the rule isDealershipSender in src/dealers/sender.ts holds code to, as for a written quote), and
-- on an attachment that email lists.
CREATE FUNCTION financing_offers_rest_on_source() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'current' THEN
    RAISE EXCEPTION 'a financing offer is stored current';
  END IF;
  IF NEW.source = 'buyer' AND NOT EXISTS (
       SELECT FROM messages m
        WHERE m.id = NEW.message_id AND m.customer_id = NEW.customer_id
          AND m.direction = 'in' AND m.sender_kind = 'customer') THEN
    RAISE EXCEPTION 'a buyer''s financing offer rests on a message the buyer sent';
  END IF;
  IF NEW.source = 'dealer' AND NOT EXISTS (
       SELECT FROM dealer_emails e JOIN dealer_threads t
           ON t.id = e.thread_id AND t.customer_id = e.customer_id
        WHERE e.id = NEW.email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in'
          AND (lower(e.from_address) = t.their_address
            OR split_part(lower(e.from_address), '@', 2) = split_part(t.their_address, '@', 2))
          AND (e.verdicts ->> 'dmarc' = 'pass'
            OR (e.verdicts ->> 'dmarc' = 'unknown'
              AND (e.verdicts ->> 'spf' = 'pass' OR e.verdicts ->> 'dkim' = 'pass')))
          AND (NEW.attachment_ref IS NULL
            OR EXISTS (SELECT FROM jsonb_array_elements(e.attachments) a
                        WHERE a ->> 'ref' = NEW.attachment_ref))) THEN
    RAISE EXCEPTION 'a dealer''s financing offer rests on the dealership''s own email in its thread';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER financing_offers_rest_on_source BEFORE INSERT ON financing_offers
  FOR EACH ROW EXECUTE FUNCTION financing_offers_rest_on_source();
--> statement-breakpoint
-- An offer is never changed or deleted, for every role, the owner too. The one change allowed is a
-- current offer becoming withdrawn, with nothing else about it changed.
CREATE FUNCTION financing_offers_sealed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'current' AND NEW.status = 'withdrawn'
     AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a financing offer is never changed: a corrected one is a new offer';
END
$$;
--> statement-breakpoint
CREATE TRIGGER financing_offers_sealed BEFORE UPDATE OR DELETE ON financing_offers
  FOR EACH ROW EXECUTE FUNCTION financing_offers_sealed();
--> statement-breakpoint
-- A run may read the buyer's offers and write none.
GRANT SELECT ON financing_offers TO ambaron_app;
--> statement-breakpoint
ALTER TABLE financing_offers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON financing_offers FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
