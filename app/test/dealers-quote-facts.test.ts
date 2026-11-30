// What code holds a dealer's written quote against (src/dealers/quote-facts.ts): each fact with
// its figures, on both sides of each threshold, and not judged where the contract says so; which
// quote of a thread is current; and the saving code measures in a thread. Every figure of the
// expected tax here is worked by hand from the estimator's rules (docs/estimate.md, "The
// arithmetic and rounding"): 6% on the base, rounded half up to the dollar, and the county surtax
// on the first $5,000, then each end widened by $2 for that rounding.

import { describe, expect, it } from "vitest";
import {
  currentQuote,
  dollarsToCents,
  ESTIMATE_ROUNDING_CENTS,
  type OrderedQuote,
  type QuoteFactsInput,
  type QuoteListingFacts,
  quoteFacts,
  quotesByEmail,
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
 * of $5,000 = $50. Expected tax $1,820, so the range is $1,818 to $1,822 with the rounding.
 */
function facts(
  taxCents: number | null,
  over: { lines?: QuoteLine[]; listing?: QuoteListingFacts | null; tolerance?: number } = {},
): QuoteFactsInput {
  const lines = over.lines ?? [
    line("price", 2_850_000),
    line("dealer_fee", 99_900),
    ...(taxCents === null ? [] : [line("tax", taxCents)]),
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
    expect(ESTIMATE_ROUNDING_CENTS).toBe(200);
  });
});

describe("the tax a quote states", () => {
  it("is as expected inside the range widened by the tolerance, and higher or lower past it", () => {
    for (const [cents, flag, by] of [
      [182_000, "tax_as_expected", 0],
      [182_700, "tax_as_expected", 500],
      [181_300, "tax_as_expected", 500],
      [182_701, "tax_higher", 501],
      [181_299, "tax_lower", 501],
      [203_200, "tax_higher", 21_000],
    ] as const) {
      expect(taxFact(facts(cents)), String(cents)).toEqual({
        judged: true,
        flag,
        expectedLowCents: 181_800,
        expectedHighCents: 182_200,
        quoteTaxCents: cents,
        byCents: by,
      });
    }
  });

  it("holds at exactly each edge with no tolerance, a correct tax never outside", () => {
    expect(taxFact(facts(182_200, { tolerance: 0 }))).toMatchObject({ flag: "tax_as_expected" });
    expect(taxFact(facts(182_201, { tolerance: 0 }))).toMatchObject({
      flag: "tax_higher",
      byCents: 1,
    });
    expect(taxFact(facts(181_800, { tolerance: 0 }))).toMatchObject({ flag: "tax_as_expected" });
    expect(taxFact(facts(181_799, { tolerance: 0 }))).toMatchObject({
      flag: "tax_lower",
      byCents: 1,
    });
    // The exact tax in cents on $29,499: $1,769.94 + $50 = $1,819.94, inside at no tolerance.
    expect(taxFact(facts(181_994, { tolerance: 0 }))).toMatchObject({ flag: "tax_as_expected" });
  });

  it("rounds a base of cents outward, where the two directions differ", () => {
    // $10,008.50: down to $10,008, tax $600.48 -> $600, + $50; up to $10,009, $600.54 -> $601,
    // + $50. So $650 to $651, widened to $648 to $653. The exact $600.51 + $50 is inside.
    const lines = [line("price", 1_000_850), line("tax", 65_051)];
    expect(taxFact(facts(0, { lines, tolerance: 0 }))).toEqual({
      judged: true,
      flag: "tax_as_expected",
      expectedLowCents: 64_800,
      expectedHighCents: 65_300,
      quoteTaxCents: 65_051,
      byCents: 0,
    });
  });

  it("holds a quote under the county surtax's cap", () => {
    // $4,000: tax $240 and 1% surtax on all of it, $40: $280, widened to $278 to $282.
    const lines = [line("price", 400_000), line("tax", 28_000)];
    expect(taxFact(facts(0, { lines }))).toMatchObject({
      expectedLowCents: 27_800,
      expectedHighCents: 28_200,
      flag: "tax_as_expected",
    });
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

  it("says only 'within range' on an uncertain base, and judges nothing outside it with an add-on", () => {
    const lines = (taxCents: number, withAddOn = true) => [
      line("price", 2_850_000),
      line("dealer_fee", 99_900),
      ...(withAddOn ? [line("add_on", 49_500)] : []),
      line("discount", -100_000),
      line("trade_in", -500_000),
      line("tax", taxCents),
    ];
    // Low base: $28,500 + $999 - $1,000 - $5,000 = $23,499, tax $1,410 + $50 = $1,460.
    // High base: $28,500 + $999 + $495 = $29,994, tax $1,800 (from $1,799.64) + $50 = $1,850.
    expect(taxableBase(lines(0))).toEqual({ lowCents: 2_349_900, highCents: 2_999_400 });
    expect(taxFact(facts(0, { lines: lines(152_000) }))).toEqual({
      judged: true,
      flag: "tax_within_range",
      expectedLowCents: 145_800,
      expectedHighCents: 185_200,
      quoteTaxCents: 152_000,
      byCents: 0,
    });
    // Outside the widest range with an add-on: some such charges carry the surtax on their own.
    expect(taxFact(facts(0, { lines: lines(300_000) }))).toEqual({
      judged: false,
      reason: "unclassified_charges",
    });
    expect(taxFact(facts(0, { lines: [...lines(300_000, false), line("other", 10_000)] }))).toEqual(
      { judged: false, reason: "unclassified_charges" },
    );
    // With only credits, outside the range is said, from the nearer end.
    // High base $29,499 ($1,820 + rounding $2 = $1,822 at most).
    expect(taxFact(facts(0, { lines: lines(300_000, false) }))).toMatchObject({
      flag: "tax_higher",
      byCents: 300_000 - 182_200,
    });
    // The state's fees and the tax lines are never in the base.
    expect(
      taxableBase([line("price", 1_000_000), line("state_fee", 33_800), line("tax", 60_000)]),
    ).toEqual({ lowCents: 1_000_000, highCents: 1_000_000 });
  });

  it("keeps its high end when the low end of the base is at or below nothing", () => {
    // $4,000 less a $4,000 trade-in, with $338 of state fees: the low end of the base is nothing;
    // the high end, $4,000: $240 + $40, widened to $282.
    const lines = [
      line("price", 400_000),
      line("trade_in", -400_000),
      line("tax", 0),
      line("state_fee", 33_800),
    ];
    expect(taxFact(facts(0, { lines }))).toEqual({
      judged: true,
      flag: "tax_within_range",
      expectedLowCents: 0,
      expectedHighCents: 28_200,
      quoteTaxCents: 0,
      byCents: 0,
    });
  });

  it("is not judged with no tax line, never read as a tax of nothing", () => {
    expect(taxFact(facts(null))).toEqual({ judged: false, reason: "no_tax_line" });
    expect(quoteFacts(facts(null)).flags).not.toContain("tax_lower");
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
    expect(taxFact(facts(182_000, { listing: { ...LISTING, buyerZip: "75201" } }))).toEqual({
      judged: false,
      reason: "tax_only",
    });
    expect(taxFact(facts(182_000, { listing: { ...LISTING, dealerState: "GA" } }))).toEqual({
      judged: false,
      reason: "tax_only",
    });
    expect(taxFact(facts(182_000, { listing: { ...LISTING, buyerZip: "00000" } }))).toEqual({
      judged: false,
      reason: "unknown_zip",
    });
    const base = facts(182_000);
    const unitemised = { ...base, check: { ...base.check, itemised: false } };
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
    const georgia = quoteFacts(facts(182_000, { listing: { ...LISTING, dealerState: "GA" } }));
    expect(georgia.dealerFee.typical).toBeNull();
    expect(quoteFacts(facts(182_000, { listing: null })).dealerFee.typical).toBeNull();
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
    expect(quoteFacts(facts(182_000, { listing: { ...LISTING, price: null } })).price).toBeNull();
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
    expect(disclosed(estimated, 89_900).flags).not.toContain("dealer_fee_above_listing");
    expect(disclosed({ priceWithFees: 29_400 }).flags).toContain("dealer_fee_above_listing");
    expect(disclosed({ feeDisclosure: "no_dealer_fees" }).flags).toContain(
      "dealer_fee_above_listing",
    );
    expect(disclosed({}).flags).not.toContain("dealer_fee_above_listing");
  });

  it("judges nothing from lines that are not real, and keeps the store's sign flag", () => {
    const lines = [line("price", 2_850_000), line("add_on", -49_500), line("tax", 999_999)];
    const result = quoteFacts(facts(0, { lines }));
    expect(result.flags).toEqual([]);
    expect(quoteFacts({ ...facts(182_000), signAssumed: true }).flags).toContain("sign_assumed");
  });
});

/** An ordered quote: email `emailSeq`, stored `seq`, passing unless told otherwise. */
function ordered(over: Partial<OrderedQuote> & { seq: number; emailSeq: number }): OrderedQuote {
  return {
    id: `q-${over.seq}`,
    supersedesId: null,
    attachmentRef: null,
    listingId: "car",
    statedTotalCents: 3_200_000,
    itemised: true,
    sums: true,
    sourceCheck: "amounts_in_text",
    hasTradeIn: false,
    ...over,
  };
}

describe("a thread's current quote", () => {
  it("is chosen by the order of the source emails, never by when a reading was stored", () => {
    const older = ordered({ seq: 9, emailSeq: 1 });
    const newer = ordered({ seq: 2, emailSeq: 5 });
    expect(currentQuote([newer, older])?.id).toBe(newer.id);
  });

  it("puts a superseding reading in place of the one it replaces", () => {
    const first = ordered({ seq: 1, emailSeq: 3, sums: false, attachmentRef: "a" });
    const replacing = ordered({ seq: 2, emailSeq: 3, supersedesId: first.id, attachmentRef: "a" });
    expect(quotesByEmail([first, replacing]).map((quote) => quote.id)).toEqual([replacing.id]);
  });

  it("within one email, prefers the reading that passes, then the one checked, then an attachment", () => {
    const words = ordered({ seq: 1, emailSeq: 2, sums: false });
    const file = ordered({ seq: 2, emailSeq: 2, attachmentRef: "a", sourceCheck: "not_checked" });
    expect(currentQuote([words, file])?.id).toBe(file.id);
    const checked = ordered({ seq: 3, emailSeq: 4 });
    const unchecked = ordered({
      seq: 4,
      emailSeq: 4,
      attachmentRef: "a",
      sourceCheck: "not_checked",
    });
    expect(currentQuote([checked, unchecked])?.id).toBe(checked.id);
    const bothChecked = ordered({ seq: 5, emailSeq: 6 });
    const fileToo = ordered({ seq: 6, emailSeq: 6, attachmentRef: "a" });
    expect(currentQuote([bothChecked, fileToo])?.id).toBe(fileToo.id);
  });
});

describe("the saving in a thread", () => {
  it("is the first passing quote's total less the current one's, found by code", () => {
    const first = ordered({ seq: 1, emailSeq: 1, statedTotalCents: 3_278_200 });
    const last = ordered({ seq: 2, emailSeq: 2, statedTotalCents: 3_214_200 });
    expect(savingBetween([last, first])).toBe(64_000);
    // A rise, or nothing, is measured and never said by the wording.
    expect(
      savingBetween([first, ordered({ seq: 3, emailSeq: 2, statedTotalCents: 3_300_000 })]),
    ).toBe(-21_800);
  });

  it("is not measured for one quote, a failing current one, another car or other terms", () => {
    const first = ordered({ seq: 1, emailSeq: 1 });
    expect(savingBetween([first])).toBeNull();
    expect(savingBetween([first, ordered({ seq: 2, emailSeq: 2, sums: false })])).toBeNull();
    expect(savingBetween([first, ordered({ seq: 2, emailSeq: 2, listingId: "other" })])).toBeNull();
    expect(savingBetween([first, ordered({ seq: 2, emailSeq: 2, hasTradeIn: true })])).toBeNull();
    expect(
      savingBetween([
        ordered({ seq: 1, emailSeq: 1, listingId: null }),
        ordered({ seq: 2, emailSeq: 2, listingId: null }),
      ]),
    ).toBeNull();
    // A first quote that does not pass is passed over for the first that does.
    const failing = ordered({ seq: 1, emailSeq: 1, itemised: false });
    const passing = ordered({ seq: 2, emailSeq: 2, statedTotalCents: 3_300_000 });
    const current = ordered({ seq: 3, emailSeq: 3, statedTotalCents: 3_200_000 });
    expect(savingBetween([failing, passing, current])).toBe(100_000);
  });
});
