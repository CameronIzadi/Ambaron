-- A dealer's run (docs/dealers.md, "A dealer's run"): the values, links, rights and policy of
-- what the generated dealer_run migration adds: an inbound email's class and the reason no run
-- started for it, and the buyer's news from a dealer's run. Hand-written, as 0001_row_security.sql
-- is: drizzle-kit does not manage these. Everything hand-written for a dealer's run is in this one
-- file, so the generated one can be made again.
--
-- An email's class and its reason are code's: the owner writes them (src/dealers/reply-class.ts and
-- src/dealers/run-gate.ts). The run role stores an inbound email with neither, and may change no
-- email at all (its grant on dealer_emails is SELECT and INSERT). News is the owner's to write too
-- (src/dealers/news.ts): the run role may read it and write none.
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_reply_class_check
  CHECK (
    (reply_class IS NULL OR (direction = 'in'
      AND reply_class IN ('full_quote', 'partial_price', 'asked_for_phone_or_call', 'asked_to_text',
        'visit_required', 'car_gone', 'wrong_car', 'opt_out', 'other')))
    AND (no_run_reason IS NULL OR (direction = 'in' AND char_length(no_run_reason) <= 200))
  );
--> statement-breakpoint
-- A run stores an inbound email with no class and no reason: both are code's, written afterwards
-- by the owner.
CREATE FUNCTION dealer_emails_run_stores_unclassed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app'
     AND (NEW.reply_class IS NOT NULL OR NEW.no_run_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'a run stores an email with no class and no reason';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_emails_run_stores_unclassed BEFORE INSERT ON dealer_emails
  FOR EACH ROW EXECUTE FUNCTION dealer_emails_run_stores_unclassed();
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_values_check
  CHECK (
    kind IN ('asked_to_talk', 'car_gone', 'wrong_car', 'visit_required', 'quote_arrived',
      'needs_buyer')
    AND (sentence IS NULL OR char_length(sentence) BETWEEN 1 AND 140)
    AND ((action_id IS NULL) = (texted_at IS NULL))
  );
--> statement-breakpoint
-- Every link is paired with the customer id, as in 0001_row_security.sql: a plain foreign key would
-- take another customer's thread, email or text, since its check does not go through row security.
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_email_id_same_customer
  FOREIGN KEY (customer_id, email_id) REFERENCES dealer_emails (customer_id, id);
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
-- News is about an inbound email of its own thread, whoever writes it.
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
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER dealer_news_about_its_thread BEFORE INSERT ON dealer_news
  FOR EACH ROW EXECUTE FUNCTION dealer_news_about_its_thread();
--> statement-breakpoint
-- A run may read the buyer's news, for the note of the buyer's own run, and write none.
GRANT SELECT ON dealer_news TO ambaron_app;
--> statement-breakpoint
ALTER TABLE dealer_news ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON dealer_news FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
