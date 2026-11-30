// The fixed texts a buyer reads about written quotes (src/dealers/quote-wording.ts): each text,
// with every sentence it can end in, the side-by-side order and its "not comparable" list, the
// measured saving, and no line over 30 characters where the names allow. Every dealer and car
// is invented.

import { describe, expect, it } from "vitest";
import type { QuoteFlag } from "../src/dealers/quote-facts.js";
import type { StoredQuote } from "../src/dealers/quote-store.js";
import {
  QUOTE_LINE_WIDTH,
  QUOTE_SENTENCES,
  type QuoteView,
  quoteDollars,
  quoteText,
  savingText,
  sideBySideText,
  wrapped,
} from "../src/dealers/quote-wording.js";
import type { QuoteLine, QuoteProblem } from "../src/dealers/quotes.js";

const NOW = new Date("2026-11-29T17:00:00Z");
let seq = 0;

const line = (kind: QuoteLine["kind"], cents: number): QuoteLine => ({
  kind,
  label: "Line",
  cents,
});

/** The contract's example: Coral Springs Honda's quote on a 2023 CR-V EX-L. */
const EXAMPLE_LINES = [
  line("price", 2_850_000),
  line("dealer_fee", 99_900),
  line("add_on", 49_500),
  line("tax", 181_000),
  line("state_fee", 33_800),
];
const total = (lines: readonly QuoteLine[]) => lines.reduce((sum, entry) => sum + entry.cents, 0);

function stored(over: Partial<StoredQuote> = {}): StoredQuote {
  seq += 1;
  const lines = over.lines ?? EXAMPLE_LINES;
  return {
    id: `q-${seq}`,
    seq,
    threadId: "t-1",
    listingId: "l-1",
    emailId: "e-1",
    attachmentRef: null,
    statedTotalCents: total(lines),
    itemised: true,
    sums: true,
    differenceCents: 0,
    problems: [],
    flags: ["tax_as_expected"] as QuoteFlag[],
    expectedTaxLowCents: 180_000,
    expectedTaxHighCents: 182_000,
    taxReason: null,
    recordedAt: NOW,
    lines,
    ...over,
  };
}

const view = (quote: StoredQuote, dealer = "Coral Springs Honda"): QuoteView => ({
  dealer,
  car: "2023 Honda CR-V EX-L",
  quote,
});

/** Every line of a text is at most 30 characters, but the names'. */
function expectFits(text: string, names: readonly string[] = []) {
  for (const entry of text.split("\n")) {
    if (!names.includes(entry)) {
      expect(entry.length, entry).toBeLessThanOrEqual(QUOTE_LINE_WIDTH);
    }
  }
}

/** Nothing a text says judges a deal, promises a result, or says what a buyer will save. */
function expectClaimsNothing(text: string) {
  expect(text).not.toMatch(/deal\b|great|good|best|guarantee|promise|will save|you save|bargain/i);
}

describe("one written quote", () => {
  it("reads as the contract's example, one line a kind, the sum then the largest remarks", () => {
    const text = quoteText(view(stored({ flags: ["tax_as_expected", "has_add_ons"] })), NOW);
    expect(text).toBe(
      [
        "Coral Springs Honda",
        "2023 Honda CR-V EX-L",
        "Out the door: $32,142",
        "Price $28,500",
        "Dealer fee $999",
        "Add-ons $495",
        "Tax $1,810",
        "Tag and title $338",
        "Adds up.",
        "Includes $495 of add-ons.",
        "Tax as expected.",
      ].join("\n"),
    );
    expectFits(text);
    expectClaimsNothing(text);
  });

  it("sums each kind into one line, shows no dealer's label, and keeps the kinds in a fixed order", () => {
    const lines = [
      line("tax", 170_000),
      line("price", 2_900_000),
      line("trade_in", -500_000),
      line("dealer_fee", 59_900),
      line("dealer_fee", 40_000),
      line("discount", -50_050),
      line("tax", 5_000),
      line("other", 12_000),
      line("state_fee", 33_800),
    ];
    const text = quoteText(
      view(
        stored({
          lines,
          flags: [],
          taxReason: "no_listing",
          expectedTaxLowCents: null,
          expectedTaxHighCents: null,
        }),
      ),
      NOW,
    );
    expect(text.split("\n").slice(2)).toEqual([
      "Out the door: $26,706.50",
      "Price $29,000",
      "Dealer fee $999",
      "Discount -$500.50",
      "Trade-in -$5,000",
      "Other $120",
      "Tax $1,750",
      "Tag and title $338",
      "Adds up.",
    ]);
    expect(text).not.toContain("Line");
  });

  it("ends in every sentence it can, at most two past the sum, the largest in dollars", () => {
    const fee = [
      line("price", 2_850_000),
      line("dealer_fee", 159_900),
      line("add_on", 49_500),
      line("tax", 203_200),
      line("state_fee", 33_800),
    ];
    const text = quoteText(
      view(
        stored({
          lines: fee,
          statedTotalCents: total(fee) + 10_000,
          sums: false,
          differenceCents: 10_000,
          problems: ["lines_do_not_sum"],
          flags: ["tax_higher", "dealer_fee_above_typical", "has_add_ons"],
        }),
      ),
      NOW,
    );
    // Tax $2,032 against $1,820 at most: $212 more. Fee $1,599 is $299 above $1,300. Add-ons $495.
    // The two largest in dollars are the add-ons and the fee, so the tax's remark is left out.
    expect(text.split("\n").slice(-5)).toEqual([
      "Doesn't add up: the lines come",
      "to $32,964.",
      "Includes $495 of add-ons.",
      "Dealer fee is above the usual",
      "$1,000 to $1,300.",
    ]);
    // On its own, the tax's remark reads so.
    const feeOnly = quoteText(
      view(stored({ lines: fee, statedTotalCents: total(fee), flags: ["tax_higher"] })),
      NOW,
    );
    expect(feeOnly.split("\n").slice(-3)).toEqual([
      "Adds up.",
      "Tax is $212 more than I",
      "expect.",
    ]);
    const lower = quoteText(
      view(
        stored({
          flags: ["tax_lower"],
          lines: [line("price", 2_850_000), line("tax", 100_000)],
          statedTotalCents: 2_950_000,
        }),
      ),
      NOW,
    );
    expect(lower.split("\n").slice(-3)).toEqual(["Adds up.", "Tax is $800 less than I", "expect."]);
    // Not judged: nothing about the tax at all.
    const unjudged = quoteText(
      view(
        stored({
          flags: [],
          taxReason: "tax_only",
          expectedTaxLowCents: null,
          expectedTaxHighCents: null,
        }),
      ),
      NOW,
    );
    expect(unjudged.split("\n").at(-1)).toBe("Adds up.");
    for (const text_ of [text, feeOnly, lower, unjudged]) {
      expectFits(text_);
      expectClaimsNothing(text_);
    }
  });

  it("for a quote that cannot be checked, gives the total if any and one fixed sentence", () => {
    const cases: [Partial<StoredQuote>, string[]][] = [
      [
        {
          lines: [],
          itemised: false,
          sums: false,
          differenceCents: null,
          problems: ["no_lines", "no_price", "no_tax_or_fee"],
          statedTotalCents: 3_100_000,
        },
        ["Their total: $31,000", ...wrapped(QUOTE_SENTENCES.noBreakdown)],
      ],
      [
        {
          itemised: false,
          sums: false,
          differenceCents: null,
          problems: ["no_total"],
          statedTotalCents: null,
        },
        wrapped(QUOTE_SENTENCES.noTotal),
      ],
      [
        { itemised: false, problems: ["two_prices"] as QuoteProblem[] },
        ["Their total: $32,142", ...wrapped(QUOTE_SENTENCES.notOneBreakdown)],
      ],
    ];
    for (const [over, ending] of cases) {
      const text = quoteText(view(stored(over)), NOW);
      expect(text.split("\n")).toEqual(["Coral Springs Honda", "2023 Honda CR-V EX-L", ...ending]);
      expectFits(text);
      expectClaimsNothing(text);
    }
    expect(wrapped(QUOTE_SENTENCES.noBreakdown)).toEqual([
      "They gave a total with no",
      "breakdown, so I can't check it",
      "yet.",
    ]);
    // A car that was matched to none is not named.
    expect(quoteText({ ...view(stored()), car: null }, NOW).split("\n")[1]).toBe(
      "Out the door: $32,142",
    );
  });

  it("keeps a long name whole on its own line", () => {
    const name = "Sunshine State Honda of Greater Fort Lauderdale";
    const text = quoteText(view(stored(), name), NOW);
    expect(text.split("\n")[0]).toBe(name);
    expectFits(text, [name]);
  });
});

describe("quotes side by side", () => {
  it("ranks those that add up, lowest first, three lines each, then names the lowest", () => {
    const first = stored({
      lines: [line("price", 2_900_000), line("tax", 174_000)],
      statedTotalCents: 3_074_000,
      flags: ["tax_as_expected"],
    });
    const lowest = stored({
      lines: [line("price", 2_800_000), line("tax", 210_000)],
      statedTotalCents: 3_010_000,
      flags: ["tax_higher"],
      expectedTaxHighCents: 170_000,
    });
    const text = sideBySideText(
      [view(first, "Coral Springs Honda"), view(lowest, "Pembroke Pines Honda")],
      4,
      NOW,
    );
    expect(text).toBe(
      [
        "Pembroke Pines Honda",
        "Out the door: $30,100",
        "Tax is $400 more than I",
        "expect.",
        "",
        "Coral Springs Honda",
        "Out the door: $30,740",
        "Tax as expected.",
        "",
        "Lowest: Pembroke Pines Honda,",
        "$640 under the next.",
      ].join("\n"),
    );
    expectClaimsNothing(text ?? "");
  });

  it("lists the others under 'Not comparable yet' with why, and holds the most it shows", () => {
    const good = stored({ statedTotalCents: 3_214_200 });
    const off = stored({ sums: false, differenceCents: 100, problems: ["lines_do_not_sum"] });
    const bare = stored({
      lines: [],
      itemised: false,
      sums: false,
      differenceCents: null,
      problems: ["no_lines", "no_price", "no_tax_or_fee"],
    });
    const untotalled = stored({
      itemised: false,
      sums: false,
      differenceCents: null,
      problems: ["no_total"],
      statedTotalCents: null,
    });
    const text = sideBySideText(
      [
        view(off, "Dealer B"),
        view(good, "Dealer A"),
        view(bare, "Dealer C"),
        view(untotalled, "Dealer D"),
      ],
      4,
      NOW,
    );
    expect(text).toBe(
      [
        "Dealer A",
        "Out the door: $32,142",
        "Tax as expected.",
        "",
        "Not comparable yet",
        "Dealer B",
        "Doesn't add up yet.",
        "Dealer C",
        "No breakdown yet.",
        "Dealer D",
        "No total yet.",
      ].join("\n"),
    );
    // With room for two, the ranked one and the earliest other.
    expect(
      sideBySideText(
        [view(off, "Dealer B"), view(good, "Dealer A"), view(bare, "Dealer C")],
        2,
        NOW,
      )
        ?.split("\n")
        .filter((entry) => entry.startsWith("Dealer")),
    ).toEqual(["Dealer A", "Dealer B"]);
    expect(sideBySideText([], 4, NOW)).toBeUndefined();
    // One ranked quote names no lowest.
    expect(sideBySideText([view(good)], 4, NOW)).not.toContain("Lowest");
  });
});

describe("the measured saving", () => {
  it("is said only from savingBetween, only above zero, of two good quotes of one car", () => {
    const first = stored({ statedTotalCents: 3_278_200 });
    const last = stored({ statedTotalCents: 3_214_200 });
    expect(savingText(first, last)).toBe("That's $640 less than their\nfirst written quote.");
    expect(savingText(last, first)).toBeUndefined();
    expect(savingText(first, first)).toBeUndefined();
    expect(savingText(first, { ...last, sums: false })).toBeUndefined();
    expect(savingText(first, { ...last, listingId: "another car" })).toBeUndefined();
    expectClaimsNothing(savingText(first, last) ?? "");
  });
});

describe("amounts", () => {
  it("are whole dollars unless a quote has cents, with a minus for a credit", () => {
    expect(quoteDollars(3_184_200)).toBe("$31,842");
    expect(quoteDollars(3_184_217)).toBe("$31,842.17");
    expect(quoteDollars(5)).toBe("$0.05");
    expect(quoteDollars(-50_000)).toBe("-$500");
    expect(quoteDollars(0)).toBe("$0");
  });
});
