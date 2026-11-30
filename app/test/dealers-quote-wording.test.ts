// The fixed texts a buyer reads about written quotes (src/dealers/quote-wording.ts): each text,
// with every sentence it can end in, the words for a quote whose source code did not read, the
// side-by-side order on the same terms and its "not comparable" list, the measured saving, and no
// line over 30 characters where the names allow. Every dealer and car is invented.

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
    emailSeq: seq,
    supersedesId: null,
    threadId: "t-1",
    listingId: "l-1",
    emailId: "e-1",
    attachmentRef: null,
    sourceCheck: "amounts_in_text",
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
    hasTradeIn: lines.some((entry) => entry.kind === "trade_in"),
    lines,
    ...over,
  };
}

const view = (
  quote: StoredQuote,
  dealer = "Coral Springs Honda",
  car = "2023 Honda CR-V EX-L",
): QuoteView => ({
  dealer,
  car,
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

/** Nothing a text says judges a deal, promises a result, says what a buyer will save, or claims a check. */
function expectClaimsNothing(text: string) {
  expect(text).not.toMatch(
    /deal\b|great|good|best|guarantee|promise|will save|you save|bargain|checked|verified/i,
  );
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

  it("says a quote adds up only as read when code could not hold it to its source", () => {
    const file = quoteText(
      view(stored({ attachmentRef: "ses:abc:1", sourceCheck: "not_checked" })),
      NOW,
    );
    expect(file.split("\n").slice(-3)).toEqual([
      "Adds up, as I read their",
      "attachment.",
      "Tax as expected.",
    ]);
    const words = quoteText(view(stored({ sourceCheck: "not_checked" })), NOW);
    expect(words.split("\n").slice(-3, -1)).toEqual(["Adds up, as I read their", "email."]);
    const off = quoteText(
      view(
        stored({
          attachmentRef: "ses:abc:1",
          sourceCheck: "not_checked",
          statedTotalCents: total(EXAMPLE_LINES) + 100,
          sums: false,
          differenceCents: 100,
          problems: ["lines_do_not_sum"],
          flags: [],
        }),
      ),
      NOW,
    );
    expect(off.split("\n").slice(-4)).toEqual([
      "Tag and title $338",
      "Doesn't add up, as I read",
      "their attachment: the lines",
      "come to $32,142.",
    ]);
    for (const text of [file, words, off]) {
      expectFits(text);
      expectClaimsNothing(text);
    }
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

  it("ends in every tax sentence it can, at most two past the sum, the largest in dollars", () => {
    const fee = [
      line("price", 2_850_000),
      line("dealer_fee", 159_900),
      line("add_on", 49_500),
      line("tax", 203_200),
      line("state_fee", 33_800),
    ];
    // Fee $1,599 is $299 above $1,300; add-ons $495; the two largest, so the tax is left out.
    const text = quoteText(
      view(
        stored({ lines: fee, flags: ["tax_higher", "dealer_fee_above_typical", "has_add_ons"] }),
      ),
      NOW,
    );
    expect(text.split("\n").slice(-4)).toEqual([
      "Adds up.",
      "Includes $495 of add-ons.",
      "Dealer fee is above the usual",
      "$1,000 to $1,300.",
    ]);
    const higher = quoteText(view(stored({ lines: fee, flags: ["tax_higher"] })), NOW);
    expect(higher.split("\n").slice(-2)).toEqual(["Tax is $212 more than I", "expect."]);
    const cents = quoteText(
      view(
        stored({
          flags: ["tax_lower"],
          lines: [line("price", 2_850_000), line("tax", 100_050)],
          statedTotalCents: 2_950_050,
        }),
      ),
      NOW,
    );
    expect(cents.split("\n").slice(-2)).toEqual(["Tax is $799.50 less than I", "expect."]);
    const within = quoteText(view(stored({ flags: ["tax_within_range"] })), NOW);
    expect(within.split("\n").slice(-2)).toEqual(["Tax is within the range I'd", "expect."]);
    const unjudged = quoteText(
      view(
        stored({
          flags: [],
          taxReason: "unclassified_charges",
          expectedTaxLowCents: null,
          expectedTaxHighCents: null,
        }),
      ),
      NOW,
    );
    expect(unjudged.split("\n").at(-1)).toBe("Adds up.");
    for (const text_ of [text, higher, cents, within, unjudged]) {
      expectFits(text_);
      expectClaimsNothing(text_);
    }
  });

  it("for a quote that cannot be checked, says exactly which state it is in", () => {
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
          lines: [line("price", 3_000_000)],
          itemised: false,
          sums: false,
          differenceCents: 100_000,
          problems: ["no_tax_or_fee", "lines_do_not_sum"],
          statedTotalCents: 3_100_000,
        },
        ["Their total: $31,000", ...wrapped(QUOTE_SENTENCES.partialBreakdown)],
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
        {
          itemised: false,
          sums: false,
          differenceCents: null,
          problems: ["total_not_real"],
          statedTotalCents: 0,
        },
        wrapped(QUOTE_SENTENCES.totalNotReal),
      ],
      [
        { itemised: false, problems: ["two_prices"] as QuoteProblem[] },
        ["Their total: $32,142", ...wrapped(QUOTE_SENTENCES.notOneBreakdown)],
      ],
    ];
    for (const [over, ending] of cases) {
      const text = quoteText(view(stored(over)), NOW);
      expect(text.split("\n"), JSON.stringify(over.problems)).toEqual([
        "Coral Springs Honda",
        "2023 Honda CR-V EX-L",
        ...ending,
      ]);
      expectFits(text);
      expectClaimsNothing(text);
      expect(text).not.toContain("Their total: $0");
    }
  });

  it("keeps a long name whole on its own line", () => {
    const name = "Sunshine State Honda of Greater Fort Lauderdale";
    const text = quoteText(view(stored(), name), NOW);
    expect(text.split("\n")[0]).toBe(name);
    expectFits(text, [name]);
  });
});

describe("quotes side by side", () => {
  it("names each car, ranks on the same terms, and names the lowest with the dealer on its own line", () => {
    const first = stored({
      lines: [line("price", 2_900_000), line("tax", 174_000)],
      flags: ["tax_as_expected"],
    });
    const traded = stored({
      lines: [line("price", 3_400_000), line("trade_in", -500_000), line("tax", 210_000)],
      flags: ["tax_higher"],
      expectedTaxHighCents: 170_000,
      sourceCheck: "not_checked",
      attachmentRef: "ses:abc:1",
    });
    const text = sideBySideText(
      [
        view(first, "Coral Springs Honda"),
        view(traded, "Pembroke Pines Honda", "2022 Toyota RAV4 XLE"),
      ],
      4,
      NOW,
    );
    // Before its $5,000 trade-in the second quote is $36,100: ranked after the first's $30,740.
    expect(text).toBe(
      [
        "Coral Springs Honda",
        "2023 Honda CR-V EX-L",
        "Out the door: $30,740",
        "Tax as expected.",
        "",
        "Pembroke Pines Honda",
        "2022 Toyota RAV4 XLE",
        "Out the door: $36,100",
        "before your trade-in",
        "Tax is $400 more than I",
        "expect.",
        "Read from their attachment.",
        "",
        "Lowest:",
        "Coral Springs Honda",
        "$5,360 under the next.",
      ].join("\n"),
    );
    expectFits(text ?? "", ["Coral Springs Honda", "Pembroke Pines Honda"]);
    expectClaimsNothing(text ?? "");
  });

  it("leaves the closing sentence out for one ranked quote and for a real tie", () => {
    const a = stored({ statedTotalCents: 3_214_200 });
    const b = stored({ statedTotalCents: 3_214_200 });
    const tie = sideBySideText([view(a, "Dealer A"), view(b, "Dealer B")], 4, NOW) ?? "";
    expect(tie).not.toContain("Lowest");
    expect(tie.split("\n")[0]).toBe("Dealer A");
    expect(sideBySideText([view(a)], 4, NOW)).not.toContain("Lowest");
  });

  it("lists the others under 'Not comparable yet' with why, and holds the most it shows", () => {
    const good = stored();
    const off = stored({ sums: false, differenceCents: 100, problems: ["lines_do_not_sum"] });
    const bare = stored({
      lines: [],
      itemised: false,
      sums: false,
      differenceCents: null,
      problems: ["no_lines", "no_price", "no_tax_or_fee"],
      statedTotalCents: 3_100_000,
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
        "2023 Honda CR-V EX-L",
        "Out the door: $32,142",
        "Tax as expected.",
        "",
        "Not comparable yet",
        "Dealer B",
        "2023 Honda CR-V EX-L",
        "Doesn't add up yet.",
        "Dealer C",
        "2023 Honda CR-V EX-L",
        "No breakdown yet.",
        "Dealer D",
        "2023 Honda CR-V EX-L",
        "No total yet.",
      ].join("\n"),
    );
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
  });
});

describe("the measured saving", () => {
  it("is said only from the thread's quotes, found by code, and only above zero", () => {
    const first = stored({ statedTotalCents: 3_278_200 });
    const last = stored({ statedTotalCents: 3_214_200 });
    expect(savingText([last, first])).toBe("That's $640 less than their\nfirst written quote.");
    expect(savingText([first])).toBeUndefined();
    expect(savingText([first, stored({ statedTotalCents: 3_300_000 })])).toBeUndefined();
    expect(savingText([first, stored({ statedTotalCents: 3_278_200 })])).toBeUndefined();
    expect(savingText([first, { ...last, listingId: "another car" }])).toBeUndefined();
    expect(savingText([first, { ...last, hasTradeIn: true }])).toBeUndefined();
    expectClaimsNothing(savingText([first, last]) ?? "");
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
