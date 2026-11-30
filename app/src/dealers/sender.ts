// Whether an inbound email in a dealer's thread is the dealership's own (docs/dealers.md, rule 23).
// Mail to a thread's address is stored whoever sent it and marked with whether its sender is the
// thread's other side (senderMatches), but a quote, a dealer's "stop" for every buyer and a
// dealer's yes to future requests are taken only from the dealership. One function, so the written
// quote, the dealer's no and the thread's opt-in hold to the same rule; the database holds a
// quote to it as well (dealer_quotes_rest_on_email).

import type { DealerEmailVerdicts } from "../db/schema/pass.js";

/** What the rule reads of an inbound email, stored or as its event carries it. */
export interface SenderFacts {
  direction: "in" | "out";
  fromAddress: string;
  verdicts: DealerEmailVerdicts | null;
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
 * True when an inbound email is the dealership's: it came from the thread's own address of the
 * dealer, or from another address on exactly that address's domain; and the provider authenticated it: DMARC passed,
 * or, where DMARC was not reported ("unknown"), SPF or DKIM passed. A DMARC that failed or was
 * gray is never made up for by SPF or DKIM, and an email with no verdicts is not the dealership's.
 */
export function isDealershipSender(email: SenderFacts, thread: { theirAddress: string }): boolean {
  if (email.direction !== "in" || email.verdicts === null) {
    return false;
  }
  const from = email.fromAddress.trim().toLowerCase();
  const theirs = thread.theirAddress.trim().toLowerCase();
  const domain = domainOf(theirs);
  if (domain === "") {
    return false;
  }
  if (from !== theirs && domainOf(from) !== domain) {
    return false;
  }
  const { dmarc, spf, dkim } = email.verdicts;
  if (dmarc === "pass") {
    return true;
  }
  return dmarc === "unknown" && (spf === "pass" || dkim === "pass");
}
