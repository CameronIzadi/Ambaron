// The real out-the-door estimator behind the seam (types.ts; docs/estimate.md, "The
// arithmetic"). A plain function of its input and an instant: no database, no listing row, no
// buyer, no clock of its own, no provider and no model.
//
// Which estimate a buyer gets: where buyer and dealer are both in Florida, the full estimate
// (the price, the dealer's fee, sales tax, the county surtax, state fees and the caller's extra
// lines); for any other pair, the price with the buyer's own state's base sales tax alone, and
// only for a state in STATE_RATES; otherwise none.

import { createRequire } from "node:module";
import { floridaFeeTable, floridaYear, highestCountyRate } from "./florida.js";
import { stateRate } from "./states.js";
import type {
  Assumption,
  DollarRange,
  EstimateLine,
  Estimator,
  OutTheDoorEstimate,
  OutTheDoorInput,
  RateRange,
  Sourced,
} from "./types.js";

type ZipCodes = typeof import("zipcodes");

const require = createRequire(import.meta.url);
let zipcodes: ZipCodes | undefined;

const ZIP = /^\d{5}$/;

/**
 * The state of a US ZIP code, as its two-letter postal code, from the `zipcodes` package (as
 * src/searches/timezone.ts reads it), or undefined when the code is not five digits or the
 * package does not know it. The package's data is large, so it is loaded on the first call.
 */
export function stateOfZip(zip: string): string | undefined {
  if (!ZIP.test(zip)) {
    return undefined;
  }
  zipcodes ??= require("zipcodes") as ZipCodes;
  if (!Object.hasOwn(zipcodes.codes, zip)) {
    return undefined;
  }
  const state = zipcodes.codes[zip]?.state;
  return typeof state === "string" && /^[A-Z]{2}$/.test(state) ? state : undefined;
}

/**
 * A rate applied to whole dollars, rounded to the nearest dollar, half up. The rate is in basis
 * points and may be a half (687.5), so it is doubled to keep every step in whole numbers: no
 * amount is ever a binary fraction.
 */
export function taxOn(amount: number, rateBp: number): number {
  const twice = rateBp * 2;
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(twice) || twice < 0) {
    throw new RangeError("a tax is worked out on whole dollars at a rate in half basis points");
  }
  // Past this the product is no longer exact. No car costs that much: it is a caller's fault.
  if (!Number.isSafeInteger(amount * twice + 10_000)) {
    throw new RangeError("the amount is too large to work a tax out on exactly");
  }
  return Math.floor((amount * twice + 10_000) / 20_000);
}

/**
 * The most any one amount of the input may be, in whole dollars: a billion. With at most
 * EXTRA_LINES_MAX extra lines, the largest taxable amount is 22 billion dollars, and 22 billion
 * times twice the highest rate (1,400) is about 3 x 10^13, far inside the 2^53 (about 9 x 10^15)
 * up to which every sum and product is exact. So every estimate the estimator gives has totals
 * that are safe integers.
 */
export const AMOUNT_MAX_DOLLARS = 1_000_000_000;
/** The most extra lines one input may carry. Long distance adds one. */
export const EXTRA_LINES_MAX = 20;

function wholeAndNotNegative(amount: number, what: string): void {
  // A fault in the caller, not something the buyer did: an amount that is not whole dollars
  // never comes from a stored listing, and no car or fee costs more than a billion dollars.
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`${what} must be a whole number of dollars, not negative`);
  }
  if (amount > AMOUNT_MAX_DOLLARS) {
    throw new RangeError(`${what} is above the largest amount an estimate takes`);
  }
}

function checkRange(range: DollarRange, what: string): void {
  wholeAndNotNegative(range.low, `${what}'s low`);
  wholeAndNotNegative(range.high, `${what}'s high`);
  if (range.low > range.high) {
    throw new RangeError(`${what}'s low is above its high`);
  }
}

function checkInput(input: OutTheDoorInput, options: EstimateOptions): void {
  if (input.priceDollars !== null) {
    wholeAndNotNegative(input.priceDollars, "the price");
  }
  if (input.dealerFee.kind === "disclosed") {
    wholeAndNotNegative(input.dealerFee.dollars, "the dealer's fee");
  }
  const extras = input.extras ?? [];
  if (extras.length > EXTRA_LINES_MAX) {
    throw new RangeError("an estimate takes at most twenty extra lines");
  }
  for (const extra of extras) {
    checkRange(extra, "an extra line");
  }
  if (options.typicalDealerFee !== undefined) {
    checkRange(options.typicalDealerFee.value, "the typical dealer's fee");
  }
}

const sum = (lines: readonly EstimateLine[], end: "low" | "high") =>
  lines.reduce((total, line) => total + line[end], 0);

/** What the estimator may be told besides its input. Only the public calculator sets it. */
export interface EstimateOptions {
  /**
   * The dealer's fee to use when the dealer gives none. Left out, the typical range of the
   * table. The public calculator gives the median alone, as one figure.
   */
  typicalDealerFee?: Sourced<DollarRange> | undefined;
}

function full(
  price: number,
  zip: string,
  input: OutTheDoorInput,
  asOf: Date,
  options: EstimateOptions,
): OutTheDoorEstimate {
  const table = floridaFeeTable(asOf);
  const assumptions: Assumption[] = [];
  const lines: EstimateLine[] = [
    { kind: "price", low: price, high: price, source: { from: "listing" } },
  ];

  const fee = input.dealerFee;
  if (fee.kind === "disclosed") {
    lines.push({
      kind: "dealer_fee",
      low: fee.dollars,
      high: fee.dollars,
      source: { from: "listing" },
    });
  } else if (fee.kind === "not_disclosed") {
    const typical = options.typicalDealerFee ?? table.typicalDealerFee;
    assumptions.push("dealer_fee_typical");
    lines.push({
      kind: "dealer_fee",
      low: typical.value.low,
      high: typical.value.high,
      source: { from: "table", source: typical.source },
    });
  }

  // What is taxed: the price, the dealer's fee and the taxed extra lines. State fees are not.
  const extras = input.extras ?? [];
  const taxed = extras.filter((extra) => extra.taxed);
  const taxedLow = sum(lines, "low") + taxed.reduce((total, extra) => total + extra.low, 0);
  const taxedHigh = sum(lines, "high") + taxed.reduce((total, extra) => total + extra.high, 0);

  const rate = table.salesTaxRate.value;
  lines.push({
    kind: "sales_tax",
    low: taxOn(taxedLow, rate),
    high: taxOn(taxedHigh, rate),
    source: { from: "table", source: table.salesTaxRate.source },
  });

  let surtax: RateRange;
  if (Object.hasOwn(table.surtaxByZip.value, zip)) {
    surtax = table.surtaxByZip.value[zip] as RateRange;
    if (surtax.low !== surtax.high) {
      assumptions.push("zip_crosses_counties");
    }
  } else {
    // A Florida ZIP code the county table does not hold (one of post-office boxes, say): any
    // county's rate could apply, so the surtax spans none to the year's highest.
    surtax = { low: 0, high: highestCountyRate(floridaYear(asOf)) };
    assumptions.push("zip_county_unknown");
  }
  const cap = table.surtaxCapDollars.value;
  lines.push({
    kind: "county_surtax",
    low: taxOn(Math.min(taxedLow, cap), surtax.low),
    high: taxOn(Math.min(taxedHigh, cap), surtax.high),
    source: { from: "table", source: table.surtaxByZip.source },
  });

  const { plateMoved, noPlate } = table.stateFees;
  if (input.plate === "moved" || input.plate === "none") {
    const fees = input.plate === "moved" ? plateMoved : noPlate;
    lines.push({
      kind: "state_fees",
      ...fees.value,
      source: { from: "table", source: fees.source },
    });
  } else {
    assumptions.push("plate_unknown");
    lines.push({
      kind: "state_fees",
      low: Math.min(plateMoved.value.low, noPlate.value.low),
      high: Math.max(plateMoved.value.high, noPlate.value.high),
      source: { from: "table", source: noPlate.source },
    });
  }

  for (const extra of extras) {
    lines.push({
      kind: extra.kind,
      low: extra.low,
      high: extra.high,
      // A caller's line from a table in code keeps that table's source, so its words can say so.
      source:
        extra.source === undefined ? { from: "input" } : { from: "table", source: extra.source },
    });
  }
  return {
    available: true,
    coverage: "full",
    low: sum(lines, "low"),
    high: sum(lines, "high"),
    lines,
    assumptions,
  };
}

function taxOnly(price: number, state: string): OutTheDoorEstimate {
  const rate = stateRate(state);
  if (rate === undefined) {
    return { available: false, reason: "no_single_rate" };
  }
  const tax = Math.max(taxOn(price, rate.rateBp), rate.minimumTaxDollars ?? 0);
  const lines: EstimateLine[] = [
    { kind: "price", low: price, high: price, source: { from: "listing" } },
    { kind: "sales_tax", low: tax, high: tax, source: { from: "table", source: rate.sources[0] } },
  ];
  return {
    available: true,
    coverage: "tax_only",
    low: price + tax,
    high: price + tax,
    lines,
    assumptions: [],
  };
}

/**
 * One estimate, with the figures in force at `asOf` (florida.ts, floridaYear). Unavailable, in
 * this order: no price (null or 0), a ZIP code that is not five digits or that the `zipcodes`
 * package does not know, and a pair that is not Florida and Florida whose buyer's state has no
 * fair single rate. Throws RangeError for an amount no listing or caller should give: a price,
 * fee, extra line or typical fee given in `options` that is not whole dollars, is negative or is
 * above AMOUNT_MAX_DOLLARS; a range whose low is above its high; more than EXTRA_LINES_MAX extra
 * lines. Every estimate it returns for an input it accepts passes estimateFault.
 */
export function estimateOutTheDoor(
  input: OutTheDoorInput,
  asOf: Date,
  options: EstimateOptions = {},
): OutTheDoorEstimate {
  checkInput(input, options);
  if (input.priceDollars === null || input.priceDollars === 0) {
    return { available: false, reason: "no_price" };
  }
  const zip = input.buyerZip;
  const buyerState = stateOfZip(zip);
  if (buyerState === undefined) {
    return { available: false, reason: "unknown_zip" };
  }
  const dealerState = input.dealerState.trim().toUpperCase();
  if (buyerState === "FL" && dealerState === "FL") {
    return full(input.priceDollars, zip, input, asOf, options);
  }
  return taxOnly(input.priceDollars, buyerState);
}

/** An Estimator for the figures in force at one instant: build one for each "now". */
export function outTheDoorEstimator(asOf: Date): Estimator {
  // Checked here, so that a bad instant fails where it was given and not at the first estimate.
  floridaYear(asOf);
  const at = new Date(asOf.getTime());
  return { estimate: (input) => estimateOutTheDoor(input, at) };
}
