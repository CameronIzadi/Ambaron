// Step 4: owner agent. The owner's savings (docs/owner-agent.md, "The yearly tally"): counted by
// code alone, from two figures code holds and one event it recorded, and never from a model's word.
//
// A saving is the owner's own estimate for a job (shop_estimates, the amount they said they were
// quoted elsewhere, checked against their own words when it was noted) less the lowest price a
// shop quoted through the shop-call port for that same search, counted once that shop is booked
// through Ambaron (a `booked` outcome of a call from the same search). This follows Rocket Money's
// and Trim's practice of counting only a saving that happened, against the price before it (the
// research file of step 4, owner agent); counting at the booking and not at payment rests on
// nothing found, because nothing tells Ambaron what the owner paid.
//
// `recordSavingOnBooking` runs in the shop store's own owner transaction, the one that records the
// call's outcome (ShopStore.recordOutcome's afterOutcome), so a saving is written with its booking
// or not at all; it is keyed to the search (one saving a job), so a repeat changes nothing. The
// run role reads the rows and writes none (drizzle/0095_owner_agent_rights.sql).

import { and, asc, desc, eq, gte, lt } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { ownerSavings, shopEstimates } from "../db/schema/household.js";
import { shopCallAsks, shopCalls, shopSearches, shops } from "../db/schema/shops.js";
import type { ShopCallOutcome } from "../shops/caller.js";
import type { CallRow } from "../shops/store.js";

/** A quoted amount code takes: whole cents above nothing and below $100,000, as outcomeWords does. */
export function usableAmount(amountCents: unknown): number | null {
  return typeof amountCents === "number" &&
    Number.isSafeInteger(amountCents) &&
    amountCents > 0 &&
    amountCents < 10_000_000
    ? amountCents
    : null;
}

/** The UTC day, YYYY-MM-DD. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Records the saving a booking makes, when there is one: the owner's newest estimate for the
 * booked call's search above the lowest amount that shop quoted for the same search. Owner role,
 * in the caller's transaction; nothing when the call is not from the owner's own thread, not
 * booked, or either figure is missing.
 */
export async function recordSavingOnBooking(
  tx: Tx,
  call: CallRow,
  outcome: ShopCallOutcome,
  now: Date,
): Promise<"counted" | "none"> {
  if (outcome.kind !== "booked" || call.askId === null) {
    return "none";
  }
  const [ask] = await tx
    .select({ searchId: shopCallAsks.searchId })
    .from(shopCallAsks)
    .where(and(eq(shopCallAsks.id, call.askId), eq(shopCallAsks.customerId, call.customerId)))
    .limit(1);
  if (!ask) {
    return "none";
  }
  const [estimate] = await tx
    .select({ amountCents: shopEstimates.amountCents })
    .from(shopEstimates)
    .where(
      and(eq(shopEstimates.customerId, call.customerId), eq(shopEstimates.searchId, ask.searchId)),
    )
    .orderBy(desc(shopEstimates.createdAt), desc(shopEstimates.id))
    .limit(1);
  if (!estimate) {
    return "none";
  }
  // The same shop's quotes for this search, from any of its asks: a price first, a booking later.
  const quotes = await tx
    .select({ id: shopCalls.id, outcome: shopCalls.outcome })
    .from(shopCalls)
    .innerJoin(shopCallAsks, eq(shopCallAsks.id, shopCalls.askId))
    .where(
      and(
        eq(shopCalls.customerId, call.customerId),
        eq(shopCalls.shopId, call.shopId),
        eq(shopCalls.outcomeKind, "quoted"),
        eq(shopCallAsks.searchId, ask.searchId),
        eq(shopCallAsks.customerId, call.customerId),
      ),
    )
    .orderBy(asc(shopCalls.outcomeAt), asc(shopCalls.id));
  let lowest: { id: string; amountCents: number } | undefined;
  for (const quote of quotes) {
    const amount = usableAmount((quote.outcome as { amountCents?: unknown } | null)?.amountCents);
    if (amount !== null && (lowest === undefined || amount < lowest.amountCents)) {
      lowest = { id: quote.id, amountCents: amount };
    }
  }
  if (!lowest || lowest.amountCents >= estimate.amountCents) {
    return "none";
  }
  const inserted = await tx
    .insert(ownerSavings)
    .values({
      customerId: call.customerId,
      kind: "shop_quote",
      searchId: ask.searchId,
      bookedCallId: call.id,
      quotedCallId: lowest.id,
      baselineCents: estimate.amountCents,
      paidCents: lowest.amountCents,
      savedCents: estimate.amountCents - lowest.amountCents,
      countedOn: utcDay(now),
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: ownerSavings.id });
  return inserted.length > 0 ? "counted" : "none";
}

/** One saving as the tally shows it. */
export interface SavingShown {
  job: string;
  vehicle: { modelYear: number; make: string; model: string; trim: string | null };
  shop: string;
  baselineCents: number;
  paidCents: number;
  savedCents: number;
  countedOn: string;
}

/** The savings counted in one calendar year (UTC), oldest first, read in the caller's scope. */
export async function savingsInYear(
  tx: Tx,
  customerId: string,
  year: number,
): Promise<SavingShown[]> {
  const rows = await tx
    .select({
      job: shopSearches.job,
      modelYear: shopSearches.modelYear,
      make: shopSearches.make,
      model: shopSearches.model,
      trim: shopSearches.trim,
      shop: shops.name,
      baselineCents: ownerSavings.baselineCents,
      paidCents: ownerSavings.paidCents,
      savedCents: ownerSavings.savedCents,
      countedOn: ownerSavings.countedOn,
    })
    .from(ownerSavings)
    .innerJoin(
      shopSearches,
      and(
        eq(shopSearches.id, ownerSavings.searchId),
        eq(shopSearches.customerId, ownerSavings.customerId),
      ),
    )
    .innerJoin(
      shopCalls,
      and(
        eq(shopCalls.id, ownerSavings.bookedCallId),
        eq(shopCalls.customerId, ownerSavings.customerId),
      ),
    )
    .innerJoin(shops, eq(shops.id, shopCalls.shopId))
    .where(
      and(
        eq(ownerSavings.customerId, customerId),
        gte(ownerSavings.countedOn, `${year}-01-01`),
        lt(ownerSavings.countedOn, `${year + 1}-01-01`),
      ),
    )
    .orderBy(asc(ownerSavings.countedOn), asc(ownerSavings.createdAt));
  return rows.map((row) => ({
    job: row.job,
    vehicle: { modelYear: row.modelYear, make: row.make, model: row.model, trim: row.trim },
    shop: row.shop,
    baselineCents: row.baselineCents,
    paidCents: row.paidCents,
    savedCents: row.savedCents,
    countedOn: row.countedOn,
  }));
}
