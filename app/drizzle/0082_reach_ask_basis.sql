ALTER TABLE "reach_asks" ADD COLUMN "inbound_basis" integer;--> statement-breakpoint
-- The step 3 fix round (docs/reaching.md, "The first text and the buyer's YES"): a first text's ask
-- keeps how many rows the dealer had written into the thread when the buyer was asked (its emails,
-- its Desk rows and its texts), and a YES approves nothing once there are more. Nullable: a call's
-- ask has none, and the server of the version before this one does not write it.
ALTER TABLE reach_asks ADD CONSTRAINT reach_asks_inbound_basis_check
  CHECK (inbound_basis IS NULL OR (kind = 'text' AND inbound_basis >= 0));
