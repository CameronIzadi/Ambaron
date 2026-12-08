ALTER TABLE "voice_calls" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
-- A call claimed before this column counts from the nearest moment it knew of. Nothing is
-- deployed, so this touches no real row; it keeps the check below true of every row.
UPDATE voice_calls SET claimed_at = coalesce(placed_at, approved_at, created_at)
  WHERE status IN ('placing', 'placed', 'unknown', 'ended')
    OR (status = 'failed' AND provider IS NOT NULL);--> statement-breakpoint
-- A call that went to the provider was claimed first, and carries the time of its claim.
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_claimed_check
  CHECK (claimed_at IS NOT NULL OR status NOT IN ('placing', 'placed', 'unknown', 'ended'));--> statement-breakpoint
-- A pass's call that no longer stands at the buyer's YES or at its claim is refused so
-- (docs/voice.md, "A call for the pass"). The rest of the check is 0077's, unchanged.
ALTER TABLE voice_calls DROP CONSTRAINT voice_calls_values_check;--> statement-breakpoint
ALTER TABLE voice_calls ADD CONSTRAINT voice_calls_values_check
  CHECK (
    char_length(call_key) BETWEEN 1 AND 200
    AND purpose IN ('quote', 'book', 'confirm_open', 'dealer_car_and_quote')
    AND party_kind IN ('shop', 'dealer')
    AND char_length(party_ref) BETWEEN 1 AND 100
    AND ((party_kind = 'dealer') = (purpose = 'dealer_car_and_quote'))
    AND ((party_kind = 'dealer') = (thread_id IS NOT NULL))
    AND is_us_phone(phone)
    AND status IN ('awaiting_approval', 'approved', 'placing', 'placed', 'ended', 'refused',
      'failed', 'unknown')
    AND ((status = 'refused') = (refusal IS NOT NULL))
    AND (refusal IS NULL OR refusal IN ('do_not_call', 'mobile_number', 'outside_window',
      'cap_reached', 'not_configured', 'no_longer_stands'))
    AND not_before < not_after
    AND (provider_call_id IS NULL OR (provider IS NOT NULL
      AND char_length(provider_call_id) BETWEEN 1 AND 200))
    AND ((outcome_kind IS NULL) = (outcome IS NULL))
    AND (outcome_kind IS NULL OR outcome_kind IN ('quoted', 'booked', 'confirmed', 'no_answer',
      'voicemail', 'busy', 'wrong_number', 'closed', 'refused_ai', 'asked_not_to_call', 'failed'))
    AND (status <> 'ended' OR outcome_kind IS NOT NULL)
    AND (duration_seconds IS NULL OR duration_seconds >= 0)
    AND (cost_cents IS NULL OR cost_cents >= 0)
    AND (error IS NULL OR char_length(error) <= 500)
  );
