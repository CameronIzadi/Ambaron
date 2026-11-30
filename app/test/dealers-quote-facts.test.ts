// What code holds a dealer's written quote against (src/dealers/quote-facts.ts): each fact with
// its figures, on both sides of each threshold, and not judged where the contract says so.
// Every figure of the expected tax here is worked by hand from the estimator's rules
// (docs/estimate.md, "The arithmetic and rounding"): 6% on the base, rounded half up to the
// dollar, and the county surtax on the first $5,000.

import { describe, expect, it } from "vitest";
import {
  dollarsToCents,
  type QuoteFactsInput,
  type QuoteListingFacts,
  quoteFacts,
  savingBetween,
  taxableBase,
  taxFact,
  wholeDollars,
} from "../src/dealers/quote-facts.js";
import { checkQuote, type QuoteLine, type QuoteLineKind } from "../src/dealers/quotes.js";

const NOW = new Date("2026-11-29T17:00:00Z");

const line = (kind: QuoteLineKind, cents: number, label = "Line"): QuoteLine => ({
  kind,
  label,
  cents,
});

/** A Miami-Dade buyer (33101: 1% surtax) and a Florida dealer, the car listed at $28,500. */
const LISTING: QuoteListingFacts = {
  price: 28_500,
  priceWithFees: null,
  estimatedDealerFees: null,
  feeDisclosure: null,
  dealerState: "FL",
  buyerZip: "33101",
};

/**
 * Price $28,500, dealer fee $999: base $29,499. Tax 6% = $1,769.94, rounded $1,770; surtax 1%
 * of $5,000 = $50. Expected tax $1,820 exactly.
 */
function facts(
  taxCents: number,
  over: { lines?: QuoteLine[]; listing?: QuoteListingFacts | null; tolerance?: number } = {},
): QuoteFactsInput {
  const lines = over.lines ?? [
    line("price", 2_850_000),
    line("dealer_fee", 99_900),
    line("tax", taxCents),
    line("state_fee", 33_800),
  ];
  const total = lines.reduce((sum, entry) => sum + entry.cents, 0);
  const check = checkQuote({
    lines,
    statedTotalCents: total,
    source: { kind: "email_text", emailRef: "e" },
  });
  return {
    lines,
    check,
    listing: over.listing === undefined ? LISTING : over.listing,
    asOf: NOW,
    toleranceCents: over.tolerance ?? 500,
  };
}

describe("dollars and cents, in one place", () => {
  it("turns whole dollars into cents and cents into dollars down or up", () => {
    expect(dollarsToCents(1_820)).toBe(182_000);
    expect(dollarsToCents(0)).toBe(0);
    expect(wholeDollars(2_949_999, "down")).toBe(29_499);
    expect(wholeDollars(2_949_999, "up")).toBe(29_500);
    expect(wholeDollars(2_949_900, "down")).toBe(29_499);
    expect(wholeDollars(2_949_900, "up")).toBe(29_499);
    expect(wholeDollars(-150, "down")).toBe(-2);
    expect(wholeDollars(-150, "up")).toBe(-1);
    expect(() => dollarsToCents(1.5)).toThrow(RangeError);
    expect(() => wholeDollars(0.5, "up")).toThrow(RangeError);
  });
});

describe("the tax a quote states", () => {
  it("is as expected inside the range widened by the tolerance, and higher or lower past it", () => {
    for (const [cents, flag, by] of [
      [182_000, "tax_as_expected", 0],
      [182_500, "tax_as_expected", 500],
      [181_500, "tax_as_expected", 500],
      [182_501, "tax_higher", 501],
      [181_499, "tax_lower", 501],
      [203_200, "tax_higher", 21_200],
      [0, "tax_lower", 182_000],
    ] as const) {
      expect(taxFact(facts(cents)), String(cents)).toEqual({
        judged: true,
        flag,
        expectedLowCents: 182_000,
        expectedHighCents: 182_000,
        quoteTaxCents: cents,
        byCents: by,
      });
    }
    // A tolerance of nothing judges a cent.
    expect(taxFact(facts(182_001, { tolerance: 0 }))).toMatchObject({ flag: "tax_higher" });
  });

  it("adds every tax line, and takes the county surtax as the estimator does", () => {
    const lines = [
      line("price", 2_850_000),
      line("dealer_fee", 99_900),
      line("tax", 177_000, "State tax"),
      line("tax", 5_000, "County surtax"),
    ];
    expect(taxFact(facts(0, { lines }))).toMatchObject({
      flag: "tax_as_expected",
      quoteTaxCents: 182_000,
    });
  });

  it("widens the base to every reading of a trade-in, a discount, an add-on or another line", () => {
    const lines = [
      line("price", 2_850_000),
      line("dealer_fee", 99_900),
      line("add_on", 49_500),
      line("discount", -100_000),
      line("trade_in", -500_000),
      line("tax", 152_000),
    ];
    // Low base: $28,500 + $999 - $1,000 - $5,000 = $23,499, tax $1,410 + $50 = $1,460.
    // High base: $28,500 + $999 + $495 = $29,994, tax $1,800 (from $1,799.64) + $50 = $1,850.
    expect(taxableBase(lines)).toEqual({ lowCents: 2_349_900, highCents: 2_999_400 });
    expect(taxFact(facts(0, { lines }))).toEqual({
      judged: true,
      flag: "tax_as_expected",
      expectedLowCents: 146_000,
      expectedHighCents: 185_000,
      quoteTaxCents: 152_000,
      byCents: 0,
    });
    // The state's fees and the tax lines are never in the base.
    expect(
      taxableBase([line("price", 1_000_000), line("state_fee", 33_800), line("tax", 60_000)]),
    ).toEqual({ lowCents: 1_000_000, highCents: 1_000_000 });
  });

  it("rounds a base of cents outward, so the range only widens", () => {
    // $10,000.50: low base $10,000 (tax $600 + $50), high $10,001 (tax $600.06 -> $600 + $50).
    const lines = [line("price", 1_000_050), line("tax", 65_003)];
    expect(taxFact(facts(0, { lines }))).toMatchObject({
      expectedLowCents: 65_000,
      expectedHighCents: 65_000,
      flag: "tax_as_expected",
    });
  });

  it("is not judged without a full Florida estimate, a matched listing or an itemised quote", () => {
    expect(taxFact(facts(182_000, { listing: null }))).toEqual({
      judged: false,
      reason: "no_listing",
    });
    expect(taxFact(facts(182_000, { listing: { ...LISTING, buyerZip: null } }))).toEqual({
      judged: false,
      reason: "no_buyer_zip",
    });
    // A Texas buyer: the estimate is the price with the base rate alone, so the tax is not judged.
    expect(taxFact(facts(182_000, { listing: { ...LISTING, buyerZip: "75201" } }))).toEqual({
      judged: false,
      reason: "tax_only",
    });
    // A dealer outside Florida, for a Florida buyer: tax only too.
    expect(taxFact(facts(182_000, { listing: { ...LISTING, dealerState: "GA" } }))).toEqual({
      judged: false,
      reason: "tax_only",
    });
    expect(taxFact(facts(182_000, { listing: { ...LISTING, buyerZip: "00000" } }))).toEqual({
      judged: false,
      reason: "unknown_zip",
    });
    const noTotal = facts(182_000);
    const unitemised = { ...noTotal, check: { ...noTotal.check, itemised: false } };
    expect(taxFact(unitemised)).toEqual({ judged: false, reason: "quote_not_itemised" });
  });
});

describe("the other facts", () => {
  it("flags a Florida dealer's fee above the typical range's high end, and only above it", () => {
    const at = (feeCents: number) =>
      quoteFacts(
        facts(0, {
          lines: [line("price", 2_850_000), line("dealer_fee", feeCents), line("tax", 182_000)],
        }),
      );
    expect(at(130_000).flags).not.toContain("dealer_fee_above_typical");
    expect(at(130_001).flags).toContain("dealer_fee_above_typical");
    expect(at(130_001).dealerFee).toMatchObject({
      cents: 130_001,
      typical: { low: 1_000, high: 1_300 },
    });
    // Two fee lines are summed.
    const two = quoteFacts(
      facts(0, {
        lines: [
          line("price", 2_850_000),
          line("dealer_fee", 99_900),
          line("dealer_fee", 59_900),
          line("tax", 182_000),
        ],
      }),
    );
    expect(two.flags).toContain("dealer_fee_above_typical");
    // Not judged for a dealer outside Florida, or with no listing to say where the dealer is.
    const georgia = quoteFacts(facts(0, { listing: { ...LISTING, dealerState: "GA" } }));
    expect(georgia.dealerFee.typical).toBeNull();
    expect(quoteFacts(facts(0, { listing: null })).dealerFee.typical).toBeNull();
  });

  it("flags add-ons with their sum", () => {
    const with_ = quoteFacts(
      facts(0, {
        lines: [
          line("price", 2_850_000),
          line("add_on", 49_500),
          line("add_on", 19_900),
          line("tax", 182_000),
        ],
      }),
    );
    expect(with_.flags).toContain("has_add_ons");
    expect(with_.addOnsCents).toBe(69_400);
    expect(quoteFacts(facts(182_000)).flags).not.toContain("has_add_ons");
  });

  it("holds the price against the listing's, both ways, and not without one", () => {
    const priced = (cents: number) =>
      quoteFacts(facts(0, { lines: [line("price", cents), line("tax", 182_000)] }));
    expect(priced(2_850_001).flags).toContain("price_above_listing");
    expect(priced(2_849_999).flags).toContain("price_below_listing");
    const same = priced(2_850_000);
    expect(same.flags.filter((flag) => flag.startsWith("price_"))).toEqual([]);
    expect(same.price).toEqual({ quoteCents: 2_850_000, listingCents: 2_850_000 });
    const noPrice = quoteFacts(facts(182_000, { listing: { ...LISTING, price: null } }));
    expect(noPrice.price).toBeNull();
    expect(quoteFacts(facts(182_000, { listing: null })).price).toBeNull();
  });

  it("holds the dealer's fee against the listing's own disclosure", () => {
    const disclosed = (listing: Partial<QuoteListingFacts>, feeCents = 99_900) =>
      quoteFacts(
        facts(0, {
          lines: [line("price", 2_850_000), line("dealer_fee", feeCents), line("tax", 182_000)],
          listing: { ...LISTING, ...listing },
        }),
      );
    const estimated = { estimatedDealerFees: 899, feeDisclosure: "added" };
    expect(disclosed(estimated).flags).toContain("dealer_fee_above_listing");
    expect(disclosed(estimated).dealerFee.listingDollars).toBe(899);
    expect(disclosed(estimated, 89_900).flags).not.toContain("dealer_fee_above_listing");
    // A price with fees above the price discloses the difference.
    expect(disclosed({ priceWithFees: 29_499 }).flags).not.toContain("dealer_fee_above_listing");
    expect(disclosed({ priceWithFees: 29_400 }).flags).toContain("dealer_fee_above_listing");
    // A listing that says the dealer charges none: any fee is above it.
    expect(disclosed({ feeDisclosure: "no_dealer_fees" }).flags).toContain(
      "dealer_fee_above_listing",
    );
    // Nothing disclosed: not judged.
    const none = disclosed({});
    expect(none.flags).not.toContain("dealer_fee_above_listing");
    expect(none.dealerFee.listingDollars).toBeNull();
  });

  it("judges nothing from lines that are not real", () => {
    const lines = [line("price", 2_850_000), line("add_on", -49_500), line("tax", 999_999)];
    const result = quoteFacts(facts(0, { lines }));
    expect(result.flags).toEqual([]);
    expect(result.tax).toEqual({ judged: false, reason: "quote_not_itemised" });
  });

  it("keeps its flags in one order", () => {
    const result = quoteFacts(
      facts(0, {
        lines: [
          line("price", 2_900_000),
          line("dealer_fee", 159_900),
          line("add_on", 49_500),
          line("tax", 300_000),
        ],
      }),
    );
    expect(result.flags).toEqual([
      "tax_higher",
      "dealer_fee_above_typical",
      "has_add_ons",
      "price_above_listing",
    ]);
  });
});

describe("the saving between two quotes", () => {
  const quote = (over: Partial<Parameters<typeof savingBetween>[0]> = {}) => ({
    threadId: "t",
    listingId: "l",
    statedTotalCents: 3_200_000,
    itemised: true,
    sums: true,
    ...over,
  });

  it("is the first total less the last, between two good quotes of one car in one thread", () => {
    expect(savingBetween(quote(), quote({ statedTotalCents: 3_136_000 }))).toBe(64_000);
    // Measured, and may be nothing or below: the wording says nothing of those.
    expect(savingBetween(quote(), quote())).toBe(0);
    expect(savingBetween(quote(), quote({ statedTotalCents: 3_300_000 }))).toBe(-100_000);
  });

  it("is not measured otherwise", () => {
    const last = quote({ statedTotalCents: 3_136_000 });
    expect(savingBetween(quote({ itemised: false }), last)).toBeNull();
    expect(savingBetween(quote(), { ...last, sums: false })).toBeNull();
    expect(savingBetween(quote({ statedTotalCents: null }), last)).toBeNull();
    expect(savingBetween(quote(), { ...last, listingId: "other" })).toBeNull();
    expect(savingBetween(quote({ listingId: null }), { ...last, listingId: null })).toBeNull();
    expect(savingBetween(quote(), { ...last, threadId: "other" })).toBeNull();
  });
});
