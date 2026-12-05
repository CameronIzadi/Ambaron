-- One grammar for a domain in both copies of the sender rule (docs/dealers.md, rule 23):
-- hand-written, as 0050 was. 0050's copy trimmed and lower-cased an authenticated domain and took
-- any text, so ".shop.example" aligned with shop.example, and a domain with white space round it
-- aligned in one copy and not the other. Now a domain counts only when it is a domain name in
-- DNS's lower-case form as given: labels of letters, digits and inner hyphens, each at most 63
-- long, two or more, joined by single dots, no leading or trailing dot or white space, at most 253
-- long, nothing trimmed or lower-cased. Anything else, null included, aligns with nothing. The
-- envelope domain, each DKIM domain and the From domain are all held to it. The pattern is
-- DOMAIN_NAME in src/dealers/clean-mail.ts, written as this server's regular expressions write
-- it, and test/dealers-sender.test.ts holds the two copies to one pattern and to the same answers.
-- Everything else is as 0050 wrote it, the free mail list word for word.
CREATE OR REPLACE FUNCTION dealer_sender_is_dealership(from_address text, their_address text,
    verdicts jsonb, envelope_domain text, dkim_domains text[])
  RETURNS boolean
  LANGUAGE plpgsql
  IMMUTABLE
  AS $$
DECLARE
  free_mail text[] := ARRAY['gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'comcast.net', 'att.net', 'proton.me', 'protonmail.com'];
  domain_name text := '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$';
  sender text := lower(btrim(coalesce(from_address, '')));
  theirs text := lower(btrim(coalesce(their_address, '')));
  domain text := coalesce(substring(theirs from '@([^@]*)$'), '');
  from_domain text := coalesce(substring(sender from '@([^@]*)$'), '');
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
  IF NOT (char_length(from_domain) <= 253 AND from_domain ~ domain_name) THEN
    RETURN false;
  END IF;
  spf_aligned := verdicts ->> 'spf' = 'pass'
    AND char_length(envelope_domain) <= 253 AND envelope_domain ~ domain_name
    AND (envelope_domain = from_domain
      OR right(envelope_domain, char_length(from_domain) + 1) = '.' || from_domain);
  dkim_aligned := verdicts ->> 'dkim' = 'pass' AND cardinality(signers) > 0
    AND NOT EXISTS (
      SELECT FROM unnest(signers) AS s(signer)
       WHERE NOT coalesce(char_length(s.signer) <= 253 AND s.signer ~ domain_name
         AND (s.signer = from_domain
           OR right(s.signer, char_length(from_domain) + 1) = '.' || from_domain), false));
  RETURN coalesce(spf_aligned, false) OR coalesce(dkim_aligned, false);
END
$$;
--> statement-breakpoint
-- CREATE OR REPLACE keeps the function's owner and its rights: 0050 revoked it from PUBLIC, and
-- this says so again, so the rights do not rest on that.
REVOKE ALL ON FUNCTION dealer_sender_is_dealership(text, text, jsonb, text, text[]) FROM PUBLIC;
