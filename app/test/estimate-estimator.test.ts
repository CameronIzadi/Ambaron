// The real out-the-door estimator (src/estimate/estimator.ts): worked examples checked by hand,
// the choice between the full and the tax-only estimate, the reasons for none, the rounding,
// the change of year, and a sweep that every estimate it gives passes estimateFault.

import { describe, expect, it } from "vitest";
import {
  AMOUNT_MAX_DOLLARS,
  type EstimateOptions,
  EXTRA_LINES_MAX,
  estimateOutTheDoor,
  outTheDoorEstimator,
  stateOfZip,
  taxOn,
} from "../src/estimate/estimator.js";
import {
  type DealerFee,
  type EstimateLineKind,
  estimateFault,
  type OutTheDoorEstimate,
  type OutTheDoorInput,
} from "../src/estimate/types.js";
import { floridaZipCodes } from "../src/estimate/zips.js";

const NOW = new Date("2026-11-29T17:00:00Z");

const input = (over: Partial<OutTheDoorInput> = {}): OutTheDoorInput => ({
  priceDollars: 30_000,
  buyerZip: "33101",
  dealerState: "FL",
  dealerFee: { kind: "none" },
  plate: "moved",
  ...over,
});

function made(estimate: OutTheDoorEstimate) {
  if (!estimate.available) {
    throw new Error(`expected an estimate, got ${estimate.reason}`);
  }
  expect(estimateFault(estimate)).toBeUndefined();
  return estimate;
}

/** Each line as [kind, low, high], for comparing with a sum done by hand. */
const lines = (estimate: OutTheDoorEstimate) =>
  made(estimate).lines.map((line): [EstimateLineKind, number, number] => [
    line.kind,
    line.low,
    line.high,
  ]);

const at = (over: Partial<OutTheDoorInput>, asOf = NOW) => estimateOutTheDoor(input(over), asOf);

describe("the full estimate, by hand", () => {
  it("a $30,000 car in Miami-Dade with the dealer's fee not given and the plate not known", () => {
    // Fee $1,000 to $1,300 (typical); tax 6% of $31,000 to $31,300 = $1,860 to $1,878; surtax 1%
    // of the first $5,000 = $50; state fees $80 to $391 (both cases).
    const estimate = made(at({ dealerFee: { kind: "not_disclosed" }, plate: undefined }));
    expect(lines(estimate)).toEqual([
      ["price", 30_000, 30_000],
      ["dealer_fee", 1_000, 1_300],
      ["sales_tax", 1_860, 1_878],
      ["county_surtax", 50, 50],
      ["state_fees", 80, 391],
    ]);
    expect([estimate.low, estimate.high]).toEqual([32_990, 33_619]);
    expect(estimate.coverage).toBe("full");
    expect(estimate.assumptions).toEqual(["dealer_fee_typical", "plate_unknown"]);
  });

  it("a $30,000 car in Collier, which has no surtax, with the dealer's own fee", () => {
    // Tax 6% of $30,995 = $1,859.70, so $1,860.
    const estimate = made(
      at({ buyerZip: "34102", dealerFee: { kind: "disclosed", dollars: 995 } }),
    );
    expect(lines(estimate)).toEqual([
      ["price", 30_000, 30_000],
      ["dealer_fee", 995, 995],
      ["sales_tax", 1_860, 1_860],
      ["county_surtax", 0, 0],
      ["state_fees", 80, 97],
    ]);
    expect([estimate.low, estimate.high]).toEqual([32_935, 32_952]);
    expect(estimate.assumptions).toEqual([]);
    // Citrus has none either.
    expect(lines(at({ buyerZip: "34465" }))[2]).toEqual(["county_surtax", 0, 0]);
  });

  it("a $30,000 car in Hamilton, at 2%, with no dealer's fee and no plate to move", () => {
    const estimate = made(at({ buyerZip: "32052", plate: "none" }));
    expect(lines(estimate)).toEqual([
      ["price", 30_000, 30_000],
      ["sales_tax", 1_800, 1_800],
      ["county_surtax", 100, 100],
      ["state_fees", 356, 391],
    ]);
    expect([estimate.low, estimate.high]).toEqual([32_256, 32_291]);
  });

  it("a ZIP code across counties with different rates gives the surtax as a range", () => {
    // 33556, Odessa: Hillsborough 1.5% and Pasco 1%, so $50 to $75.
    const estimate = made(
      at({ buyerZip: "33556", dealerFee: { kind: "disclosed", dollars: 1_000 } }),
    );
    expect(lines(estimate)).toEqual([
      ["price", 30_000, 30_000],
      ["dealer_fee", 1_000, 1_000],
      ["sales_tax", 1_860, 1_860],
      ["county_surtax", 50, 75],
      ["state_fees", 80, 97],
    ]);
    expect([estimate.low, estimate.high]).toEqual([32_990, 33_032]);
    expect(estimate.assumptions).toEqual(["zip_crosses_counties"]);
    // Across counties with the same rate (Martin and Palm Beach, both 0.5%): one figure.
    const same = made(at({ buyerZip: "33438" }));
    expect(lines(same)[2]).toEqual(["county_surtax", 25, 25]);
    expect(same.assumptions).toEqual([]);
    // A county under 5% of the ZIP's land does not count: 32810 is Orange's 0.5% alone.
    expect(made(at({ buyerZip: "32810" })).assumptions).toEqual([]);
  });

  it("a Florida ZIP code missing from the county table spans no surtax to the highest", () => {
    // 32004 is a Florida ZIP code of post-office boxes: no county is known, so 0% to 2%.
    const estimate = made(at({ buyerZip: "32004" }));
    expect(lines(estimate)).toEqual([
      ["price", 30_000, 30_000],
      ["sales_tax", 1_800, 1_800],
      ["county_surtax", 0, 100],
      ["state_fees", 80, 97],
    ]);
    expect([estimate.low, estimate.high]).toEqual([31_880, 31_997]);
    expect(estimate.assumptions).toEqual(["zip_county_unknown"]);
  });

  it("a car under $5,000 pays the surtax on the whole taxable amount", () => {
    // $3,000 and the typical fee: taxable $4,000 to $4,300; tax $240 to $258; surtax 1% of all of
    // it, $40 to $43.
    expect(lines(at({ priceDollars: 3_000, dealerFee: { kind: "not_disclosed" } }))).toEqual([
      ["price", 3_000, 3_000],
      ["dealer_fee", 1_000, 1_300],
      ["sales_tax", 240, 258],
      ["county_surtax", 40, 43],
      ["state_fees", 80, 97],
    ]);
    // The cap reached inside the range: $4,000 and the typical fee is $5,000 to $5,300 taxed.
    expect(lines(at({ priceDollars: 4_000, dealerFee: { kind: "not_disclosed" } }))[3]).toEqual([
      "county_surtax",
      50,
      50,
    ]);
  });

  it("taxes the dealer's fee and a taxed extra line, and never the state fees or an untaxed one", () => {
    const tax = (estimate: OutTheDoorEstimate) =>
      lines(estimate)
        .find(([kind]) => kind === "sales_tax")
        ?.slice(1);
    expect(tax(at({}))).toEqual([1_800, 1_800]);
    expect(tax(at({ dealerFee: { kind: "disclosed", dollars: 1_299 } }))).toEqual([1_878, 1_878]);
    const taxedShipping = at({ extras: [{ kind: "shipping", low: 400, high: 800, taxed: true }] });
    expect(tax(taxedShipping)).toEqual([1_824, 1_848]);
    expect(lines(taxedShipping).at(-1)).toEqual(["shipping", 400, 800]);
    const untaxed = at({ extras: [{ kind: "shipping", low: 400, high: 800, taxed: false }] });
    expect(tax(untaxed)).toEqual([1_800, 1_800]);
    expect(made(untaxed).low).toBe(made(at({})).low + 400);
    expect(made(untaxed).high).toBe(made(at({})).high + 800);
    expect(tax(at({ plate: "none" }))).toEqual(tax(at({ plate: "moved" })));
  });

  it("gives each dealer's fee and each plate its line", () => {
    const fees: [DealerFee, [number, number] | null][] = [
      [{ kind: "disclosed", dollars: 0 }, [0, 0]],
      [{ kind: "disclosed", dollars: 799 }, [799, 799]],
      [{ kind: "not_disclosed" }, [1_000, 1_300]],
      [{ kind: "none" }, null],
    ];
    for (const [dealerFee, expected] of fees) {
      const line = lines(at({ dealerFee })).find(([kind]) => kind === "dealer_fee");
      expect(line?.slice(1) ?? null, dealerFee.kind).toEqual(expected);
    }
    const plates = [
      ["moved", [80, 97]],
      ["none", [356, 391]],
      [undefined, [80, 391]],
    ] as const;
    for (const [plate, expected] of plates) {
      const line = lines(at({ plate })).find(([kind]) => kind === "state_fees");
      expect(line?.slice(1), String(plate)).toEqual(expected);
    }
  });

  it("keeps the sources: the listing for the price and a disclosed fee, the table for the rest", () => {
    const estimate = made(
      at({
        dealerFee: { kind: "disclosed", dollars: 500 },
        extras: [{ kind: "shipping", low: 1, high: 2, taxed: false }],
      }),
    );
    expect(estimate.lines.map((line) => line.source.from)).toEqual([
      "listing",
      "listing",
      "table",
      "table",
      "table",
      "input",
    ]);
    for (const line of estimate.lines) {
      if (line.source.from === "table") {
        expect(line.source.source.readOn).toBe("2026-11-29");
      }
    }
  });
});

describe("rounding", () => {
  it("rounds each line to the nearest dollar, half up", () => {
    expect(taxOn(30_025, 600)).toBe(1_802); // 1,801.50
    expect(taxOn(30_024, 600)).toBe(1_801); // 1,801.44
    expect(taxOn(4_950, 100)).toBe(50); // 49.50
    expect(taxOn(5_000, 125)).toBe(63); // 62.50
    expect(taxOn(30_000, 687.5)).toBe(2_063); // 2,062.50
    expect(taxOn(0, 600)).toBe(0);
    expect(lines(at({ priceDollars: 30_025 }))[1]).toEqual(["sales_tax", 1_802, 1_802]);
    expect(lines(at({ priceDollars: 4_950 }))[2]).toEqual(["county_surtax", 50, 50]);
  });

  it("refuses an amount or a rate that is not whole", () => {
    expect(() => taxOn(1.5, 600)).toThrow(RangeError);
    expect(() => taxOn(-1, 600)).toThrow(RangeError);
    expect(() => taxOn(100, 600.25)).toThrow(RangeError);
  });

  it("refuses an amount too large to tax exactly, and takes the largest that is", () => {
    expect(() => taxOn(Number.MAX_SAFE_INTEGER, 600)).toThrow(RangeError);
    expect(() => at({ priceDollars: 10 ** 13 })).toThrow(RangeError);
    // A price of a billion dollars is still exact.
    expect(lines(at({ priceDollars: 10 ** 9 }))[1]).toEqual([
      "sales_tax",
      6 * 10 ** 7,
      6 * 10 ** 7,
    ]);
  });
});

describe("the change of year", () => {
  it("raises Broward's surtax from 1% to 1.25% at midnight in Florida", () => {
    const surtax = (asOf: Date) => lines(at({ buyerZip: "33004" }, asOf))[2];
    expect(surtax(new Date("2026-12-31T23:59:59-05:00"))).toEqual(["county_surtax", 50, 50]);
    expect(surtax(new Date("2027-01-01T00:00:00-05:00"))).toEqual(["county_surtax", 63, 63]);
    // Midnight in London is still 31 December in Florida.
    expect(surtax(new Date("2027-01-01T00:00:00Z"))).toEqual(["county_surtax", 50, 50]);
  });

  it("is fixed when the estimator is built", () => {
    const before = outTheDoorEstimator(new Date("2026-12-31T12:00:00-05:00"));
    const after = outTheDoorEstimator(new Date("2027-01-01T12:00:00-05:00"));
    const broward = input({ buyerZip: "33004" });
    expect(lines(before.estimate(broward))[2]).toEqual(["county_surtax", 50, 50]);
    expect(lines(after.estimate(broward))[2]).toEqual(["county_surtax", 63, 63]);
    expect(() => outTheDoorEstimator(new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe("which estimate a buyer gets", () => {
  it("is tax only for a buyer outside Florida in a state with one fair rate", () => {
    // A Texas buyer with a Florida dealer: 6.25% of $30,000.
    const texas = made(
      at({ buyerZip: "75201", dealerFee: { kind: "not_disclosed" }, plate: undefined }),
    );
    expect(texas.coverage).toBe("tax_only");
    expect(lines(texas)).toEqual([
      ["price", 30_000, 30_000],
      ["sales_tax", 1_875, 1_875],
    ]);
    expect([texas.low, texas.high]).toEqual([31_875, 31_875]);
    expect(texas.assumptions).toEqual([]);
    // Shipping and the dealer's fee are left out of a tax-only estimate.
    const shipped = made(
      at({ buyerZip: "75201", extras: [{ kind: "shipping", low: 500, high: 900, taxed: true }] }),
    );
    expect(shipped.lines.length).toBe(2);
    // Minnesota's 6.875% is a half basis point: $2,062.50, so $2,063.
    expect(lines(at({ buyerZip: "55401" }))[1]).toEqual(["sales_tax", 2_063, 2_063]);
  });

  it("is tax only at 6% for a Florida buyer whose dealer is in another state", () => {
    for (const dealerState of ["GA", "TX", "", "  ", "Florida", "FLA"]) {
      const estimate = made(at({ dealerState, dealerFee: { kind: "not_disclosed" } }));
      expect(estimate.coverage, dealerState).toBe("tax_only");
      expect(lines(estimate), dealerState).toEqual([
        ["price", 30_000, 30_000],
        ["sales_tax", 1_800, 1_800],
      ]);
    }
  });

  it("is full for a Florida dealer however the state is written", () => {
    for (const dealerState of ["FL", "fl", " Fl "]) {
      expect(made(at({ dealerState })).coverage, dealerState).toBe("full");
    }
  });

  it("is none for a buyer whose state has no fair single rate", () => {
    // Georgia (its title tax), New York (local taxes), South Carolina (a cap), Connecticut (two
    // rates), Oklahoma (an excise on top), the District of Columbia and Puerto Rico.
    for (const buyerZip of ["30301", "10001", "29201", "06103", "73102", "20001", "00601"]) {
      expect(at({ buyerZip }), buyerZip).toEqual({ available: false, reason: "no_single_rate" });
    }
  });

  it("applies a state's minimum tax", () => {
    // Virginia: 4.15% of $1,000 is $41.50, under the $75 minimum.
    expect(lines(at({ buyerZip: "23219", priceDollars: 1_000 }))[1]).toEqual(["sales_tax", 75, 75]);
    expect(lines(at({ buyerZip: "23219", priceDollars: 30_000 }))[1]).toEqual([
      "sales_tax",
      1_245,
      1_245,
    ]);
    // West Virginia: $30 on a car under $500.
    expect(lines(at({ buyerZip: "25301", priceDollars: 300 }))[1]).toEqual(["sales_tax", 30, 30]);
  });
});

describe("why there is no estimate", () => {
  it("says no_price, then unknown_zip, then no_single_rate", () => {
    for (const priceDollars of [null, 0]) {
      expect(at({ priceDollars })).toEqual({ available: false, reason: "no_price" });
      expect(at({ priceDollars, buyerZip: "x", dealerState: "GA" })).toEqual({
        available: false,
        reason: "no_price",
      });
    }
    for (const buyerZip of [
      "99999",
      "00000",
      "3310",
      "331011",
      "",
      " 33101",
      "K1A0B1",
      "__proto__",
    ]) {
      expect(at({ buyerZip }), buyerZip).toEqual({ available: false, reason: "unknown_zip" });
    }
    expect(at({ buyerZip: "99999", dealerState: "GA" })).toEqual({
      available: false,
      reason: "unknown_zip",
    });
  });

  it("never says not_florida", () => {
    for (const buyerZip of ["33101", "75201", "30301", "99999"]) {
      for (const dealerState of ["FL", "GA", ""]) {
        const estimate = at({ buyerZip, dealerState });
        expect(!estimate.available && estimate.reason === "not_florida").toBe(false);
      }
    }
  });

  it("refuses amounts no listing or quote has, as a fault in the caller", () => {
    for (const priceDollars of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => at({ priceDollars })).toThrow(RangeError);
    }
    expect(() => at({ dealerFee: { kind: "disclosed", dollars: -5 } })).toThrow(RangeError);
    expect(() => at({ extras: [{ kind: "shipping", low: 900, high: 400, taxed: false }] })).toThrow(
      RangeError,
    );
    // Also for a buyer whose estimate would be tax only or none.
    expect(() => at({ buyerZip: "30301", priceDollars: 2.5 })).toThrow(RangeError);
  });
});

describe("the buyer's state", () => {
  it("comes from the ZIP code", () => {
    expect(stateOfZip("33101")).toBe("FL");
    expect(stateOfZip("32004")).toBe("FL");
    expect(stateOfZip("75201")).toBe("TX");
    expect(stateOfZip("99999")).toBeUndefined();
    expect(stateOfZip("constructor")).toBeUndefined();
  });

  it("gives every state with a fair rate its tax-only line, and every other state none", () => {
    // One ZIP code in each of the 50 states and the District (a downtown or capital ZIP code
    // the zipcodes package puts in that state).
    const zips: Record<string, string> = {
      AL: "36104",
      AK: "99501",
      AZ: "85004",
      AR: "72201",
      CA: "94105",
      CO: "80202",
      CT: "06103",
      DE: "19901",
      DC: "20001",
      FL: "33101",
      GA: "30301",
      HI: "96813",
      ID: "83702",
      IL: "60601",
      IN: "46204",
      IA: "50309",
      KS: "66603",
      KY: "40202",
      LA: "70112",
      ME: "04101",
      MD: "21201",
      MA: "02108",
      MI: "48226",
      MN: "55401",
      MS: "39201",
      MO: "63101",
      MT: "59601",
      NE: "68508",
      NV: "89101",
      NH: "03301",
      NJ: "07102",
      NM: "87501",
      NY: "10001",
      NC: "27601",
      ND: "58501",
      OH: "43215",
      OK: "73102",
      OR: "97204",
      PA: "19103",
      RI: "02903",
      SC: "29201",
      SD: "57501",
      TN: "37219",
      TX: "75201",
      UT: "84111",
      VT: "05401",
      VA: "23219",
      WA: "98101",
      WV: "25301",
      WI: "53703",
      WY: "82001",
    };
    // Written out by hand, apart from STATE_RATES: the lead's allowlist, each with the tax on a
    // $30,000 car at its rate, rounded half up (New Jersey's 6.625% is $1,987.50, so $1,988;
    // Minnesota's 6.875% is $2,062.50, so $2,063).
    const taxOnly: Record<string, number> = {
      FL: 1_800,
      ID: 1_800,
      IN: 2_100,
      KY: 1_800,
      ME: 1_650,
      MA: 1_875,
      MI: 1_800,
      MN: 2_063,
      MS: 1_500,
      NJ: 1_988,
      RI: 2_100,
      TX: 1_875,
      VT: 1_800,
      VA: 1_245,
      WV: 1_800,
    };
    expect(Object.keys(zips).length).toBe(51);
    expect(Object.keys(taxOnly).length).toBe(15);
    for (const [state, buyerZip] of Object.entries(zips)) {
      expect(stateOfZip(buyerZip), buyerZip).toBe(state);
      // A dealer outside Florida, so that a Florida buyer is tax only too.
      const estimate = at({ buyerZip, dealerState: "GA" });
      const tax = taxOnly[state];
      if (tax === undefined) {
        expect(estimate, state).toEqual({ available: false, reason: "no_single_rate" });
        // The same with a Florida dealer.
        expect(at({ buyerZip }), state).toEqual({ available: false, reason: "no_single_rate" });
      } else {
        expect(made(estimate).coverage, state).toBe("tax_only");
        expect(lines(estimate), state).toEqual([
          ["price", 30_000, 30_000],
          ["sales_tax", tax, tax],
        ]);
      }
    }
  });
});

describe("every estimate it gives", () => {
  it("passes estimateFault, across prices, fees, plates, extras and every Florida ZIP code", () => {
    const zips = [
      ...floridaZipCodes(),
      "32004",
      "33102",
      "75201",
      "55401",
      "23219",
      "30301",
      "99999",
    ];
    const prices = [1, 499, 4_999, 5_000, 5_001, 24_999, 30_025, 180_000, 2_500_000];
    const fees: DealerFee[] = [
      { kind: "disclosed", dollars: 0 },
      { kind: "disclosed", dollars: 1_299 },
      { kind: "disclosed", dollars: 9_999 },
      { kind: "not_disclosed" },
      { kind: "none" },
    ];
    const plates = ["moved", "none", undefined] as const;
    const extraSets = [
      [],
      [{ kind: "shipping", low: 0, high: 0, taxed: false }],
      [{ kind: "shipping", low: 400, high: 1_500, taxed: true }],
    ] as const;
    let count = 0;
    for (const [index, buyerZip] of zips.entries()) {
      // Every ZIP code once with every price; the other choices turn with the index, so the
      // sweep covers each combination many times without running all of them on every ZIP.
      for (const [step, priceDollars] of prices.entries()) {
        const dealerFee = fees[(index + step) % fees.length] as DealerFee;
        const plate = plates[(index + 2 * step) % plates.length];
        const extras = extraSets[(index + step) % extraSets.length];
        for (const dealerState of ["FL", "GA"]) {
          for (const asOf of [NOW, new Date("2027-06-01T12:00:00Z")]) {
            const estimate = estimateOutTheDoor(
              { priceDollars, buyerZip, dealerState, dealerFee, plate, extras },
              asOf,
            );
            expect(estimateFault(estimate), `${buyerZip} ${priceDollars}`).toBeUndefined();
            if (estimate.available) {
              const price = estimate.lines[0];
              expect(price?.low).toBe(priceDollars);
              expect(estimate.high - estimate.low).toBeGreaterThanOrEqual(0);
              count += 1;
            }
          }
        }
      }
    }
    expect(count).toBeGreaterThan(30_000);
  });
});

describe("what the estimator accepts", () => {
  const source = { citation: "a test", readOn: "2026-11-29" };
  const median = (low: number, high: number): EstimateOptions => ({
    typicalDealerFee: { value: { low, high }, source },
  });

  it("refuses the two inputs the review found, which made estimates estimateFault rejects", () => {
    // An untaxed extra line of the largest safe integer made totals that are not safe integers.
    expect(() =>
      at({
        extras: [
          {
            kind: "shipping",
            low: Number.MAX_SAFE_INTEGER,
            high: Number.MAX_SAFE_INTEGER,
            taxed: false,
          },
        ],
      }),
    ).toThrow(RangeError);
    // A typical fee given low above high inverted the fee line and the tax line.
    expect(() =>
      estimateOutTheDoor(
        input({ dealerFee: { kind: "not_disclosed" } }),
        NOW,
        median(1_300, 1_000),
      ),
    ).toThrow(RangeError);
  });

  it("holds every amount to the ceiling, and the extra lines to their number", () => {
    expect(AMOUNT_MAX_DOLLARS).toBe(1_000_000_000);
    const extra = (amount: number) =>
      [{ kind: "shipping", low: 0, high: amount, taxed: true }] as const;
    expect(made(at({ priceDollars: AMOUNT_MAX_DOLLARS })).coverage).toBe("full");
    expect(() => at({ priceDollars: AMOUNT_MAX_DOLLARS + 1 })).toThrow(RangeError);
    expect(() => at({ dealerFee: { kind: "disclosed", dollars: AMOUNT_MAX_DOLLARS + 1 } })).toThrow(
      RangeError,
    );
    expect(made(at({ extras: extra(AMOUNT_MAX_DOLLARS) })).high).toBeGreaterThan(
      AMOUNT_MAX_DOLLARS,
    );
    expect(() => at({ extras: extra(AMOUNT_MAX_DOLLARS + 1) })).toThrow(RangeError);
    const many = (count: number) =>
      Array.from(
        { length: count },
        () => ({ kind: "shipping", low: 1, high: 2, taxed: false }) as const,
      );
    expect(made(at({ extras: many(EXTRA_LINES_MAX) })).lines.length).toBe(4 + EXTRA_LINES_MAX);
    expect(() => at({ extras: many(EXTRA_LINES_MAX + 1) })).toThrow(RangeError);
    for (const [low, high] of [
      [-1, 5],
      [1.5, 5],
      [0, AMOUNT_MAX_DOLLARS + 1],
      [Number.NaN, 5],
    ]) {
      expect(
        () =>
          estimateOutTheDoor(
            input({ dealerFee: { kind: "not_disclosed" } }),
            NOW,
            median(low as number, high as number),
          ),
        `${low} ${high}`,
      ).toThrow(RangeError);
    }
    expect(
      made(
        estimateOutTheDoor(
          input({ dealerFee: { kind: "not_disclosed" } }),
          NOW,
          median(1_299, 1_299),
        ),
      ).lines[1],
    ).toMatchObject({ kind: "dealer_fee", low: 1_299, high: 1_299 });
  });

  it("gives, for every input it accepts, an estimate that passes estimateFault", () => {
    // A seeded generator, so a failure can be run again. The amounts are drawn from edges (0, 1,
    // the ceiling, just past it, the largest safe integer) as well as from ordinary values, and
    // a range's ends at random, so that a low above its high comes up too.
    let seed = 20_261_129;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T;
    const edges = [0, 1, 4_999, 5_000, 30_025, AMOUNT_MAX_DOLLARS, AMOUNT_MAX_DOLLARS + 1];
    const amount = () =>
      next() < 0.05
        ? pick([Number.MAX_SAFE_INTEGER, -1, 2.5])
        : next() < 0.5
          ? pick(edges)
          : Math.floor(next() * 100_000);
    const zips = [
      "33101",
      "33556",
      "32004",
      "34102",
      "33004",
      "75201",
      "55401",
      "23219",
      "30301",
      "99999",
    ];
    let accepted = 0;
    let refused = 0;
    for (let round = 0; round < 6_000; round += 1) {
      const dealerFee: DealerFee = pick([
        { kind: "disclosed", dollars: amount() },
        { kind: "not_disclosed" },
        { kind: "none" },
      ] as const);
      const extras = Array.from(
        { length: pick([0, 0, 1, 2, EXTRA_LINES_MAX, EXTRA_LINES_MAX + 1]) },
        () => ({
          kind: "shipping" as const,
          low: amount(),
          high: amount(),
          taxed: next() < 0.5,
        }),
      );
      const options = next() < 0.3 ? median(amount(), amount()) : {};
      const given: OutTheDoorInput = {
        priceDollars: next() < 0.05 ? null : amount(),
        buyerZip: pick(zips),
        dealerState: pick(["FL", "fl", "GA", ""]),
        dealerFee,
        plate: pick(["moved", "none", undefined] as const),
        extras,
      };
      let estimate: OutTheDoorEstimate;
      try {
        estimate = estimateOutTheDoor(
          given,
          pick([NOW, new Date("2027-03-01T12:00:00Z")]),
          options,
        );
      } catch (error) {
        expect(error, JSON.stringify(given)).toBeInstanceOf(RangeError);
        refused += 1;
        continue;
      }
      expect(estimateFault(estimate), JSON.stringify({ given, options })).toBeUndefined();
      accepted += 1;
    }
    expect(accepted).toBeGreaterThan(500);
    expect(refused).toBeGreaterThan(500);
  });
});
