// What is read and written in the database for the cars of a buyer's search (docs/listings.md,
// "Stored rows"). Every function takes the transaction it runs in, and says which role it
// needs. Inside the buyer's scope row security shows one customer's rows only, and the run
// role may insert rows, a first result's figure against similar cars among them, and change
// only status, shown_at, shown_seq and shown_price. What the scheduled check writes besides (a
// car's refreshed facts, when it was last seen, when it ends and the figure against similar
// cars on a row already stored) needs the owner role, which the check runs as.

import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, max, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Tx } from "../db/client.js";
import { type ListingOrigin, type ListingStatus, listings } from "../db/schema.js";
import type { RecallResult } from "../recalls/types.js";
import type { CleanListing } from "./types.js";

export type ListingRow = typeof listings.$inferSelect;

/** The desk's answer for one group of similar cars: how many, and their median price. */
export interface SimilarFigure {
  count: number;
  median: number | null;
}

/**
 * The recalls desk's answer for one model year, make and model, as a row stores it (the three
 * recall columns). A name the safety agency did not match is stored with a null count, so that
 * it is not asked again at every check and no flag is shown; a lookup that could not be made is
 * not stored at all.
 */
export interface StoredRecalls {
  recallCount: number | null;
  recallPark: boolean | null;
  recallsCheckedAt: Date;
}

/**
 * What a row stores of a recall lookup, or undefined when there was no answer to store. The
 * count is of campaigns listed for the model year, make and model (docs/recalls.md, rule 3),
 * never of recalls open on one car.
 */
export function recallsToStore(result: RecallResult): StoredRecalls | undefined {
  if (result.outcome === "listed") {
    return {
      recallCount: result.facts.campaigns,
      recallPark: result.facts.parkWarning,
      recallsCheckedAt: result.facts.checkedAt,
    };
  }
  if (result.outcome === "not_matched") {
    return { recallCount: null, recallPark: null, recallsCheckedAt: result.facts.checkedAt };
  }
  return undefined;
}

/**
 * The group a recall lookup is for: the model year, make and model exactly as stored. The
 * lookup asks with them as they are (docs/recalls.md, rule 5), so two spellings are two groups.
 */
export function recallGroupOf(car: { year: number; make: string; model: string }): string {
  return JSON.stringify([car.year, car.make, car.model]);
}

const DAY_MS = 86_400_000;
/** A car that was considered and not shown is deleted this long after it was last seen (rule 4). */
export const CONSIDERED_LIFE_MS = 7 * DAY_MS;
/** A car that was shown is deleted this long after it was last seen. */
export const SHOWN_LIFE_MS = 45 * DAY_MS;
/** And every car of a search is deleted this long after the search was ended. */
export const ENDED_SEARCH_LIFE_MS = 14 * DAY_MS;
/** How long the numbers of a list carry on into the next one. */
export const LIST_NUMBERS_CARRY_MS = 2 * DAY_MS;

/** When a row ends, from when it was last seen and whether it was ever shown. */
export function listingExpiry(lastSeenAt: Date, shown: boolean): Date {
  return new Date(lastSeenAt.getTime() + (shown ? SHOWN_LIFE_MS : CONSIDERED_LIFE_MS));
}

/** The cleaned facts of a car, as columns. The same for a new row and a refreshed one. */
function facts(listing: CleanListing) {
  return {
    provider: listing.provider,
    providerRef: listing.ref,
    year: listing.year,
    make: listing.make,
    model: listing.model,
    trim: listing.trim,
    bodyType: listing.bodyType,
    drivetrain: listing.drivetrain,
    fuelType: listing.fuelType,
    exteriorColor: listing.exteriorColor,
    baseExteriorColor: listing.baseExteriorColor,
    miles: listing.miles,
    price: listing.price,
    priceWithFees: listing.priceWithFees,
    estimatedDealerFees: listing.estimatedDealerFees,
    feeDisclosure: listing.feeDisclosure,
    daysOnMarket: listing.daysOnMarket,
    listedAt: listing.listedAt,
    inventoryType: listing.inventoryType,
    titleStatus: listing.titleStatus,
    previousUse: listing.previousUse,
    inventoryStatus: listing.inventoryStatus,
    stockNumber: listing.stockNumber,
    pageUrl: listing.pageUrl,
    photoUrl: listing.photoUrl,
    photoCount: listing.photoCount,
    dealerRef: listing.dealerRef,
    dealerName: listing.dealerName,
    dealerCity: listing.dealerCity,
    dealerState: listing.dealerState,
    distanceMiles: listing.distanceMiles,
  };
}

/**
 * Stores cars the desk returned for one search as `considered`, in the order given. A car
 * whose VIN this search already holds is left as it is and not returned: what a stored row
 * says is changed only by refreshListings. `origin` says where they came from: "saved" for a
 * search's first results, stored by the tool that saved it in the buyer's scope (the only
 * origin a run may store), and "check" for what a scheduled check found, as the owner role.
 *
 * `shownLife` names VINs to store with a shown car's life: a changed search's first results
 * that the buyer was shown under the search it replaces, which become shown when the change
 * takes effect (carryShown). The run role cannot change `expires_at` later, so it is set here.
 *
 * `similarFor` gives a car the figure against similar cars that the desk answered for its
 * group (rule 7), stored at insert: the tool that saves a search asks for it for the first
 * cards, and the run role may insert the figure but never update it. A car it gives nothing
 * for, and every car when it is left out, is stored with none.
 *
 * `recallsFor` gives a car the recalls desk's answer for its model year, make and model, stored
 * at insert in the same way: the run role may insert the three recall columns and never update
 * them, so a save's first results carry the answer from the start or never from the run.
 */
export async function storeListings(
  tx: Tx,
  customerId: string,
  searchId: string,
  found: readonly CleanListing[],
  now: Date,
  origin: ListingOrigin = "saved",
  options: {
    shownLife?: ReadonlySet<string>;
    similarFor?: (listing: CleanListing) => SimilarFigure | undefined;
    recallsFor?: (listing: CleanListing) => StoredRecalls | undefined;
  } = {},
): Promise<ListingRow[]> {
  if (found.length === 0) {
    return [];
  }
  const inserted = await tx
    .insert(listings)
    .values(
      found.map((listing) => {
        const similar = options.similarFor?.(listing);
        const recalls = options.recallsFor?.(listing);
        return {
          customerId,
          searchId,
          vin: listing.vin,
          ...facts(listing),
          status: "considered" as const,
          origin,
          firstSeenAt: now,
          lastSeenAt: now,
          expiresAt: listingExpiry(now, options.shownLife?.has(listing.vin) === true),
          ...(similar ? { similarMedian: similar.median, similarCount: similar.count } : {}),
          ...(recalls ?? {}),
        };
      }),
    )
    .onConflictDoNothing({ target: [listings.searchId, listings.vin] })
    .returning();
  // RETURNING gives rows in no promised order, so they are put back in the desk's.
  return found.flatMap((listing) => inserted.filter((row) => row.vin === listing.vin));
}

/**
 * Takes over, as a scheduled check's own find, the rows of these VINs that the reach shown before
 * paying kept (origin "reach"): each becomes a car the check found now, considered and of origin
 * "check", as storeListings would have stored it had the reach never run. Owner role only. Rows of
 * any other origin are left as they are.
 */
export async function adoptReachCars(
  tx: Tx,
  searchId: string,
  vins: readonly string[],
  now: Date,
): Promise<void> {
  if (vins.length === 0) {
    return;
  }
  await tx
    .update(listings)
    .set({
      origin: "check",
      status: "considered",
      firstSeenAt: now,
      lastSeenAt: now,
      expiresAt: listingExpiry(now, false),
    })
    .where(
      and(
        eq(listings.searchId, searchId),
        eq(listings.origin, "reach"),
        inArray(listings.vin, [...vins]),
      ),
    );
}

/**
 * Brings the stored rows of one search up to date with what a provider just returned for
 * them: the facts, when they were last seen and when they end. A car the provider answered
 * for is no longer missing, so its missing_since is cleared. A car whose model year, make or
 * model changed loses its stored recall answer, which was for the group it had. Rows are matched by VIN; a car
 * this search does not hold is skipped. The status is left to the caller. Owner role only:
 * the run role may not change these columns.
 */
export async function refreshListings(
  tx: Tx,
  searchId: string,
  found: readonly CleanListing[],
  now: Date,
): Promise<ListingRow[]> {
  const refreshed: ListingRow[] = [];
  for (const listing of found) {
    const [stored] = await tx
      .select({
        id: listings.id,
        shownAt: listings.shownAt,
        year: listings.year,
        make: listings.make,
        model: listings.model,
      })
      .from(listings)
      .where(and(eq(listings.searchId, searchId), eq(listings.vin, listing.vin)))
      .limit(1)
      .for("update");
    if (!stored) {
      continue;
    }
    // A recall answer is for one model year, make and model. When the provider now says the car
    // is of another, the answer kept would be another model year's recalls, so it is cleared in
    // the same write and the car is looked up again as its new group (the review of 2026-11-29).
    const regrouped = recallGroupOf(stored) !== recallGroupOf(listing);
    const [row] = await tx
      .update(listings)
      .set({
        ...facts(listing),
        lastSeenAt: now,
        missingSince: null,
        expiresAt: listingExpiry(now, stored.shownAt !== null),
        ...(regrouped ? { recallCount: null, recallPark: null, recallsCheckedAt: null } : {}),
      })
      .where(eq(listings.id, stored.id))
      .returning();
    if (row) {
      refreshed.push(row);
    }
  }
  return refreshed;
}

/**
 * Records the provider's median for similar cars (rule 7) on these rows. Owner role only.
 */
export async function recordSimilar(
  tx: Tx,
  ids: readonly string[],
  stats: { median: number | null; count: number },
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await tx
    .update(listings)
    .set({ similarMedian: stats.median, similarCount: stats.count })
    .where(inArray(listings.id, [...ids]));
}

/**
 * Records the recalls desk's answer for one model year, make and model on every row of one
 * search of that group that has none yet (docs/listings.md, "Red flags"). An answer once stored
 * is never replaced: only rows with no `recalls_checked_at` are written. Owner role only: the run
 * role may not update the three columns. Returns how many rows took it.
 */
export async function recordRecalls(
  tx: Tx,
  searchId: string,
  group: { year: number; make: string; model: string },
  answer: StoredRecalls,
): Promise<number> {
  const written = await tx
    .update(listings)
    .set(answer)
    .where(
      and(
        eq(listings.searchId, searchId),
        eq(listings.year, group.year),
        eq(listings.make, group.make),
        eq(listings.model, group.model),
        isNull(listings.recallsCheckedAt),
      ),
    )
    .returning({ id: listings.id });
  return written.length;
}

/**
 * The buyer's stored cars with these ids that have not run out, in the order the ids were
 * given. An id that is another customer's, unknown or run out is simply not in the answer,
 * so the caller compares the lengths. In the buyer's scope.
 */
export async function loadListings(
  tx: Tx,
  ids: readonly string[],
  now: Date,
): Promise<ListingRow[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await tx
    .select()
    .from(listings)
    .where(and(inArray(listings.id, [...ids]), gt(listings.expiresAt, now)));
  return ids.flatMap((id) => rows.filter((row) => row.id === id));
}

/** One search's stored cars that have not run out, newest first, optionally of some statuses. */
export async function searchListings(
  tx: Tx,
  searchId: string,
  now: Date,
  statuses?: readonly ListingStatus[],
): Promise<ListingRow[]> {
  return tx
    .select()
    .from(listings)
    .where(
      and(
        eq(listings.searchId, searchId),
        gt(listings.expiresAt, now),
        ...(statuses ? [inArray(listings.status, [...statuses])] : []),
      ),
    )
    .orderBy(desc(listings.listedAt), desc(listings.firstSeenAt), desc(listings.id));
}

/**
 * The number the next list of cars starts at: one more than the highest number a car was
 * shown with in the last two days, or 1. In the buyer's scope, so that it counts their lists
 * only.
 */
export async function nextListNumber(tx: Tx, now: Date): Promise<number> {
  const [row] = await tx
    .select({ highest: max(listings.shownSeq) })
    .from(listings)
    .where(
      and(
        isNotNull(listings.shownSeq),
        gt(listings.shownAt, new Date(now.getTime() - LIST_NUMBERS_CARRY_MS)),
      ),
    );
  const highest = row?.highest;
  return typeof highest === "number" && Number.isInteger(highest) && highest > 0 ? highest + 1 : 1;
}

/**
 * Called in the step that records a text as sent: only now has the buyer seen these cars,
 * at these prices and with these numbers. A car shown again takes the newer price and number,
 * because that is what the buyer last read; one shown again with no number (an alert's card)
 * keeps the number it had while that number still carries on (LIST_NUMBERS_CARRY_MS from when
 * it was last shown), so "the second one" still names it. Past that its number is cleared:
 * the next list starts again at 1, and two cars would both be "1". A car the buyer has since
 * been told is gone stays gone: another text, sent while this one was with the provider, said
 * so last. Run role or owner.
 */
export async function markListingsShown(
  tx: Tx,
  shown: readonly { id: string; price: number | null; seq: number | null }[],
  now: Date,
): Promise<void> {
  const carriedSince = new Date(now.getTime() - LIST_NUMBERS_CARRY_MS);
  for (const car of shown) {
    await tx
      .update(listings)
      .set({
        status: "shown",
        shownAt: now,
        // The shown_at read here is the one before this update.
        shownSeq:
          car.seq ??
          sql`case when ${listings.shownAt} > ${carriedSince.toISOString()}::timestamptz then ${listings.shownSeq} else null end`,
        shownPrice: car.price,
      })
      .where(and(eq(listings.id, car.id), ne(listings.status, "gone")));
  }
}

/**
 * The VINs of one search's cars the buyer has been shown that have not run out, each with when
 * it was last shown. A car told gone is not among them. In the buyer's scope.
 */
export async function shownVins(
  tx: Tx,
  searchId: string,
  now: Date,
): Promise<Map<string, Date | null>> {
  const rows = await tx
    .select({ vin: listings.vin, shownAt: listings.shownAt })
    .from(listings)
    .where(
      and(
        eq(listings.searchId, searchId),
        eq(listings.status, "shown"),
        gt(listings.expiresAt, now),
      ),
    );
  return new Map(rows.map((row) => [row.vin, row.shownAt]));
}

/**
 * Whether a number a car was shown with still carries on at `now`: list numbers carry on for
 * LIST_NUMBERS_CARRY_MS from when the car was last shown, and then the next list starts again
 * at 1 (nextListNumber), so an older number could be another car's.
 */
export function numberStillCarries(shownAt: Date | null, now: Date): boolean {
  return shownAt !== null && shownAt.getTime() > now.getTime() - LIST_NUMBERS_CARRY_MS;
}

/**
 * Carries the cars the buyer was shown under one search into the search that replaces it
 * (docs/searches.md, "A changed search"): each row of `to` still considered whose VIN has a
 * shown row in `from` that has not run out takes that row's status, when it was shown and the
 * price it was shown at, exactly as stored, and its number while that number still carries on
 * (numberStillCarries), as markListingsShown keeps one. So "number 2" still names the car and
 * the next list's numbers carry on past it; past two days the number is cleared, since the
 * next list starts again at 1 and two shown cars would otherwise both be "1". A price drop is
 * measured from the price last settled for the car. A gone row is neither read nor written: only shown rows are read and only
 * considered rows are written. One UPDATE ... FROM, which the run role may make, since it
 * writes only the four columns granted to it. Run role or owner.
 */
export async function carryShown(
  tx: Tx,
  carry: { from: string; to: string },
  now: Date,
): Promise<number> {
  const before = alias(listings, "shown_before");
  const carriedSince = new Date(now.getTime() - LIST_NUMBERS_CARRY_MS);
  const carried = await tx
    .update(listings)
    .set({
      status: "shown",
      shownAt: sql`${before.shownAt}`,
      shownSeq: sql`case when ${before.shownAt} > ${carriedSince.toISOString()}::timestamptz then ${before.shownSeq} else null end`,
      shownPrice: sql`${before.shownPrice}`,
    })
    .from(before)
    .where(
      and(
        eq(listings.searchId, carry.to),
        eq(listings.status, "considered"),
        eq(before.searchId, carry.from),
        eq(before.status, "shown"),
        gt(before.expiresAt, now),
        eq(before.vin, listings.vin),
        eq(before.customerId, listings.customerId),
      ),
    )
    .returning({ id: listings.id });
  return carried.length;
}

/**
 * Marks cars that were considered and left out as `passed`, so they are not offered again
 * (docs/alerts.md, rule 7). A car already shown stays shown. Run role or owner.
 */
export async function markListingsPassed(tx: Tx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await tx
    .update(listings)
    .set({ status: "passed" })
    .where(and(inArray(listings.id, [...ids]), eq(listings.status, "considered")));
}

/**
 * Settles price drops an alert left out (docs/alerts.md, rule 7): the price the buyer was last
 * told of moves to the price now, so the next drop is measured from there and this one is
 * not offered again. Only a shown car whose price is below the one it was shown at moves.
 * Run role or owner.
 */
export async function markDropsPassed(tx: Tx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await tx
    .update(listings)
    .set({ shownPrice: sql`${listings.price}` })
    .where(
      and(
        inArray(listings.id, [...ids]),
        eq(listings.status, "shown"),
        isNotNull(listings.price),
        lt(listings.price, listings.shownPrice),
      ),
    );
}

/**
 * Marks shown cars that a check reported as no longer listed as `gone`: in the step that
 * records the alert that told the buyer as sent, or when the alert left them out. Until then
 * they stay shown, and each check reports them again. Run role or owner.
 */
export async function markListingsGone(tx: Tx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await tx
    .update(listings)
    .set({ status: "gone" })
    .where(and(inArray(listings.id, [...ids]), eq(listings.status, "shown")));
}
