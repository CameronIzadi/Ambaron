// Whether an email in a dealer's thread is from the dealership (docs/dealers.md, "A dealer's no").
// One rule, in one place, for every step that lets a dealer's email decide something beyond its
// own thread: today a dealer's no for every buyer, and a dealer's yes to future requests.

/** The part of an address after its last "@", lower case, or "" for something that is not one. */
export function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at < 1
    ? ""
    : address
        .slice(at + 1)
        .trim()
        .toLowerCase();
}

/**
 * Whether an email's sender is the dealership of its thread: the provider's DMARC verdict on the
 * email, as the router stored it, is a pass; and the sender's address is the thread's dealer
 * address, or on exactly the same domain as it (compared lower case, the whole domain), as a
 * colleague at the dealership writes from.
 *
 * DMARC alone is taken, because it is the one verdict that says the From address's own domain
 * vouched for the email: SES's SPF verdict is about the envelope's sender and its DKIM verdict
 * about any signature, neither tied to the From domain, and the reader keeps neither the alignment
 * nor the signing domain (src/dealers/ses-inbound.ts). So a dealership whose domain publishes no
 * DMARC policy (SES's GRAY), and an email whose DMARC failed or was not reported, is not taken for
 * the dealership's.
 */
export function isDealershipSender(
  email: { from: string; verdicts?: { dmarc?: string | undefined } | undefined },
  thread: { theirAddress: string },
): boolean {
  if (email.verdicts?.dmarc !== "pass") {
    return false;
  }
  const from = email.from.trim().toLowerCase();
  const theirs = thread.theirAddress.trim().toLowerCase();
  const domain = domainOf(from);
  return from === theirs || (domain !== "" && domain === domainOf(theirs));
}
