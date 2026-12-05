-- The pictures uploaded to the texting provider for a text (docs/listings.md, "Photos sent as
-- bytes"): their rights and their values. Hand-written, as 0046_email_codes_rights.sql is for
-- email_codes: drizzle-kit does not manage these.
--
-- picture_uploads belongs to no customer: a row is the provider's id for a picture and the action
-- id of the text it was uploaded for, a plain uuid with no foreign key, so that the picture is
-- still deleted at the provider after the buyer's own rows are gone. There is nothing for a policy
-- to compare. Row security with no policy at all means that even a mistaken grant would show the
-- run role no row, and the run role is given no grant of any kind: only owner-role code
-- (src/actions/outbox.ts) reads or writes it.
--
-- Nothing of the server of the version before this one touches the table, so nothing here has to
-- pass a row it writes.
ALTER TABLE picture_uploads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON picture_uploads FROM ambaron_app;
--> statement-breakpoint
REVOKE ALL ON picture_uploads FROM PUBLIC;
--> statement-breakpoint
-- The provider's id for a text is Linq's, kept as the outbox keeps it (at most 64 characters). An
-- outcome is only ever written with the claim that asked, and with its note; a row that was
-- deleted at the provider, or found gone, is removed and never carries one.
ALTER TABLE picture_uploads ADD CONSTRAINT picture_uploads_values_check
  CHECK (
    (message_ref IS NULL OR length(message_ref) BETWEEN 1 AND 64)
    AND (outcome IS NULL OR outcome IN ('refused', 'unknown'))
    AND (outcome IS NULL OR claimed_at IS NOT NULL)
    AND (outcome IS NULL) = (note IS NULL)
    AND (note IS NULL OR length(note) BETWEEN 1 AND 300)
  );
