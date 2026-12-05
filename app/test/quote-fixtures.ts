// A buyer, a dealer's thread and the dealer's emails, as the tests of written quotes need them.
// Every dealer, buyer, address and car here is invented. The run's claim on its event is real:
// the event is stored as being processed, so the store's renewal of the claim works as a run's.

import { eq } from "drizzle-orm";
import type { Database } from "../src/db/client.js";
import { type DealerEmailVerdicts, dealerEmails } from "../src/db/schema/pass.js";
import { customers, events, listings, searches } from "../src/db/schema.js";
import { type Claim, customerScope, type Scope, systemRun } from "../src/db/scope.js";
import type { QuoteLine } from "../src/dealers/quotes.js";
import { domainOf } from "../src/dealers/sender.js";
import { openThread } from "../src/dealers/threads.js";

export const NOW = new Date("2026-11-29T17:00:00Z");
export const VIN = "1HGCV1F30PA000123";
export const DEALER = "sales@coral-springs-honda.example";

/** The contract's example quote, as printed: it adds up, and its tax is in the range. */
export const PRINTED: QuoteLine[] = [
  { kind: "price", label: "Selling price", cents: 2_850_000 },
  { kind: "dealer_fee", label: "Dealer fee", cents: 99_900 },
  { kind: "add_on", label: "Protection package", cents: 49_500 },
  { kind: "tax", label: "Sales tax", cents: 184_900 },
  { kind: "state_fee", label: "Tag and title", cents: 33_800 },
];
export const PRINTED_TOTAL = 3_218_100;
/** The email's own words, holding every amount above and the car's VIN. */
export const QUOTE_TEXT = `Thanks for asking. Your quote for VIN ${VIN}:
Selling price $28,500.00
Dealer fee $999.00
Protection package $495.00
Sales tax $1,849.00
Tag and title $338.00
Out the door: $32,181.00.`;

const PASS: DealerEmailVerdicts = {
  spam: "pass",
  virus: "pass",
  spf: "pass",
  dkim: "pass",
  dmarc: "pass",
};

let counter = 0;
export const unique = (prefix: string) => {
  counter += 1;
  return `${prefix}-${counter}`;
};

export interface Buyer {
  /** The buyer's scope as the run role, with no claim: for the fixtures' own writes and reads. */
  scope: Scope;
  /** The run's hold on the event of its dealer email. */
  claim: Claim;
  /** The buyer's scope as the run has it, with its claim. */
  runScope: Scope;
  threadId: string;
  ourAddress: string;
  eventId: string;
  emailId: string;
  listingId: string;
  searchId: string;
}

/** A dealer.message event of the buyer's, being processed by a run on its first attempt. */
async function addEvent(database: Database, customerId: string, to: string): Promise<string> {
  const [event] = await systemRun(database.db, (tx) =>
    tx
      .insert(events)
      .values({
        customerId,
        type: "dealer.message",
        source: "test",
        dedupeKey: unique("dealer-event"),
        trust: "dealer",
        payload: { to },
        status: "processing",
        attempts: 1,
        claimedAt: NOW,
      })
      .returning({ id: events.id }),
  );
  return event?.id ?? "";
}

/** An inbound email of the thread's, resting on its own dealer.message event. */
export async function addInbound(
  database: Database,
  scope: Scope,
  threadId: string,
  to: string,
  over: {
    text?: string;
    from?: string;
    verdicts?: DealerEmailVerdicts | null;
    theirAddress?: string;
    /** The envelope sender's domain; the From address's own domain unless given. */
    envelopeDomain?: string | null;
    /** The DKIM signatures' domains; one, the From address's own domain, unless given. */
    dkimDomains?: string[];
  } = {},
): Promise<{ eventId: string; emailId: string }> {
  const eventId = await addEvent(database, scope.customerId, to);
  const fromDomain = domainOf(over.from ?? DEALER);
  const [email] = await scope.run((tx) =>
    tx
      .insert(dealerEmails)
      .values({
        customerId: scope.customerId,
        threadId,
        direction: "in",
        fromAddress: over.from ?? DEALER,
        toAddress: to,
        subject: "Re: 2023 Honda CR-V EX-L",
        text: over.text ?? QUOTE_TEXT,
        attachments: [
          { ref: "ses:abc:1", name: "quote.pdf", contentType: "application/pdf", bytes: 4_000 },
          { ref: "ses:abc:2", name: "order.jpg", contentType: "image/jpeg", bytes: 9_000 },
        ],
        eventId,
        verdicts: over.verdicts === undefined ? PASS : over.verdicts,
        envelopeDomain: over.envelopeDomain === undefined ? fromDomain : over.envelopeDomain,
        dkimDomains: over.dkimDomains ?? [fromDomain],
        senderMatches: (over.from ?? DEALER) === (over.theirAddress ?? DEALER),
        afterClose: false,
      })
      .returning({ id: dealerEmails.id }),
  );
  return { eventId, emailId: email?.id ?? "" };
}

/** A stored car of the buyer's, in a Miami-Dade search, at a Florida dealer, for $28,500. */
export async function addListing(
  database: Database,
  customerId: string,
  over: Partial<typeof listings.$inferInsert> = {},
): Promise<{ listingId: string; searchId: string }> {
  return systemRun(database.db, async (tx) => {
    const [search] = await tx
      .insert(searches)
      .values({ customerId, postalCode: "33101" })
      .returning({ id: searches.id });
    const [car] = await tx
      .insert(listings)
      .values({
        customerId,
        searchId: search?.id ?? "",
        provider: "stand-in",
        providerRef: unique("ref"),
        vin: VIN,
        year: 2023,
        make: "Honda",
        model: "CR-V",
        trim: "EX-L",
        price: 28_500,
        dealerName: "Coral Springs Honda",
        dealerState: "FL",
        expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
        ...over,
      })
      .returning({ id: listings.id, searchId: listings.searchId });
    return { listingId: car?.id ?? "", searchId: car?.searchId ?? "" };
  });
}

/** A buyer with a thread, one dealer email with the example quote, and the car it names. */
export async function newBuyer(
  database: Database,
  over: {
    text?: string;
    from?: string;
    verdicts?: DealerEmailVerdicts | null;
    vin?: string;
    /** The thread's dealer address, when not DEALER. */
    theirAddress?: string;
    envelopeDomain?: string | null;
    dkimDomains?: string[];
  } = {},
): Promise<Buyer> {
  const [customer] = await systemRun(database.db, (tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  const customerId = customer?.id ?? "";
  const scope = customerScope(database.db, customerId);
  // Opened as the owner, as openDealerThread opens a pass's thread: a run may not insert one.
  const theirAddress = over.theirAddress ?? DEALER;
  const thread = await systemRun(database.db, (tx) =>
    openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress,
      domain: "deals.example.org",
    }),
  );
  const { eventId, emailId } = await addInbound(database, scope, thread.id, thread.ourAddress, {
    ...over,
    from: over.from ?? theirAddress,
  });
  const { listingId, searchId } = await addListing(database, customerId, {
    ...(over.vin ? { vin: over.vin } : {}),
  });
  const claim: Claim = { eventId, attempt: 1, now: () => NOW };
  return {
    scope,
    claim,
    runScope: customerScope(database.db, customerId, claim),
    threadId: thread.id,
    ourAddress: thread.ourAddress,
    eventId,
    emailId,
    listingId,
    searchId,
  };
}

/** Takes a run's event over, as a second worker would after the first went quiet. */
export async function takeOver(database: Database, eventId: string): Promise<void> {
  await systemRun(database.db, (tx) =>
    tx.update(events).set({ attempts: 2, claimedAt: NOW }).where(eq(events.id, eventId)),
  );
}
