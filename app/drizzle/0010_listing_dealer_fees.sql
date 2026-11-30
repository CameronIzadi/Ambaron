ALTER TABLE "listings" ADD COLUMN "estimated_dealer_fees" integer;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "fee_disclosure" text;--> statement-breakpoint
-- How the provider says the dealer shows its fees (docs/listings.md, "Fields taken"). The
-- desk keeps only Visor's five documented words, compared exactly, and the estimate reads the
-- column by them, so the database holds the same list. The run role gets no UPDATE on either
-- new column: only the check, as the owner role, refreshes a car's facts.
ALTER TABLE listings ADD CONSTRAINT listings_fee_disclosure_check
  CHECK (fee_disclosure IS NULL OR fee_disclosure IN ('itemized', 'included', 'added', 'no_dealer_fees', 'not_disclosed'));
