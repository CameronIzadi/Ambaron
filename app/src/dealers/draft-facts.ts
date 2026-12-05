// What a dealer's draft's slots are filled from (src/dealers/draft.ts), read from stored rows in the
// buyer's scope: the thread's car, its current quote, and the lowest current out-the-door total of
// another dealer of the same pass whose quote passes. Of another dealer only that figure is read:
// never its name, its address or which thread it is.

import { and, eq, ne } from "drizzle-orm";
import { passZipOf } from "../billing/pass-florida.js";
import type { Tx } from "../db/client.js";
import { dealerThreads } from "../db/schema/pass.js";
import { listings } from "../db/schema.js";
import { carName } from "../listings/wording.js";
import type { DraftFacts } from "./draft.js";
import { currentQuote, passes } from "./quote-facts.js";
import { threadQuotes } from "./quote-store.js";

/**
 * A thread's draft facts. `withZip` reads the buyer's ZIP code (passZipOf); a dealer's run's note
 * leaves it out, since nothing of the buyer's is in it, and the tool reads it when it fills.
 */
export async function draftFactsOf(
  tx: Tx,
  input: { customerId: string; threadId: string; withZip: boolean },
): Promise<DraftFacts> {
  const [thread] = await tx
    .select({ passId: dealerThreads.passId, listingId: dealerThreads.listingId })
    .from(dealerThreads)
    .where(eq(dealerThreads.id, input.threadId))
    .limit(1);
  const [car] = thread?.listingId
    ? await tx
        .select({
          year: listings.year,
          make: listings.make,
          model: listings.model,
          trim: listings.trim,
          vin: listings.vin,
          stockNumber: listings.stockNumber,
        })
        .from(listings)
        .where(eq(listings.id, thread.listingId))
        .limit(1)
    : [];
  const current = currentQuote(await threadQuotes(tx, input.threadId));
  return {
    car: car?.year && car.make && car.model ? carName(car) : null,
    vin: car?.vin ?? null,
    stock: car?.stockNumber ?? null,
    zip: input.withZip ? ((await passZipOf(tx, input.customerId)) ?? null) : null,
    quoteTotalCents: current?.statedTotalCents ?? null,
    quoteLines: (current?.lines ?? []).map((line) => ({ label: line.label, cents: line.cents })),
    otherBestTotalCents: thread?.passId
      ? await otherBestTotal(tx, thread.passId, input.threadId)
      : null,
  };
}

/**
 * The lowest current out-the-door total, in cents, among the pass's other threads whose current
 * quote passes (itemised, adds up, a stated total); null when none has one.
 */
async function otherBestTotal(tx: Tx, passId: string, threadId: string): Promise<number | null> {
  const others = await tx
    .select({ id: dealerThreads.id })
    .from(dealerThreads)
    .where(and(eq(dealerThreads.passId, passId), ne(dealerThreads.id, threadId)));
  let best: number | null = null;
  for (const other of others) {
    const quote = currentQuote(await threadQuotes(tx, other.id));
    if (quote && passes(quote)) {
      const total = quote.statedTotalCents as number;
      best = best === null ? total : Math.min(best, total);
    }
  }
  return best;
}
