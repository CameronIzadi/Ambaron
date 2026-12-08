-- News gains two kinds about no email (docs/dealers.md, "News of a dealer's text or call"), so
-- that both go through the news desk and are never lost by being recorded:
-- - dealer_texted: the thread's dealer texted Ambaron's number. Once a thread a UTC day: its ref
--   is the day, as "2026-12-08".
-- - dealer_called: what a call to the thread's dealer came to. Once a call: its ref is the call's
--   id. Its words are written from the call's stored row when its text is queued.
-- ref is set for those two kinds exactly, and a unique index records each once for its thread.
ALTER TABLE "dealer_news" ADD COLUMN "ref" text;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_news_thread_kind_ref" ON "dealer_news" USING btree ("thread_id","kind","ref") WHERE "dealer_news"."ref" is not null;
--> statement-breakpoint
ALTER TABLE dealer_news DROP CONSTRAINT dealer_news_values_check;
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_values_check
  CHECK (
    kind IN ('asked_to_talk', 'car_gone', 'wrong_car', 'visit_required', 'quote_arrived',
      'quote_in_attachment', 'needs_buyer', 'second_wave', 'reply_question', 'dealer_texted',
      'dealer_called')
    AND ((email_id IS NULL) = (kind IN ('second_wave', 'dealer_texted', 'dealer_called')))
    AND ((ref IS NOT NULL) = (kind IN ('dealer_texted', 'dealer_called')))
    AND (ref IS NULL OR char_length(ref) BETWEEN 1 AND 100)
    AND ((topic IS NOT NULL) = (kind = 'needs_buyer'))
    AND (topic IS NULL OR topic IN ('payment', 'trade_in', 'contact', 'visit', 'deposit',
      'car_choice', 'program', 'other'))
    AND ((quote_id IS NOT NULL) = (kind = 'quote_arrived'))
    AND state IN ('waiting', 'queued', 'sent', 'unknown')
    AND ((action_id IS NULL) = (state = 'waiting'))
    AND tries >= 0 AND (state = 'waiting' OR tries >= 1)
  );
--> statement-breakpoint
-- News is about an inbound email of its own thread, and a quote's news about a quote of that
-- email, as before; the second wave's is about a thread of the second wave of a pass, and no email,
-- as before; news of a dealer's text or call is about a thread of the customer's own that is of a
-- pass, and no email. CREATE OR REPLACE keeps the trigger that calls it.
CREATE OR REPLACE FUNCTION dealer_news_about_its_thread() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.kind = 'second_wave' THEN
    IF NOT EXISTS (
         SELECT FROM dealer_threads t
          WHERE t.id = NEW.thread_id AND t.customer_id = NEW.customer_id
            AND t.pass_id IS NOT NULL AND t.wave = 2) THEN
      RAISE EXCEPTION 'the second wave''s news is about a thread of the second wave';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind IN ('dealer_texted', 'dealer_called') THEN
    IF NOT EXISTS (
         SELECT FROM dealer_threads t
          WHERE t.id = NEW.thread_id AND t.customer_id = NEW.customer_id
            AND t.pass_id IS NOT NULL) THEN
      RAISE EXCEPTION 'news of a dealer''s text or call is about a thread of the customer''s pass';
    END IF;
    RETURN NEW;
  END IF;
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
-- The trigger is asked again when ref or kind changes, which code never does, so that no update
-- can move a row out from under the rule above.
DROP TRIGGER dealer_news_about_its_thread ON dealer_news;
--> statement-breakpoint
CREATE TRIGGER dealer_news_about_its_thread
  BEFORE INSERT OR UPDATE OF customer_id, thread_id, email_id, quote_id, kind, ref ON dealer_news
  FOR EACH ROW EXECUTE FUNCTION dealer_news_about_its_thread();
