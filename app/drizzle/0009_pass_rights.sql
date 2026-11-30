-- The Buying Pass's rights (docs/pass.md, "Stored"). A pass changes only from what the payment
-- provider says when asked, and only owner-role code (src/billing/pass-store.ts) asks it, so the
-- run role writes nothing here: no INSERT, no UPDATE, no DELETE. A buyer's own run may read
-- what it needs to say what the pass is (whether it is live, and when it starts and ends) and
-- nothing of the provider's: not its ids for the checkout or the payment, the promotion code, or
-- the amount paid. The column list below is that whole right, under row security.
--
-- What a column grant cannot say is held by CHECKs: the status and the reason it ended are each
-- one of their words, a pass has a reason and a time it ended exactly when it has ended (each
-- of the two on its own: neither is ever set on a pass that has not), and a live pass has its
-- times.
ALTER TABLE passes ADD CONSTRAINT passes_status_check
  CHECK (status IN ('offered', 'live', 'ended'));
--> statement-breakpoint
ALTER TABLE passes ADD CONSTRAINT passes_end_reason_check
  CHECK (end_reason IS NULL OR end_reason IN ('expired', 'purchased', 'refunded', 'disputed', 'checkout_expired'));
--> statement-breakpoint
ALTER TABLE passes ADD CONSTRAINT passes_ended_with_reason
  CHECK ((status = 'ended') = (end_reason IS NOT NULL) AND (status = 'ended') = (ended_at IS NOT NULL));
--> statement-breakpoint
ALTER TABLE passes ADD CONSTRAINT passes_live_has_times
  CHECK (status <> 'live' OR (bought_at IS NOT NULL AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at));
--> statement-breakpoint
ALTER TABLE passes ADD CONSTRAINT passes_amount_check
  CHECK (amount_paid_cents IS NULL OR amount_paid_cents >= 0);
--> statement-breakpoint
ALTER TABLE passes ADD CONSTRAINT passes_promotion_code_check
  CHECK (promotion_code IS NULL OR char_length(promotion_code) BETWEEN 1 AND 60);
--> statement-breakpoint
GRANT SELECT (id, customer_id, status, end_reason, starts_at, ends_at, ended_at) ON passes TO ambaron_app;
--> statement-breakpoint
ALTER TABLE passes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON passes FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
