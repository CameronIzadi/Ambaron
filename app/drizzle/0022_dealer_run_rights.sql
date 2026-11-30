-- A dealer's run (docs/dealers.md, "A dealer's run"): the values, links, rights and policy of
-- what the generated dealer_run migration adds: an inbound email's class, the reason no run
-- started for it and when its run was reserved, and the buyer's news from a dealer's run.
-- Hand-written, as 0001_row_security.sql is: drizzle-kit does not manage these. Everything
-- hand-written for a dealer's run is in this one file, so the generated one can be made again.
--
-- An email's class, its reason and its run's reservation are code's: the owner writes them
-- (src/dealers/dealer-runs.ts). The run role stores an inbound email with none of them, and may
-- change no email at all (its grant on dealer_emails is SELECT and INSERT). News is the owner's
-- to write too (src/dealers/news.ts): the run role may read it and write none.
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_reply_class_check
  CHECK (
    (reply_class IS NULL OR (direction = 'in'
      AND reply_class IN ('full_quote', 'partial_price', 'asked_for_phone_or_call', 'asked_to_text',
        'visit_required', 'car_gone', 'wrong_car', 'opt_out', 'quote_in_attachment',
        'needs_free_text', 'other')))
    AND (no_run_reason IS NULL OR (direction = 'in' AND char_length(no_run_reason) <= 200))
    AND (run_at IS NULL OR direction = 'in')
  );
--> statement-breakpoint
-- A run stores an inbound email with no class, no reason and no reservation: all three are code's,
-- written afterwards by the owner.
CREATE FUNCTION dealer_emails_run_stores_unclassed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app'
     AND (NEW.reply_class IS NOT NULL OR NEW.no_run_reason IS NOT NULL
       OR NEW.run_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a run stores an email with no class, no reason and no reservation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_emails_run_stores_unclassed BEFORE INSERT ON dealer_emails
  FOR EACH ROW EXECUTE FUNCTION dealer_emails_run_stores_unclassed();
--> statement-breakpoint
-- A thread's reply gains the two outcomes a dealer's run records: a price only in an attachment,
-- and an email none of the fixed replies answers. Everything else is as the dealer list's rights
-- migration wrote it.
ALTER TABLE dealer_threads DROP CONSTRAINT dealer_threads_about_check;
--> statement-breakpoint
ALTER TABLE dealer_threads ADD CONSTRAINT dealer_threads_about_check
  CHECK ((pass_id IS NULL OR (dealer_id IS NOT NULL AND wave IS NOT NULL AND reached_by IS NOT NULL))
    AND (wave IS NULL OR wave IN (1, 2))
    AND (reached_by IS NULL OR reached_by IN ('agreed_address', 'published_sales_address',
      'internet_sales_person'))
    AND (reply IS NULL OR reply IN ('no_reply', 'full_quote', 'partial_price',
      'asked_for_phone_or_call', 'asked_to_text', 'visit_required', 'car_gone', 'wrong_car',
      'opt_out', 'quote_in_attachment', 'needs_free_text'))
    AND (close_reason IS NULL OR (status = 'closed'
      AND close_reason IN ('opt_out', 'complaint', 'bounce', 'stop_unverified'))));
--> statement-breakpoint
-- News carries no word of a model's: a kind, a topic for a question only the buyer can answer, the
-- quote a quote's news is about, and where its text stands.
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_values_check
  CHECK (
    kind IN ('asked_to_talk', 'car_gone', 'wrong_car', 'visit_required', 'quote_arrived',
      'quote_in_attachment', 'needs_buyer')
    AND ((topic IS NOT NULL) = (kind = 'needs_buyer'))
    AND (topic IS NULL OR topic IN ('payment', 'trade_in', 'contact', 'visit', 'deposit',
      'car_choice', 'other'))
    AND ((quote_id IS NOT NULL) = (kind = 'quote_arrived'))
    AND state IN ('waiting', 'queued', 'sent', 'unknown')
    AND ((action_id IS NULL) = (state = 'waiting'))
    AND tries >= 0 AND (state = 'waiting' OR tries >= 1)
  );
--> statement-breakpoint
-- Every link is paired with the customer id, as in 0001_row_security.sql: a plain foreign key would
-- take another customer's thread, email, quote or text, since its check does not go through row
-- security.
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_email_id_same_customer
  FOREIGN KEY (customer_id, email_id) REFERENCES dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_quote_id_same_customer
  FOREIGN KEY (customer_id, quote_id) REFERENCES dealer_quotes (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
-- News is about an inbound email of its own thread, and a quote's news about a quote of that
-- email, whoever writes it, when it is stored and whenever any of those links changes.
CREATE FUNCTION dealer_news_about_its_thread() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
       SELECT FROM dealer_emails e
        WHERE e.id = NEW.email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in') THEN
    RAISE EXCEPTION 'news is about an inbound email of its own thread';
  END IF;
  IF NEW.quote_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM dealer_quotes q
        WHERE q.id = NEW.quote_id AND q.customer_id = NEW.customer_id
          AND q.email_id = NEW.email_id) THEN
    RAISE EXCEPTION 'a quote''s news is about a quote of its own email';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_news_about_its_thread
  BEFORE INSERT OR UPDATE OF customer_id, thread_id, email_id, quote_id ON dealer_news
  FOR EACH ROW EXECUTE FUNCTION dealer_news_about_its_thread();
--> statement-breakpoint
-- A run may read the buyer's news, for the note of the buyer's own run, and write none.
GRANT SELECT ON dealer_news TO ambaron_app;
--> statement-breakpoint
ALTER TABLE dealer_news ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_news FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
