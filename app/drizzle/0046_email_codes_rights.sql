-- The codes mailed to prove an address (docs/account.md, "Signing in by email"): their rights and
-- their values. Hand-written, as 0033_waitlist_rights.sql is for waitlist: drizzle-kit does not
-- manage these.
--
-- email_codes is nobody's, as signups is: a row is a code mailed to an address that has not yet
-- been typed. It has no customer id and no account, so there is nothing for a policy to compare.
-- Row security with no policy at all means that even a mistaken grant would show the run role no
-- row, and the run role is given no grant of any kind: only owner-role code
-- (src/account/email-codes.ts, called from src/account/service.ts) reads or writes it.
--
-- Nothing of the server of the version before this one touches the table, so nothing here has to
-- pass a row it writes.
ALTER TABLE email_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON email_codes FROM ambaron_app;
--> statement-breakpoint
REVOKE ALL ON email_codes FROM PUBLIC;
--> statement-breakpoint
-- The address is held to a typed sign-up's length, as cleanSignUpEmail keeps it, and its key is
-- exactly the address in lower case, so the limits cannot be split across two spellings. The
-- closed lists are code's (EmailCodeIntent, EmailCodeMail in src/db/schema.ts). A code's hash is
-- an HMAC-SHA256 in hex, and only a withheld row has none. The tries never pass five
-- (EMAIL_CODE_TRIES): the statement that counts a try asks for fewer than five first. The
-- provider's id for a mail is kept short and only once it took the mail.
ALTER TABLE email_codes ADD CONSTRAINT email_codes_values_check
  CHECK (
    length(email) BETWEEN 3 AND 254
    AND email_key = lower(email)
    AND intent IN ('signin', 'verify')
    AND mail_status IN ('sending', 'sent', 'failed', 'unknown', 'withheld')
    AND (code_hash IS NULL) = (mail_status = 'withheld')
    AND (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$')
    AND (address_hash IS NULL OR address_hash ~ '^[0-9a-f]{64}$')
    AND attempts BETWEEN 0 AND 5
    AND (mail_ref IS NULL OR (mail_status = 'sent' AND length(mail_ref) BETWEEN 1 AND 200))
    AND expires_at > created_at
  );
