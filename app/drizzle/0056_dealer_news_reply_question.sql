-- News gains two values, and nothing else changes (docs/dealers.md, "Negotiation").
-- - reply_question: the fixed question that shows the buyer a reply a dealer's run drafted in its
--   own words (draft_reply), word for word, before it may go. It is about the run's own inbound
--   email, as other news is, with no topic and no quote; code sends it alone, once no other
--   question waits for the buyer, and only while the draft's ask still waits.
-- - program: a topic of needs_buyer, a dealer's question whether the buyer qualifies for a
--   program (a military, recent-graduate or loyalty offer), which only the buyer can answer.
-- The trigger that holds news to an inbound email of its own thread is unchanged: it covers
-- reply_question as it covers every kind but the second wave's.
ALTER TABLE dealer_news DROP CONSTRAINT dealer_news_values_check;
--> statement-breakpoint
ALTER TABLE dealer_news ADD CONSTRAINT dealer_news_values_check
  CHECK (
    kind IN ('asked_to_talk', 'car_gone', 'wrong_car', 'visit_required', 'quote_arrived',
      'quote_in_attachment', 'needs_buyer', 'second_wave', 'reply_question')
    AND ((email_id IS NULL) = (kind = 'second_wave'))
    AND ((topic IS NOT NULL) = (kind = 'needs_buyer'))
    AND (topic IS NULL OR topic IN ('payment', 'trade_in', 'contact', 'visit', 'deposit',
      'car_choice', 'program', 'other'))
    AND ((quote_id IS NOT NULL) = (kind = 'quote_arrived'))
    AND state IN ('waiting', 'queued', 'sent', 'unknown')
    AND ((action_id IS NULL) = (state = 'waiting'))
    AND tries >= 0 AND (state = 'waiting' OR tries >= 1)
  );
