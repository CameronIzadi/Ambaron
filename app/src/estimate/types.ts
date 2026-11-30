// The seam to the out-the-door estimate: the list price of a car plus what the buyer would
// pay on top of it, worked out without contacting a dealer. It is read by the line on every
// card (the plan's features), by long distance, which adds the cost of shipping as a line of
// its own, and by the Buying Pass, which holds a dealer's written quote against what the tax
// should be.
//
// Only types, and the check every estimate must pass, live here. The real table of
// Florida's figures and the real arithmetic are the plan's features' to write, in a file of
// their own beside this one. The stand-in is fake.ts.
//
// Every amount is in whole dollars, as listings store a price. A rate is in basis points
// (hundredths of a percent: 600 is 6%), so that no rate is a binary fraction.

/** Where one figure of a table came from. */
export interface FigureSource {
  /** What was read, in plain words: a statute and its section, a department's page, a study. */
  citation: string;
  /** The day it was read, as YYYY-MM-DD. */
  readOn: string;
}

/** A figure together with where it came from. */
export interface Sourced<T> {
  value: T;
  source: FigureSource;
}

/** Two amounts in whole dollars, the low one first. Equal when the amount is known. */
export interface DollarRange {
  low: number;
  high: number;
}

/** Two rates in basis points, the low one first. Equal when the rate is known. */
export interface RateRange {
  low: number;
  high: number;
}

/**
 * The figures for one state and one year. Each carries its source and the day it was read,
 * so that a figure on a buyer's card can always be traced back.
 */
export interface FeeTable {
  /** The dealer's state, as its two-letter postal code. Only Florida's table is built. */
  state: string;
  /** The year the figures are in force. */
  year: number;
  /** The state's sales tax rate, in basis points. */
  salesTaxRate: Sourced<number>;
  /**
   * The county surtax, by the buyer's ZIP code. A ZIP can cross counties, so each ZIP answers
   * with a low and a high rate (equal when it lies in one county). What an estimator does with
   * a ZIP that is not a key is its own: the real one (estimator.ts) gives a Florida ZIP code
   * that is not a key the full range of the year's county rates, with zip_county_unknown.
   */
  surtaxByZip: Sourced<Readonly<Record<string, RateRange>>>;
  /** The part of the price the surtax applies to, in whole dollars: the first $5,000 in Florida. */
  surtaxCapDollars: Sourced<number>;
  /**
   * The state's title and registration fees, for the two cases: the buyer moves a plate they
   * already have, or they have none, when a first-registration fee ($225 in Florida) is part of
   * the range. State fees are not taxed.
   */
  stateFees: {
    plateMoved: Sourced<DollarRange>;
    noPlate: Sourced<DollarRange>;
  };
  /** What dealers in the state typically charge as their own fee, used when a dealer gives none. */
  typicalDealerFee: Sourced<DollarRange>;
}

/** What is known of the dealer's own fee (a "doc fee" or the like). */
export type DealerFee =
  /** The dealer states it, in whole dollars. */
  | { kind: "disclosed"; dollars: number }
  /** The dealer says nothing of it: the typical range is used, and the estimate says so. */
  | { kind: "not_disclosed" }
  /** The dealer states that it charges none. */
  | { kind: "none" };

/**
 * A line the caller adds beside the ones the estimate works out. Long distance adds the cost
 * of shipping as one. Add a kind to this union when another is needed.
 */
export interface ExtraLine {
  kind: "shipping";
  low: number;
  high: number;
  /** Whether sales tax and the surtax apply to it. The caller decides, from the rules of the case. */
  taxed: boolean;
  /**
   * Where the amount came from, when it is a figure of a table in code (long distance's shipping
   * table, shipping.ts). The line is then marked as from that table, with this source, and the
   * wording can say what it is. Left out, the line is the caller's own (`{ from: "input" }`).
   */
  source?: FigureSource | undefined;
}

export interface OutTheDoorInput {
  /** The car's list price in whole dollars, as the listing stores it. Null when it has none. */
  priceDollars: number | null;
  /** The buyer's five-digit ZIP code: the tax follows the buyer's home. */
  buyerZip: string;
  /** The dealer's state, as its two-letter postal code: the dealer's fee follows the dealer's state. */
  dealerState: string;
  dealerFee: DealerFee;
  /**
   * Whether the buyer has a plate to move. Left out, it is not known, and the state fees span
   * both cases.
   */
  plate?: "moved" | "none" | undefined;
  extras?: readonly ExtraLine[] | undefined;
}

/** Why no estimate could be made. Fixed reasons, for fixed wording. */
export type UnavailableReason =
  /**
   * The dealer is not in a state whose table is built. Only the stand-in returns it: the real
   * estimator gives a pair that is not Florida and Florida a tax-only estimate, or no_single_rate.
   */
  | "not_florida"
  /** The listing has no price. */
  | "no_price"
  /** The buyer's ZIP code is not in the table. */
  | "unknown_zip"
  /**
   * Buyer and dealer are not both in Florida, and the buyer's state has no single sales tax rate
   * that is a fair statement of the tax on a car (local taxes apply, a cap or two rates, or
   * another tax in its place), so no line is given.
   */
  | "no_single_rate";

export type EstimateLineKind =
  | "price"
  | "dealer_fee"
  | "sales_tax"
  | "county_surtax"
  | "state_fees"
  | ExtraLine["kind"];

/** Where a line's amount came from. */
export type LineSource =
  /** A figure of the table, with its source. */
  | { from: "table"; source: FigureSource }
  /** The listing or the dealer: the price, a disclosed fee. */
  | { from: "listing" }
  /** A line the caller added. */
  | { from: "input" };

export interface EstimateLine {
  kind: EstimateLineKind;
  low: number;
  high: number;
  source: LineSource;
}

/** What the estimate took to be so. Fixed codes, for fixed wording. */
export type Assumption =
  /** The dealer gave no fee, so the typical range is in the estimate. */
  | "dealer_fee_typical"
  /** Whether the buyer has a plate is not known, so the state fees span both cases. */
  | "plate_unknown"
  /** The buyer's ZIP code crosses counties, so the surtax is a range. */
  | "zip_crosses_counties"
  /**
   * The buyer's ZIP code is in Florida and the county table does not hold it (a ZIP code of
   * post-office boxes, say), so the surtax spans nothing to the state's highest county rate.
   */
  | "zip_county_unknown"
  /**
   * The shipping line is what a haul of the car's distance typically costs inside Florida, from
   * published rates (shipping.ts): no shipper was asked, so it is not an offer, and it is untaxed
   * because the buyer books and pays a shipper directly. Added by the caller that adds the line
   * (storedCarEstimate in listing.ts), never by the estimator, which cannot know where a caller's
   * line came from.
   */
  | "shipping_typical";

/**
 * How much of what the buyer would pay an estimate covers. A full one is the out-the-door
 * estimate, for a buyer and a dealer both in Florida. A tax-only one is the price with the
 * buyer's own state's base sales tax and nothing else, for any other pair, labelled as tax only.
 */
export type Coverage = "full" | "tax_only";

export type OutTheDoorEstimate =
  | { available: false; reason: UnavailableReason }
  | {
      available: true;
      coverage: Coverage;
      /** The total at the low end, in whole dollars: the sum of every line's low. */
      low: number;
      /** The total at the high end: the sum of every line's high. */
      high: number;
      /** In the order they are worked out: the price first. */
      lines: readonly EstimateLine[];
      assumptions: readonly Assumption[];
    };

/** Works out one estimate. Code alone: no provider is asked and no model. */
export interface Estimator {
  estimate(input: OutTheDoorInput): OutTheDoorEstimate;
}

const REASONS: readonly UnavailableReason[] = [
  "not_florida",
  "no_price",
  "unknown_zip",
  "no_single_rate",
];

/**
 * The shape every estimate an Estimator returns must have, real or stand-in. An unavailable one
 * names one of the four known reasons. An available one says which coverage it is and has
 * totals of whole dollars that are not negative, low at most high; exactly one price line,
 * first, whose amounts are above zero; every line in whole dollars that are not negative, low at
 * most high; and totals that are the sums of the lines' lows and highs. A full one has at least
 * one sales_tax line and one state_fees line. A tax-only one is exactly two lines, the price and
 * then one sales_tax line, and assumes nothing: no dealer's fee, surtax, state fees or extra
 * line is in it, so none of the assumptions can be.
 *
 * It checks the shape only, not the arithmetic: it cannot tell whether a tax, a surtax or a fee
 * is the right amount for the price, the ZIP code and the table. That is for the real
 * estimator's own tests. Returns the first thing that does not hold, in fixed words, or
 * undefined when all of it does.
 */
export function estimateFault(estimate: OutTheDoorEstimate): string | undefined {
  if (!estimate.available) {
    return REASONS.includes(estimate.reason)
      ? undefined
      : "the reason it is unavailable is not a known one";
  }
  if (estimate.coverage !== "full" && estimate.coverage !== "tax_only") {
    return "the coverage is not a known one";
  }
  const whole = (amount: number) => Number.isSafeInteger(amount) && amount >= 0;
  if (!whole(estimate.low) || !whole(estimate.high) || estimate.low > estimate.high) {
    return "the totals are not two whole amounts, low first";
  }
  if (estimate.lines[0]?.kind !== "price") {
    return "the first line is not the price";
  }
  if (estimate.lines.filter((line) => line.kind === "price").length !== 1) {
    return "there is not exactly one price line";
  }
  for (const line of estimate.lines) {
    if (!whole(line.low) || !whole(line.high) || line.low > line.high) {
      return "a line is not two whole amounts, low first";
    }
  }
  if (estimate.lines[0].low <= 0) {
    return "the price is not above zero";
  }
  if (estimate.coverage === "full") {
    const kinds = new Set(estimate.lines.map((line) => line.kind));
    if (!kinds.has("sales_tax") || !kinds.has("state_fees")) {
      return "there is no sales tax line or no state fees line";
    }
  } else {
    if (estimate.lines.length !== 2 || estimate.lines[1]?.kind !== "sales_tax") {
      return "a tax-only estimate is not the price and one sales tax line";
    }
    if (estimate.assumptions.length > 0) {
      return "a tax-only estimate assumes something";
    }
  }
  const lows = estimate.lines.reduce((sum, line) => sum + line.low, 0);
  const highs = estimate.lines.reduce((sum, line) => sum + line.high, 0);
  if (lows !== estimate.low || highs !== estimate.high) {
    return "the totals are not the sums of the lines";
  }
  return undefined;
}
