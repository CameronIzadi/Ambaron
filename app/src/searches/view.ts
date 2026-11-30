// What the model is shown of the buyer's searches and cars: stored values, so that it can
// name a search or a car by id. Everything here is data. A car's names come from a listings
// provider and were cleaned by the desk before they were stored (docs/listings.md, rule 1).

import { and, desc, gt, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { listings } from "../db/schema.js";
import type { ListingRow } from "../listings/store.js";
import type { SearchRow } from "./fields.js";

const DAY_MS = 86_400_000;
/** How far back a car counts as shown recently. */
const RECENT_MS = 14 * DAY_MS;

/** One search, as the model is shown it. */
export function searchForModel(row: SearchRow) {
  return {
    search_id: row.id,
    status: row.status,
    makes: row.makes,
    models: row.models,
    trims: row.trims,
    year_min: row.yearMin,
    year_max: row.yearMax,
    inventory: row.inventory,
    body_types: row.bodyTypes,
    drivetrains: row.drivetrains,
    fuel_types: row.fuelTypes,
    transmissions: row.transmissions,
    price_max: row.priceMax,
    miles_max: row.milesMax,
    colors: row.colors,
    exclude_colors: row.excludeColors,
    features: row.features,
    exclude_previous_use: row.excludePreviousUse,
    postal_code: row.postalCode,
    radius_miles: row.radiusMiles,
    wishes: row.wishes,
  };
}

/** One car in short, as the model is shown it in the state note. */
export function carForModel(row: ListingRow) {
  return {
    listing_id: row.id,
    search_id: row.searchId,
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim,
    price: row.price,
    miles: row.miles,
    status: row.status,
  };
}

/**
 * One car in full, as car_details hands it to the model, with its page address. `flags` is the
 * car's red flags in code's words, given only for a buyer whose plan has them; otherwise the key
 * is absent. With `recalls` true (for a buyer whose plan has red flags, flags worked out or not), the run gets
 * `recalls_listed_for_model_year`: the recalls listed for the car's model year as a fact of its
 * own, beside the flags and not one of them, so that the alert rule that weighs flags is never
 * fed it. The raw recall columns are never handed over.
 */
export function carDetailsForModel(
  row: ListingRow,
  flags?: readonly { code: string; words: string }[],
  recalls = false,
) {
  return {
    ...carForModel(row),
    number_shown_with: row.shownSeq,
    price_with_fees: row.priceWithFees,
    estimated_dealer_fees: row.estimatedDealerFees,
    fee_disclosure: row.feeDisclosure,
    price_when_shown: row.shownPrice,
    body_type: row.bodyType,
    drivetrain: row.drivetrain,
    fuel_type: row.fuelType,
    colour: row.baseExteriorColor,
    colour_name: row.exteriorColor,
    inventory_type: row.inventoryType,
    title_status: row.titleStatus,
    previous_use: row.previousUse,
    listed_at: row.listedAt?.toISOString() ?? null,
    days_on_market: row.daysOnMarket,
    dealer_name: row.dealerName,
    dealer_city: row.dealerCity,
    dealer_state: row.dealerState,
    distance_miles: row.distanceMiles,
    photo_count: row.photoCount,
    page_url: row.pageUrl,
    ...(flags === undefined ? {} : { flags: flags.map(({ code, words }) => ({ code, words })) }),
    ...(recalls ? { recalls_listed_for_model_year: recallsListedForModel(row) } : {}),
  };
}

/**
 * The recall campaigns the US safety agency lists for a car's model year, make and model, as
 * a model is given them when the buyer asks: the count, and `park_warning_among_them: true` only
 * when the stored mark says a do-not-drive or park-outside warning is among them. A mark that is
 * false or missing is inconclusive (docs/recalls.md: the agency's marks are missing on older
 * campaigns), so it is left out, never given as false, which a model would read as "no
 * warning" (the review of 2026-11-30). Null when the stored count is null or 0: a model handed
 * "0" says the car has no recalls, and the provider's own way of saying "none" has never been
 * seen from the live service (the lead's decision of 2026-11-30). Never a count of recalls open
 * on this car (docs/recalls.md, rule 3).
 */
export function recallsListedForModel(
  row: Pick<ListingRow, "recallCount" | "recallPark">,
): { count: number; park_warning_among_them?: true } | null {
  const count = row.recallCount;
  if (count === null || !Number.isSafeInteger(count) || count < 1) {
    return null;
  }
  return row.recallPark === true ? { count, park_warning_among_them: true } : { count };
}

/**
 * The cars shown to the buyer in the last two weeks, newest first, each once. A changed search
 * carries a shown car into a row of its own (docs/searches.md, "A changed search"), so one car
 * can have a row in the old search and one in the new, with the same number. Only one row a VIN
 * is given: the one the buyer was shown last, so its number is the one the buyer last read, and
 * of rows shown at the same moment (a carried row has its source's shown_at) the one first seen
 * latest, which is the live search's. So "number 2" names one car and one id. In the buyer's
 * scope.
 */
export async function recentlyShownCars(tx: Tx, now: Date, limit: number): Promise<ListingRow[]> {
  const recent = and(
    inArray(listings.status, ["shown", "gone"]),
    gt(listings.shownAt, new Date(now.getTime() - RECENT_MS)),
    gt(listings.expiresAt, now),
  );
  const latestOfEachCar = tx
    .selectDistinctOn([listings.vin], { id: listings.id })
    .from(listings)
    .where(recent)
    .orderBy(listings.vin, desc(listings.shownAt), desc(listings.firstSeenAt), desc(listings.id));
  return tx
    .select()
    .from(listings)
    .where(and(recent, inArray(listings.id, latestOfEachCar)))
    .orderBy(desc(listings.shownAt), desc(listings.shownSeq))
    .limit(limit);
}
