// Every sentence a buyer reads about an estimate (src/estimate/wording.ts), pinned word for word
// for each case: the card's line, the items behind it, the assumptions, what is left out, and why
// there is none.

import { describe, expect, it } from "vitest";
import { estimateOutTheDoor } from "../src/estimate/estimator.js";
import type { OutTheDoorEstimate, OutTheDoorInput } from "../src/estimate/types.js";
import {
  assumptionText,
  breakdownItems,
  breakdownText,
  cardEstimateLines,
  countyNamesOfZip,
  dollarText,
  percentText,
  unavailableText,
} from "../src/estimate/wording.js";

const NOW = new Date("2026-11-29T17:00:00Z");
const CAR = "2022 Honda CR-V EX";

const input = (over: Partial<OutTheDoorInput> = {}): OutTheDoorInput => ({
  priceDollars: 30_000,
  buyerZip: "33101",
  dealerState: "FL",
  dealerFee: { kind: "none" },
  plate: "moved",
  ...over,
});

function worded(over: Partial<OutTheDoorInput>, asOf = NOW) {
  const given = input(over);
  const estimate = estimateOutTheDoor(given, asOf);
  return {
    estimate,
    card: cardEstimateLines(estimate),
    text: breakdownText(estimate, { carName: CAR, buyerZip: given.buyerZip, asOf }),
  };
}

const LEAVES_OUT = "It leaves out a trade-in, rebates, financing costs, and add-on products.";
const NOT_A_QUOTE =
  "This is an estimate from public tax rates and typical fees, not a quote from the dealer.";
const TAX_ONLY_END = [
  "Local taxes, the dealer's fees, and state title and registration fees are not in it.",
  "This is an estimate from the state's sales tax rate, not a quote from the dealer.",
];

describe("the card's line", () => {
  it("gives a full estimate as a range to the nearest $100", () => {
    // $32,990 to $33,619.
    expect(worded({ dealerFee: { kind: "not_disclosed" }, plate: undefined }).card).toEqual([
      "Out the door: about $33,000 to $33,600",
    ]);
  });

  it("gives one figure when both ends round to the same $100", () => {
    // Hamilton, no fee, no plate: $32,256 to $32,291.
    expect(worded({ buyerZip: "32052", plate: "none" }).card).toEqual([
      "Out the door: about $32,300",
    ]);
  });

  it("rounds half up", () => {
    const made = (low: number, high: number) =>
      ({ available: true, coverage: "full", low, high, lines: [], assumptions: [] }) as const;
    expect(cardEstimateLines(made(31_850, 32_549))).toEqual([
      "Out the door: about $31,900 to $32,500",
    ]);
    expect(cardEstimateLines(made(31_849, 31_850))).toEqual([
      "Out the door: about $31,800 to $31,900",
    ]);
  });

  it("gives a tax-only estimate in two lines", () => {
    expect(worded({ buyerZip: "75201" }).card).toEqual([
      "With state sales tax: about $31,900",
      "Local taxes and fees not included",
    ]);
  });

  it("gives no line when there is no estimate", () => {
    expect(worded({ buyerZip: "30301" }).card).toEqual([]);
    expect(worded({ priceDollars: null }).card).toEqual([]);
    expect(worded({ buyerZip: "99999" }).card).toEqual([]);
  });
});

describe("the items behind it", () => {
  it("a Miami-Dade car with the typical fee and the plate not known", () => {
    expect(worded({ dealerFee: { kind: "not_disclosed" }, plate: undefined }).text).toBe(
      [
        `What the ${CAR} would cost out the door:`,
        "Price: $30,000",
        "Dealer's fee, the typical range for Florida dealers: $1,000 to $1,300",
        "Florida sales tax, 6%: $1,860 to $1,878",
        "County surtax, 1% of the first $5,000 (Miami-Dade County): $50",
        "Title and registration: $80 to $97 if you move a plate you have, or $356 to $391 for a new plate",
        "Total: $32,990 to $33,619",
        "The dealer's fee is the typical range for Florida dealers, since this dealer does not list its own.",
        "Title and registration cover both cases, since it is not known whether you have a plate to move.",
        LEAVES_OUT,
        NOT_A_QUOTE,
      ].join("\n"),
    );
  });

  it("a Collier car with the dealer's own fee and a plate to move", () => {
    expect(worded({ buyerZip: "34102", dealerFee: { kind: "disclosed", dollars: 995 } }).text).toBe(
      [
        `What the ${CAR} would cost out the door:`,
        "Price: $30,000",
        "Dealer's fee, the dealer's own figure: $995",
        "Florida sales tax, 6%: $1,860",
        "County surtax, none in Collier County: $0",
        "Title and registration, moving your plate: $80 to $97",
        "Total: $32,935 to $32,952",
        LEAVES_OUT,
        NOT_A_QUOTE,
      ].join("\n"),
    );
  });

  it("a Hamilton car with no dealer's fee and a new plate", () => {
    expect(worded({ buyerZip: "32052", plate: "none" }).text).toBe(
      [
        `What the ${CAR} would cost out the door:`,
        "Price: $30,000",
        "Florida sales tax, 6%: $1,800",
        "County surtax, 2% of the first $5,000 (Hamilton County): $100",
        "Title and registration, new plate: $356 to $391",
        "Total: $32,256 to $32,291",
        LEAVES_OUT,
        NOT_A_QUOTE,
      ].join("\n"),
    );
  });

  it("a ZIP code across counties, with shipping", () => {
    const { text } = worded({
      buyerZip: "33556",
      dealerFee: { kind: "disclosed", dollars: 1_000 },
      extras: [{ kind: "shipping", low: 400, high: 800, taxed: false }],
    });
    expect(text).toBe(
      [
        `What the ${CAR} would cost out the door:`,
        "Price: $30,000",
        "Dealer's fee, the dealer's own figure: $1,000",
        "Florida sales tax, 6%: $1,860",
        "County surtax, 1.5% (Hillsborough County) or 1% (Pasco County) of the first $5,000: $50 to $75",
        "Title and registration, moving your plate: $80 to $97",
        "Shipping: $400 to $800",
        "Total, with shipping: $33,390 to $33,832",
        "The surtax covers each county your ZIP code reaches, since it crosses a county line.",
        LEAVES_OUT,
        NOT_A_QUOTE,
      ].join("\n"),
    );
  });

  it("names every county of a ZIP code with one rate once", () => {
    // 32008, Branford: four counties, all at 1%.
    expect(worded({ buyerZip: "32008" }).text.split("\n")[3]).toBe(
      "County surtax, 1% of the first $5,000 (Lafayette, Gilchrist, Suwannee, or Dixie County): $50",
    );
  });

  it("a Florida ZIP code that is not in the county table", () => {
    const { text } = worded({ buyerZip: "32004" });
    expect(text.split("\n").slice(3, 6)).toEqual([
      "County surtax, none to 2% of the first $5,000, by your county: $0 to $100",
      "Title and registration, moving your plate: $80 to $97",
      "Total: $31,880 to $31,997",
    ]);
    expect(text).toContain(
      "The surtax covers every Florida county's rate, since your ZIP code is not in the county table.",
    );
  });

  it("Broward's surtax at 2027's rate", () => {
    const { text } = worded({ buyerZip: "33004" }, new Date("2027-01-01T00:00:00-05:00"));
    expect(text.split("\n")[3]).toBe(
      "County surtax, 1.25% of the first $5,000 (Broward County): $63",
    );
  });

  it("a tax-only estimate: a Texas buyer, and a Florida buyer with a Georgia dealer", () => {
    expect(worded({ buyerZip: "75201", dealerFee: { kind: "not_disclosed" } }).text).toBe(
      [
        `What the ${CAR} would cost with Texas sales tax:`,
        "Price: $30,000",
        "Texas sales tax, 6.25%: $1,875",
        "Total: $31,875",
        ...TAX_ONLY_END,
      ].join("\n"),
    );
    expect(worded({ dealerState: "GA" }).text).toBe(
      [
        `What the ${CAR} would cost with Florida sales tax:`,
        "Price: $30,000",
        "Florida sales tax, 6%: $1,800",
        "Total: $31,800",
        ...TAX_ONLY_END,
      ].join("\n"),
    );
    expect(worded({ buyerZip: "55401" }).text.split("\n")[2]).toBe(
      "Minnesota sales tax, 6.875%: $2,063",
    );
  });

  it("says a state's minimum when it decides the tax", () => {
    expect(worded({ buyerZip: "23219", priceDollars: 1_000 }).text.split("\n")[2]).toBe(
      "Virginia sales tax, the $75 minimum: $75",
    );
    expect(worded({ buyerZip: "23219" }).text.split("\n")[2]).toBe(
      "Virginia sales tax, 4.15%: $1,245",
    );
  });

  it("says this car when no car is named", () => {
    const estimate = estimateOutTheDoor(input(), NOW);
    expect(breakdownText(estimate, { carName: null, buyerZip: "33101", asOf: NOW })).toMatch(
      /^What this car would cost out the door:\n/,
    );
  });

  it("gives each item a label, an amount and its line, with the total last", () => {
    const estimate = estimateOutTheDoor(input({ dealerFee: { kind: "not_disclosed" } }), NOW);
    const items = breakdownItems(estimate, { carName: CAR, buyerZip: "33101", asOf: NOW });
    expect(items.map((entry) => entry.kind)).toEqual([
      "price",
      "dealer_fee",
      "sales_tax",
      "county_surtax",
      "state_fees",
      "total",
    ]);
    expect(items[1]).toEqual({
      kind: "dealer_fee",
      label: "Dealer's fee, the typical range for Florida dealers",
      amount: "$1,000 to $1,300",
      text: "Dealer's fee, the typical range for Florida dealers: $1,000 to $1,300",
    });
    expect(
      breakdownItems(
        { available: false, reason: "no_price" },
        { carName: CAR, buyerZip: "33101", asOf: NOW },
      ),
    ).toEqual([]);
  });
});

describe("why there is none", () => {
  it("is one fixed sentence for each reason", () => {
    expect(worded({ priceDollars: null }).text).toBe(
      "The dealer has not listed a price for this car, so I can't estimate what it would cost.",
    );
    expect(worded({ buyerZip: "99999" }).text).toBe(
      "I don't know that ZIP code, so I can't work out the tax.",
    );
    expect(worded({ buyerZip: "30301" }).text).toBe(
      "I can estimate the tax only for Florida and a few states with one statewide rate, and yours is not one of them yet.",
    );
    expect(unavailableText("not_florida")).toBe(unavailableText("no_single_rate"));
  });
});

describe("the assumptions", () => {
  it("are one sentence each", () => {
    const estimate: OutTheDoorEstimate = estimateOutTheDoor(input(), NOW);
    expect(assumptionText("plate_unknown", estimate)).toBe(
      "Title and registration cover both cases, since it is not known whether you have a plate to move.",
    );
    expect(assumptionText("zip_crosses_counties", estimate)).toBe(
      "The surtax covers each county your ZIP code reaches, since it crosses a county line.",
    );
    expect(assumptionText("zip_county_unknown", estimate)).toBe(
      "The surtax covers every Florida county's rate, since your ZIP code is not in the county table.",
    );
  });
});

describe("the small helpers", () => {
  it("write dollars and rates as a buyer reads them", () => {
    expect(dollarText(31_900)).toBe("$31,900");
    expect(dollarText(0)).toBe("$0");
    expect([600, 625, 687.5, 662.5, 415, 550, 50, 125, 0, 200].map(percentText)).toEqual([
      "6%",
      "6.25%",
      "6.875%",
      "6.625%",
      "4.15%",
      "5.5%",
      "0.5%",
      "1.25%",
      "0%",
      "2%",
    ]);
  });

  it("names the counties of a ZIP code", () => {
    expect(countyNamesOfZip("33101", NOW)).toEqual(["Miami-Dade County"]);
    expect(countyNamesOfZip("33556", NOW)).toEqual(["Hillsborough County", "Pasco County"]);
    expect(countyNamesOfZip("32810", NOW)).toEqual(["Orange County"]);
    expect(countyNamesOfZip("32004", NOW)).toEqual([]);
    expect(countyNamesOfZip("75201", NOW)).toEqual([]);
  });
});

describe("what a buyer reads", () => {
  it("never names a source a buyer should not see, and is plain ASCII", () => {
    const texts: string[] = [];
    for (const buyerZip of ["33101", "34102", "33556", "32004", "75201", "30301", "99999"]) {
      for (const dealerFee of [
        { kind: "not_disclosed" },
        { kind: "disclosed", dollars: 700 },
        { kind: "none" },
      ] as const) {
        for (const plate of ["moved", "none", undefined] as const) {
          const { card, text } = worded({ buyerZip, dealerFee, plate });
          texts.push(...card, text);
        }
      }
    }
    for (const text of texts) {
      expect(text).not.toMatch(/CarEdge|caredge|DR-15DSS|TIP|Census/);
      expect(/^[\x20-\x7e\n]*$/.test(text), text).toBe(true);
    }
  });
});
