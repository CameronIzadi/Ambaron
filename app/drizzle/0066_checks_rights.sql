-- The free check's results (docs/check.md): their rights and their values. Hand-written, as
-- 0048_picture_uploads_rights.sql is for picture_uploads: drizzle-kit does not manage these.
--
-- checks belongs to no customer: a visitor of /check has no account. Only owner-role code
-- (src/check/store.ts) reads or writes it. Row security with no policy at all means that even a
-- mistaken grant would show the run role no row, and the run role is given no grant of any kind.
--
-- Nothing of the server of the version before this one touches the table.
ALTER TABLE checks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON checks FROM ambaron_app;
--> statement-breakpoint
REVOKE ALL ON checks FROM PUBLIC;
--> statement-breakpoint
-- A check is of one of the two kinds, from a document type of that kind. A state is two capital
-- letters. A share token is set with its time and only with it, and is 43 characters of base64url
-- (32 random bytes). A row expires after it was made.
ALTER TABLE checks ADD CONSTRAINT checks_values_check
  CHECK (
    (
      (kind = 'car_quote' AND document_type IN ('dealer_quote', 'buyers_order', 'retail_installment_contract'))
      OR (kind = 'repair' AND document_type IN ('repair_estimate', 'repair_invoice'))
    )
    AND (state IS NULL OR state ~ '^[A-Z]{2}$')
    AND ((share_token IS NULL) = (shared_at IS NULL))
    AND (share_token IS NULL OR share_token ~ '^[A-Za-z0-9_-]{43}$')
    AND jsonb_typeof(result) = 'object'
    AND expires_at > created_at
  );
