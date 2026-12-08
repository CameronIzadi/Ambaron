// What the public calculator page gets (src/estimate/calculator.ts, through src/estimate/index.ts):
// a price and a ZIP code in, the estimate with its labelled lines and fixed sentences out.

import { describe, expect, it } from "vitest";
import * as estimateFolder from "../src/estimate/index.js";
import { CALCULATOR_PRICE_MAX, calculatorEstimate } from "../src/estimate/index.js";
import { estimateFault } from "../src/estimate/types.js";

const NOW = new Date("2026-11-29T17:00:00Z");

describe("the public calculator", () => {
  it("works the contract's example: a $30,000 car in Miami-Dade, plate not known", () => {
    // Fee $1,299 (the median); tax 6% of $31,299 = $1,877.94, so $1,878; surtax 1% of $5,000;
    // state fees $80 to $391.
    const result = calculatorEstimate({ priceDollars: 30_000, zip: "33101" }, NOW);
    expect(estimateFault(result.estimate)).toBeUndefined();
    expect(result.lines.map((line) => [line.label, line.amount])).toEqual([
      ["Price", "$30,000"],
      ["Dealer's fee, the median for Florida dealers", "$1,299"],
      ["Florida sales tax, 6%", "$1,878"],
      ["County surtax, 1% of the first $5,000 (Miami-Dade County)", "$50"],
      ["Title and registration", "$80 to $391"],
      ["Total", "$33,307 to $33,618"],
    ]);
    expect(result.assumptions).toEqual([
      "The dealer's fee is the median Florida dealers charge, since each dealer sets its own.",
      "Title and registration cover both cases, since it is not known whether you have a plate to move.",
    ]);
    expect(result.notes).toEqual([
      "It leaves out a trade-in, rebates, financing costs, and add-on products.",
      "This is an estimate from public tax rates and typical fees, not a quote from the dealer.",
    ]);
    expect(result.unavailable).toBeNull();
  });

  it("takes the plate when the shopper gives it", () => {
    const moved = calculatorEstimate({ priceDollars: 30_000, zip: "33101", plate: "moved" }, NOW);
    expect(moved.lines.at(-1)?.amount).toBe("$33,307 to $33,324");
    expect(moved.assumptions.length).toBe(1);
    const none = calculatorEstimate({ priceDollars: 30_000, zip: "33101", plate: "none" }, NOW);
    expect(none.lines.at(-2)).toMatchObject({
      label: "Title and registration, new plate",
      amount: "$356 to $391",
    });
  });

  it("gives a shopper in another state the tax-only line, or a sentence that says why not", () => {
    const texas = calculatorEstimate({ priceDollars: 30_000, zip: "75201" }, NOW);
    expect(texas.estimate.available && texas.estimate.coverage).toBe("tax_only");
    expect(texas.lines.map((line) => line.text)).toEqual([
      "Price: $30,000",
      "Texas sales tax, 6.25%: $1,875",
      "Total: $31,875",
    ]);
    expect(texas.assumptions).toEqual([]);
    expect(texas.notes[0]).toBe(
      "Local taxes, the dealer's fees, and state title and registration fees are not in it.",
    );
    const georgia = calculatorEstimate({ priceDollars: 30_000, zip: "30301" }, NOW);
    expect(georgia.lines).toEqual([]);
    expect(georgia.notes).toEqual([]);
    expect(georgia.unavailable).toBe(
      "I can estimate the tax only for Florida and a few states with one statewide rate, and yours is not one of them yet.",
    );
    expect(calculatorEstimate({ priceDollars: 30_000, zip: "99999" }, NOW).unavailable).toBe(
      "I don't know that ZIP code, so I can't work out the tax.",
    );
  });

  it("refuses a price the page should have refused", () => {
    for (const priceDollars of [0, -1, 1.5, Number.NaN, CALCULATOR_PRICE_MAX + 1]) {
      expect(
        () => calculatorEstimate({ priceDollars, zip: "33101" }, NOW),
        String(priceDollars),
      ).toThrow(RangeError);
    }
    expect(
      calculatorEstimate({ priceDollars: CALCULATOR_PRICE_MAX, zip: "33101" }, NOW).estimate
        .available,
    ).toBe(true);
  });

  it("exports what the page needs and nothing of a buyer or a listing", () => {
    expect(Object.keys(estimateFolder).sort()).toEqual([
      "CALCULATOR_PRICE_MAX",
      "calculatorEstimate",
      "dollarText",
      "percentText",
    ]);
  });
});
