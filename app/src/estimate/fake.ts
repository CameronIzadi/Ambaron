// A STAND-IN, for tests and the demo only. Every figure in it is made up and round, and none
// is Florida's: no statute, department or study was read for it. It is not wired into the app
// and must never be: test/estimate.test.ts fails when a file under src/ other than this one
// names it. The real table and the real arithmetic are the plan's features' to write.
//
// Its arithmetic follows only what the seam's types state (types.ts): sales tax and the
// surtax on the price, the dealer's fee and any taxed extra line; the surtax on the first part
// of that up to the cap; state fees untaxed. Each line is rounded to the nearest dollar. How
// Florida rounds, and what else counts in the taxable price, are the real estimator's.

import type {
  Assumption,
  EstimateLine,
  Estimator,
  FeeTable,
  FigureSource,
  OutTheDoorEstimate,
  OutTheDoorInput,
} from "./types.js";

const MADE_UP: FigureSource = {
  citation: "stand-in: a made-up round figure, read from nowhere",
  readOn: "2026-11-29",
};

/** The ZIP code the stand-in knows in one county, as the stand-in listings use (src/listings/fake.ts). */
export const FAKE_ONE_COUNTY_ZIP = "33101";
/** A ZIP code the stand-in takes to cross two counties. */
export const FAKE_TWO_COUNTY_ZIP = "33199";

/** The stand-in's made-up table, in the shape of the real one. */
export const FAKE_FEE_TABLE: FeeTable = {
  state: "FL",
  year: 2026,
  salesTaxRate: { value: 500, source: MADE_UP },
  surtaxByZip: {
    value: {
      [FAKE_ONE_COUNTY_ZIP]: { low: 100, high: 100 },
      [FAKE_TWO_COUNTY_ZIP]: { low: 50, high: 100 },
    },
    source: MADE_UP,
  },
  surtaxCapDollars: { value: 5000, source: MADE_UP },
  stateFees: {
    plateMoved: { value: { low: 100, high: 200 }, source: MADE_UP },
    noPlate: { value: { low: 300, high: 400 }, source: MADE_UP },
  },
  typicalDealerFee: { value: { low: 1000, high: 1200 }, source: MADE_UP },
};

const ZIP = /^\d{5}$/;

function wholeAndNotNegative(amount: number, what: string): void {
  // A fault in the caller, not something the buyer did: an amount that is not whole dollars
  // never comes from a stored listing.
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`${what} must be a whole number of dollars, not negative`);
  }
}

export class FakeEstimator implements Estimator {
  constructor(private readonly table: FeeTable = FAKE_FEE_TABLE) {}

  estimate(input: OutTheDoorInput): OutTheDoorEstimate {
    const { table } = this;
    // In this order: a dealer outside the table's state is told so whatever else is missing.
    if (input.dealerState !== table.state) {
      return { available: false, reason: "not_florida" };
    }
    if (input.priceDollars === null || input.priceDollars === 0) {
      return { available: false, reason: "no_price" };
    }
    wholeAndNotNegative(input.priceDollars, "the price");
    const surtax = ZIP.test(input.buyerZip)
      ? Object.hasOwn(table.surtaxByZip.value, input.buyerZip)
        ? table.surtaxByZip.value[input.buyerZip]
        : undefined
      : undefined;
    if (!surtax) {
      return { available: false, reason: "unknown_zip" };
    }

    const assumptions: Assumption[] = [];
    const lines: EstimateLine[] = [
      {
        kind: "price",
        low: input.priceDollars,
        high: input.priceDollars,
        source: { from: "listing" },
      },
    ];
    const fee = input.dealerFee;
    if (fee.kind === "disclosed") {
      wholeAndNotNegative(fee.dollars, "the dealer's fee");
      lines.push({
        kind: "dealer_fee",
        low: fee.dollars,
        high: fee.dollars,
        source: { from: "listing" },
      });
    } else if (fee.kind === "not_disclosed") {
      assumptions.push("dealer_fee_typical");
      lines.push({
        kind: "dealer_fee",
        ...table.typicalDealerFee.value,
        source: { from: "table", source: table.typicalDealerFee.source },
      });
    }
    const extras = input.extras ?? [];
    for (const extra of extras) {
      wholeAndNotNegative(extra.low, "an extra line's low");
      wholeAndNotNegative(extra.high, "an extra line's high");
      if (extra.low > extra.high) {
        throw new RangeError("an extra line's low is above its high");
      }
    }

    // What is taxed: everything so far (the price and the dealer's fee) and the taxed extras.
    const taxedExtras = extras.filter((extra) => extra.taxed);
    const taxedLow =
      lines.reduce((sum, line) => sum + line.low, 0) +
      taxedExtras.reduce((sum, extra) => sum + extra.low, 0);
    const taxedHigh =
      lines.reduce((sum, line) => sum + line.high, 0) +
      taxedExtras.reduce((sum, extra) => sum + extra.high, 0);
    const rate = table.salesTaxRate.value;
    lines.push({
      kind: "sales_tax",
      low: Math.round((taxedLow * rate) / 10_000),
      high: Math.round((taxedHigh * rate) / 10_000),
      source: { from: "table", source: table.salesTaxRate.source },
    });
    const cap = table.surtaxCapDollars.value;
    if (surtax.low !== surtax.high) {
      assumptions.push("zip_crosses_counties");
    }
    lines.push({
      kind: "county_surtax",
      low: Math.round((Math.min(taxedLow, cap) * surtax.low) / 10_000),
      high: Math.round((Math.min(taxedHigh, cap) * surtax.high) / 10_000),
      source: { from: "table", source: table.surtaxByZip.source },
    });

    const { plateMoved, noPlate } = table.stateFees;
    if (input.plate === "moved") {
      lines.push({
        kind: "state_fees",
        ...plateMoved.value,
        source: { from: "table", source: plateMoved.source },
      });
    } else if (input.plate === "none") {
      lines.push({
        kind: "state_fees",
        ...noPlate.value,
        source: { from: "table", source: noPlate.source },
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
      lines.push({ kind: extra.kind, low: extra.low, high: extra.high, source: { from: "input" } });
    }

    return {
      available: true,
      coverage: "full",
      low: lines.reduce((sum, line) => sum + line.low, 0),
      high: lines.reduce((sum, line) => sum + line.high, 0),
      lines,
      assumptions,
    };
  }
}
