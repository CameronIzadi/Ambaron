// Whether an inbound email in a dealer's thread is the dealership's own (docs/dealers.md, rule 23).
// Mail to a thread's address is stored whoever sent it and marked with whether its sender is the
// thread's other side (senderMatches), but a quote, a dealer's "stop" for every buyer and a
// dealer's yes to future requests are taken only from the dealership. One function, so the written
// quote, the dealer's no and the thread's opt-in hold to the same rule; the database holds a
// quote to it as well (dealer_sender_is_dealership, in the dealer-email fixes' rights migration).

import type { DealerEmailVerdicts } from "../db/schema/pass.js";
import { isDomainName } from "./clean-mail.js";
import { isFreeMailDomain } from "./free-mail.js";

/** What the rule reads of an inbound email, stored or as its event carries it. */
export interface SenderFacts {
  direction: "in" | "out";
  fromAddress: string;
  verdicts: DealerEmailVerdicts | null;
  /**
   * The domain of the envelope sender (SES's `mail.source`), lower case; null when the provider
   * gave none, and for every email stored before it was kept.
   */
  envelopeDomain: string | null;
  /**
   * The `d=` domain of each DKIM-Signature header of the mail, lower case, one entry a header,
   * "" for one whose domain could not be read; empty when the mail was not signed, and for every
   * email stored before it was kept.
   */
  dkimDomains: readonly string[];
}

/** The domain of an address, after its last "@", lower case, or "" when it has none. */
export function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at < 0
    ? ""
    : address
        .slice(at + 1)
        .trim()
        .toLowerCase();
}

/**
 * Whether an authenticated domain is aligned with the From address's domain: the same, or a
 * subdomain of it (ending in "." and the From domain). Never a parent of the From domain, and no
 * public-suffix list: stricter than RFC 7489's relaxed alignment, on purpose (docs/dealers.md,
 * known limits). Both must be domain names in DNS's lower-case form as given (isDomainName):
 * nothing is trimmed or lower-cased here, and anything else, null included, aligns with nothing,
 * as in the database's copy of the rule.
 */
export function alignsWith(domain: string | null | undefined, fromDomain: string): boolean {
  return (
    isDomainName(domain) &&
    isDomainName(fromDomain) &&
    (domain === fromDomain || domain.endsWith(`.${fromDomain}`))
  );
}

/** What follows the last "@" of an address already trimmed and lower-cased, as SQL's substring. */
function afterLastAt(address: string): string {
  const at = address.lastIndexOf("@");
  return at < 0 ? "" : address.slice(at + 1);
}

/**
 * True when an inbound email is the dealership's: it came from the thread's own address of the
 * dealer, or from another address on exactly that address's domain when that domain is not a
 * free mail service's (src/dealers/free-mail.ts: there only the dealer's exact address counts,
 * since anyone can have another address on it); and it is authenticated as its From domain's:
 * DMARC passed; or DMARC was gray (no policy, or p=none) or not reported, and either SPF passed
 * for an envelope sender aligned with the From domain, or DKIM passed and every DKIM signature
 * the mail carries is by a domain aligned with it (SES does not say which signature passed, so
 * when all are the From domain's, the one that passed is). A DMARC that failed is never made up
 * for, and an email with no verdicts is not the dealership's.
 */
export function isDealershipSender(email: SenderFacts, thread: { theirAddress: string }): boolean {
  if (email.direction !== "in" || email.verdicts === null) {
    return false;
  }
  const from = email.fromAddress.trim().toLowerCase();
  const theirs = thread.theirAddress.trim().toLowerCase();
  const domain = afterLastAt(theirs);
  if (domain === "") {
    return false;
  }
  const fromDomain = afterLastAt(from);
  if (from !== theirs && (fromDomain !== domain || isFreeMailDomain(domain))) {
    return false;
  }
  const { dmarc, spf, dkim } = email.verdicts;
  if (dmarc === "pass") {
    return true;
  }
  if (dmarc !== "gray" && dmarc !== "unknown") {
    return false;
  }
  const spfAligned = spf === "pass" && alignsWith(email.envelopeDomain, fromDomain);
  const dkimAligned =
    dkim === "pass" &&
    email.dkimDomains.length > 0 &&
    email.dkimDomains.every((signer) => alignsWith(signer, fromDomain));
  return spfAligned || dkimAligned;
}

/** The two facts of a stored dealer.message event, or of one stored before they were kept. */
export function authFactsOf(event: { envelopeDomain?: string; dkimDomains?: string[] }): {
  envelopeDomain: string | null;
  dkimDomains: readonly string[];
} {
  return { envelopeDomain: event.envelopeDomain ?? null, dkimDomains: event.dkimDomains ?? [] };
}
