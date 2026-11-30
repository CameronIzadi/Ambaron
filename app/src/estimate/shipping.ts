// What shipping one car typically costs inside Florida, by distance, each figure with its
// source and the day it was read (docs/estimate.md, "Shipping across distance"). Long distance
// adds it to a full out-the-door estimate as a line of its own, so that a far-away car's card
// can show one all-in number. No shipper is asked and nothing is booked: the figure is what
// such a haul typically costs, from published rates, never an offer.
//
// The bands are for one ordinary running car or SUV on an open carrier, door to door, between
// Florida metros, with a flexible pickup window. Everything here was read on 2026-11-29 from
// public pages (the research of that day, features-shipping-rates.md, not committed).
//
// Why three flat bands and not a rate per mile: published figures do not fit a per-mile line
// for short hauls. Per-mile rates give $152 to $292 for 100 miles, below what any broker's own
// data shows people paid, and Sherpa's in-state prices are almost flat from 200 to 350 miles
// ($475 to $625), rising only past that. So a floor, then a slow rise, then the Panhandle.
//
// How much the sources weigh: the three main ones (Sherpa, SGT and Ship A Car) are brokers that
// sell the service, each publishing what its own customers paid; none says how many shipments
// its figures rest on, so each is one company's mix and not the market. Move.org's quotes are
// the independent check, and they are quotes, not prices paid. SGT reports carriers' pay a mile
// up about a third year on year by mid-2026, so the table is read again each November, with
// the tax table (florida.ts).

import type { DollarRange, ExtraLine, FigureSource, Sourced } from "./types.js";

const READ_ON = "2026-11-29";

const read = (citation: string): FigureSource => ({ citation, readOn: READ_ON });

/** The four sources the bands rest on, each as read that day. */
export const SHIPPING_SOURCES = {
  sherpa: read(
    'Sherpa Auto Transport, Florida to Florida routes, sherpaautotransport.com/routes/florida-to-florida ("Prices updated November 2026"): its own shipments of the past 12 months on 15 in-state lanes, open carrier, no count given',
  ),
  sgt: read(
    "SGT Auto Transport, The State of Auto Transport 2026 (published 2026-08-26, updated 2026-09-09), sgtautotransport.com: its own completed single-vehicle open shipments, 2025-08-01 to 2026-07-31, no count given",
  ),
  shipACar: read(
    "Ship A Car, Inc., What is the Average Cost to Ship a Car Per Mile? (updated 2026-09-05) and Should you drive or ship your car (updated 2026-10-01), shipacarinc.com: the median of its own dispatched bookings over the last twelve months, no count given",
  ),
  moveOrg: read(
    "Move.org, vehicle transport costs (2026-10-06), move.org/vehicle-transport-costs: more than 800 quotes from more than 13 car shipping companies, the independent check",
  ),
} as const;

/** One band: the distances it covers, in whole miles, and what such a haul typically costs. */
export interface ShippingBand {
  /** The first mile of the band. The setting SHIPPING_FROM_MILES may start the bands later. */
  fromMiles: number;
  /** The last mile of the band, or null for the last band, which has no end. */
  toMiles: number | null;
  cost: Sourced<DollarRange>;
}

/**
 * The three bands, nearest first. Each band's citation names the published points it rests on;
 * every point is from one of SHIPPING_SOURCES. The miles in the sources are road miles.
 */
export const SHIPPING_BANDS: readonly ShippingBand[] = [
  {
    fromMiles: 150,
    toMiles: 250,
    cost: {
      value: { low: 350, high: 625 },
      source: read(
        "Sherpa Auto Transport, Florida to Florida routes (prices updated November 2026): in-state lanes of 200 to 237 miles at $475 to $600; Ship A Car, Inc. (updated 2026-10-01): the middle half of its own open-carrier bookings under 300 miles, $350 to $550; checked against Move.org (2026-10-06): a 94-mile quote of $404",
      ),
    },
  },
  {
    fromMiles: 251,
    toMiles: 450,
    cost: {
      value: { low: 450, high: 850 },
      source: read(
        "Sherpa Auto Transport, Florida to Florida routes (prices updated November 2026): in-state lanes of 265 to 352 miles at $475 to $625; SGT Auto Transport, The State of Auto Transport 2026: $2.04 a mile for 100 to 499 miles, about $623 at its average of 332 miles; Ship A Car, Inc. (updated 2026-09-05): typically about $650 for 300 to 600 miles; the high end left room for a northbound lane and the 2026 rise in carriers' pay",
      ),
    },
  },
  {
    fromMiles: 451,
    toMiles: null,
    cost: {
      value: { low: 600, high: 1_000 },
      source: read(
        "Sherpa Auto Transport, Florida to Florida routes (prices updated November 2026): Tallahassee to Miami, 485 miles, $575 to $650; Miami to Tallahassee, 483 miles, $725 to $1,000; Miami to Pensacola, 677 miles, $750 to $925; SGT Auto Transport, The State of Auto Transport 2026: $1.30 a mile for 500 to 749 miles; checked against Move.org (2026-10-06): a Honda CR-V over 500 miles quoted at $743",
      ),
    },
  },
];

/**
 * Whether a line's source is one of this table's own bands: the very source object shippingLine
 * gives its line, which the estimator keeps on the line. The wording names a line a typical haul,
 * and says it is untaxed, only by this test, so another caller's line with a citation of its own
 * (a taxed dealer delivery, say) is never worded as the table's (the review of 2026-11-30).
 */
export function isShippingTableSource(source: FigureSource): boolean {
  return SHIPPING_BANDS.some((band) => band.cost.source === source);
}

/** The range SHIPPING_FROM_MILES may take (src/config.ts holds the setting itself). */
export const SHIPPING_FROM_MILES_MIN = 50;
export const SHIPPING_FROM_MILES_MAX = 500;

/**
 * Whether a stored distance can be read at all: a finite number of miles, not negative. A car
 * whose distance is not known cannot be said to need no shipping, only to have none counted, so
 * a comparison holds no such car's total against another's (compare-tool.ts).
 */
export function isKnownDistance(distanceMiles: number | null | undefined): distanceMiles is number {
  return typeof distanceMiles === "number" && Number.isFinite(distanceMiles) && distanceMiles >= 0;
}

/**
 * The band for a car at a distance, with shipping starting at `fromMiles` (SHIPPING_FROM_MILES),
 * or undefined when there is none. The distance is the one the listing stores, from the buyer's
 * ZIP code, and may be a fraction or missing: it is rounded to whole miles as the card rounds it
 * ("250 miles away"), so the band always agrees with the distance the buyer reads. A car nearer
 * than `fromMiles` has no band: the buyer can fetch it. `fromMiles` only moves where the bands
 * start: below 150 it stretches the first band down to it, and above a band's first mile it cuts
 * that band short (200 leaves the first band 200 to 250; 300 starts inside the second band).
 * The distance is probably straight-line and the sources' miles are road miles; no correction is
 * applied (docs/estimate.md, "Shipping across distance").
 */
export function shippingBand(
  distanceMiles: number | null | undefined,
  fromMiles: number,
): ShippingBand | undefined {
  if (
    !Number.isSafeInteger(fromMiles) ||
    fromMiles < SHIPPING_FROM_MILES_MIN ||
    fromMiles > SHIPPING_FROM_MILES_MAX
  ) {
    // The setting is checked when the settings are read, so this is a fault in the caller.
    throw new RangeError("shipping starts at a whole number of miles from 50 to 500");
  }
  if (!isKnownDistance(distanceMiles)) {
    return undefined;
  }
  const miles = Math.round(distanceMiles);
  if (miles < fromMiles) {
    return undefined;
  }
  return SHIPPING_BANDS.find((band) => band.toMiles === null || miles <= band.toMiles);
}

/**
 * The shipping line of a full estimate for a car at a distance, or undefined when there is none
 * (shippingBand). It is never taxed: the line assumes an independent shipper that the buyer
 * books and pays directly, which is not part of the dealer's sale. A dealer's own delivery
 * charge would be taxed, and this line is not one.
 */
export function shippingLine(
  distanceMiles: number | null | undefined,
  fromMiles: number,
): ExtraLine | undefined {
  const band = shippingBand(distanceMiles, fromMiles);
  // The band's source goes with the line, so the estimate marks it as the table's and the
  // wording names it as a typical haul from the line itself.
  return band === undefined
    ? undefined
    : {
        kind: "shipping",
        low: band.cost.value.low,
        high: band.cost.value.high,
        taxed: false,
        source: band.cost.source,
      };
}
