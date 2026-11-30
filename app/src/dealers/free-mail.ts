// The one list of free mail domains (docs/dealers.md, rule 23): domains anyone can have an
// address on. The site reader takes an address on one only as a published sales address, and the
// sender rule takes only a dealer's exact address on one, never another on the same service. The
// dealer list's rights migration holds the same list in the database's sender rule
// (dealer_sender_is_dealership); test/dealers-sender.test.ts compares the two, so they are changed
// together.

export const FREE_MAIL_DOMAINS: readonly string[] = [
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "aol.com",
  "icloud.com",
  "me.com",
  "comcast.net",
  "att.net",
  "proton.me",
  "protonmail.com",
];

const FREE = new Set(FREE_MAIL_DOMAINS);

/** Whether a domain, compared lower case, is a free mail service's. */
export function isFreeMailDomain(domain: string): boolean {
  return FREE.has(domain.trim().toLowerCase());
}
