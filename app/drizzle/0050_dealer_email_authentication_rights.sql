-- Who the dealership is, computed as a DMARC check computes it (docs/dealers.md, rule 23):
-- hand-written, as the dealer list's rights migration (0018) was for the rule it replaces.
--
-- An inbound email now keeps two raw facts beside its verdicts: the domain of its envelope sender
-- (SES's mail.source) and the d= domain of each of its DKIM-Signature headers (0049). They hold
-- only what their direction has: an outgoing email has neither. The server of the version before
-- this one stores an inbound email with neither as well (null and the empty list, the columns'
-- defaults), which these checks pass; such an email aligns by neither, as one stored before the
-- columns does.
ALTER TABLE dealer_emails ADD CONSTRAINT dealer_emails_authentication_check
  CHECK (
    (direction = 'in' OR (envelope_domain IS NULL AND cardinality(dkim_domains) = 0))
    AND (envelope_domain IS NULL
      OR (envelope_domain = lower(envelope_domain) AND char_length(envelope_domain) BETWEEN 1 AND 253))
    AND cardinality(dkim_domains) <= 10
    AND array_position(dkim_domains, NULL) IS NULL
  );
--> statement-breakpoint
-- The run role reads and adds dealer_emails by its table-wide SELECT and INSERT (0012), so it reads
-- the two columns wherever it reads verdicts, and writes them only where it writes verdicts: in the
-- one insert of an inbound email in the buyer's own scope (storeInboundEmail). It has no UPDATE on
-- the table, so nothing changes either column after that. Nothing to grant here.
--
-- The rule, in the database: the same as isDealershipSender in src/dealers/sender.ts, and
-- test/dealers-sender.test.ts holds the two to the same answers over one table of cases. The
-- sender is the thread's dealer address, or another on exactly its domain unless that domain is a
-- free mail service's, where only the dealer's exact address counts. Then DMARC passed; or DMARC
-- was gray or not reported and SPF passed for an envelope domain aligned with the From domain, or
-- DKIM passed and every DKIM signature's domain is aligned with it. Aligned is equal, or a
-- subdomain of it (ending in '.' and the From domain), never a parent: no public-suffix list. The
-- list of free mail domains is src/dealers/free-mail.ts's, word for word and in its order:
-- test/dealers-sender.test.ts reads it out of this function and compares. Executable only by its
-- owner, who alone writes a quote.
CREATE FUNCTION dealer_sender_is_dealership(from_address text, their_address text, verdicts jsonb,
    envelope_domain text, dkim_domains text[])
  RETURNS boolean
  LANGUAGE plpgsql
  IMMUTABLE
  AS $$
DECLARE
  free_mail text[] := ARRAY['gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'comcast.net', 'att.net', 'proton.me', 'protonmail.com'];
  sender text := lower(btrim(coalesce(from_address, '')));
  theirs text := lower(btrim(coalesce(their_address, '')));
  domain text := coalesce(substring(theirs from '@([^@]*)$'), '');
  from_domain text := coalesce(substring(sender from '@([^@]*)$'), '');
  envelope text := lower(btrim(coalesce(envelope_domain, '')));
  signers text[] := coalesce(dkim_domains, ARRAY[]::text[]);
  spf_aligned boolean;
  dkim_aligned boolean;
BEGIN
  IF verdicts IS NULL OR domain = '' THEN
    RETURN false;
  END IF;
  IF sender <> theirs AND (from_domain <> domain OR domain = ANY (free_mail)) THEN
    RETURN false;
  END IF;
  IF verdicts ->> 'dmarc' = 'pass' THEN
    RETURN true;
  END IF;
  IF verdicts ->> 'dmarc' IS NULL OR verdicts ->> 'dmarc' NOT IN ('gray', 'unknown') THEN
    RETURN false;
  END IF;
  IF from_domain = '' THEN
    RETURN false;
  END IF;
  spf_aligned := verdicts ->> 'spf' = 'pass' AND envelope <> ''
    AND (envelope = from_domain OR right(envelope, char_length(from_domain) + 1) = '.' || from_domain);
  dkim_aligned := verdicts ->> 'dkim' = 'pass' AND cardinality(signers) > 0
    AND NOT EXISTS (
      SELECT FROM unnest(signers) AS s(signer)
       WHERE NOT (lower(btrim(coalesce(s.signer, ''))) <> ''
         AND (lower(btrim(s.signer)) = from_domain
           OR right(lower(btrim(s.signer)), char_length(from_domain) + 1) = '.' || from_domain)));
  RETURN coalesce(spf_aligned, false) OR coalesce(dkim_aligned, false);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dealer_sender_is_dealership(text, text, jsonb, text, text[]) FROM PUBLIC;
--> statement-breakpoint
-- The written quotes' check of a quote's source, replaced so that its sender test is the rule
-- above, with the two facts of the stored email. Everything else in it is as the dealer list's
-- rights migration (0018) wrote it.
CREATE OR REPLACE FUNCTION dealer_quotes_rest_on_email() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
       SELECT FROM dealer_emails e JOIN dealer_threads t
           ON t.id = e.thread_id AND t.customer_id = e.customer_id
        WHERE e.id = NEW.email_id AND e.customer_id = NEW.customer_id
          AND e.thread_id = NEW.thread_id AND e.direction = 'in'
          AND (NEW.attachment_ref IS NULL
            OR EXISTS (SELECT FROM jsonb_array_elements(e.attachments) a
                        WHERE a ->> 'ref' = NEW.attachment_ref))) THEN
    RAISE EXCEPTION 'a quote rests on an inbound email of its thread, and on one of its attachments';
  END IF;
  IF NOT EXISTS (
       SELECT FROM dealer_emails e JOIN dealer_threads t
           ON t.id = e.thread_id AND t.customer_id = e.customer_id
        WHERE e.id = NEW.email_id
          AND dealer_sender_is_dealership(e.from_address, t.their_address, e.verdicts,
            e.envelope_domain, e.dkim_domains)) THEN
    RAISE EXCEPTION 'a quote is taken only from the dealership''s own authenticated email';
  END IF;
  IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM dealer_quotes q
        WHERE q.id = NEW.supersedes_id AND q.customer_id = NEW.customer_id
          AND q.email_id = NEW.email_id AND q.supersedes_id IS NULL
          AND q.attachment_ref IS NOT DISTINCT FROM NEW.attachment_ref) THEN
    RAISE EXCEPTION 'a reading replaces only the first reading of its own source';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- The rule of three arguments is called by nothing now: the trigger above was its one caller.
DROP FUNCTION dealer_sender_is_dealership(text, text, jsonb);
