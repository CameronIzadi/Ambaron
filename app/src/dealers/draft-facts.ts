// What a dealer's draft's slots are filled from (src/dealers/draft.ts), read from stored rows in the
// buyer's scope: the thread's car, its current quote, and the lowest current out-the-door total of
// another dealer of the same pass whose quote passes. A quote gives a slot a figure only when its
// amounts were found in the dealer's own words (source check `amounts_in_text`). Of another dealer
// draftFactsOf reads that figure only, never its name, address or thread; and the names a draft may not hold
// (draftBannedNames) are read by the tool to refuse a draft and are never given to the model.

import { and, eq, ne } from "drizzle-orm";
import { passZipOf } from "../billing/pass-florida.js";
import type { Tx } from "../db/client.js";
import { dealers, dealerThreads } from "../db/schema/pass.js";
import { customerCards, listings } from "../db/schema.js";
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
  // A figure goes in a slot only from a quote whose amounts code found in the dealer's own words:
  // a total the model recorded that the email does not hold is never a negotiation fact.
  const latest = currentQuote(await threadQuotes(tx, input.threadId));
  const current = latest && fromTheEmail(latest) ? latest : null;
  const best = thread?.passId ? await otherBest(tx, thread.passId, input.threadId) : null;
  return {
    car: car?.year && car.make && car.model ? carName(car) : null,
    vin: car?.vin ?? null,
    stock: car?.stockNumber ?? null,
    zip: input.withZip ? ((await passZipOf(tx, input.customerId)) ?? null) : null,
    quoteTotalCents: current?.statedTotalCents ?? null,
    quoteLines: (current?.lines ?? []).map((line) => ({ label: line.label, cents: line.cents })),
    otherBestTotalCents: best?.totalCents ?? null,
    quoteId: current?.id ?? null,
    otherBestQuoteId: best?.id ?? null,
  };
}

/**
 * The names a draft may not hold (checkDraft's `banned`): the buyer's stored name when their card
 * has one, and the name of every other dealer of the pass, from the dealer list and from the
 * stored listing. Read by the tool to refuse, never given to the model.
 */
export async function draftBannedNames(tx: Tx, input: { threadId: string }): Promise<string[]> {
  const names = new Set<string>();
  const [card] = await tx.select({ data: customerCards.data }).from(customerCards).limit(1);
  const name = card?.data.name;
  if (typeof name === "string" && name.trim() !== "") {
    names.add(name.trim());
  }
  const [thread] = await tx
    .select({ passId: dealerThreads.passId })
    .from(dealerThreads)
    .where(eq(dealerThreads.id, input.threadId))
    .limit(1);
  if (thread?.passId) {
    const others = await tx
      .select({ dealer: dealers.name, listed: listings.dealerName })
      .from(dealerThreads)
      .leftJoin(dealers, eq(dealers.id, dealerThreads.dealerId))
      .leftJoin(listings, eq(listings.id, dealerThreads.listingId))
      .where(and(eq(dealerThreads.passId, thread.passId), ne(dealerThreads.id, input.threadId)));
    for (const other of others) {
      for (const value of [other.dealer, other.listed]) {
        if (value && value.trim() !== "") {
          names.add(value.trim());
        }
      }
    }
  }
  return [...names];
}

/** Whether code found a quote's amounts in the email's own words (its source check). */
const fromTheEmail = (quote: { sourceCheck: string }) => quote.sourceCheck === "amounts_in_text";

/**
 * The lowest current out-the-door total, in cents, among the pass's other threads whose current
 * quote passes (itemised, adds up, a stated total) and whose amounts code found in the email's own
 * words, with that quote's id; null when none has one.
 */
async function otherBest(
  tx: Tx,
  passId: string,
  threadId: string,
): Promise<{ totalCents: number; id: string } | null> {
  const others = await tx
    .select({ id: dealerThreads.id })
    .from(dealerThreads)
    .where(and(eq(dealerThreads.passId, passId), ne(dealerThreads.id, threadId)));
  let best: { totalCents: number; id: string } | null = null;
  for (const other of others) {
    const quote = currentQuote(await threadQuotes(tx, other.id));
    if (quote && passes(quote) && fromTheEmail(quote)) {
      const total = quote.statedTotalCents as number;
      if (best === null || total < best.totalCents) {
        best = { totalCents: total, id: quote.id };
      }
    }
  }
  return best;
}
