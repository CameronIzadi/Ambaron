// Whether an inbound email in a dealer's thread is the dealership's own (docs/dealers.md, "The
// written quote", rule 2). Mail to a thread's address is stored whoever sent it and marked with
// whether its sender is the thread's other side (senderMatches), but a quote, and a dealer's
// "stop", are taken only from the dealership. One small function, so the written quote and the
// dealer's no hold to the same rule: the lead joins this with piece 4's at the merge.

import type { DealerEmailVerdicts } from "../db/schema/pass.js";

/** What the rule reads of a stored inbound email. */
export interface SenderFacts {
  direction: "in" | "out";
  fromAddress: string;
  verdicts: DealerEmailVerdicts | null;
}

/** The domain of an address, lower case, or "" when it has none. */
function domainOf(address: string): string {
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
 * dealer or another address on that address's domain, and the provider authenticated it: DMARC
 * passed, or, where DMARC was not reported ("unknown"), SPF or DKIM passed. A DMARC that failed or
 * was gray is never made up for by SPF or DKIM, and an email with no verdicts is not the
 * dealership's. The written quotes' rights migration (drizzle/) holds the database to the same rule.
 */
export function isDealershipSender(email: SenderFacts, thread: { theirAddress: string }): boolean {
  if (email.direction !== "in" || email.verdicts === null) {
    return false;
  }
  const from = email.fromAddress.trim().toLowerCase();
  const theirs = thread.theirAddress.trim().toLowerCase();
  const domain = domainOf(theirs);
  if (domain === "" || (from !== theirs && domainOf(from) !== domain)) {
    return false;
  }
  const { dmarc, spf, dkim } = email.verdicts;
  if (dmarc === "pass") {
    return true;
  }
  return dmarc === "unknown" && (spf === "pass" || dkim === "pass");
}
