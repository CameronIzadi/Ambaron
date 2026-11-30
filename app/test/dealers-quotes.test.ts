// A dealer's written quote as typed data, and the check code makes of it (src/dealers/quotes.ts).
// Whether the buyer is shown a dealer's quote as a real written quote is decided from these
// checks, so they are pinned here before quotes are stored. No refund is decided from them: the
// pass has no refund guarantee.

import { describe, expect, it } from "vitest";
import {
  checkQuote,
  QUOTE_CENTS_MAX,
  QUOTE_LABEL_MAX,
  QUOTE_LINES_MAX,
  type QuoteLine,
  quoteLabel,
  SUM_TOLERANCE_CENTS,
  type WrittenQuote,
} from "../src/dealers/quotes.js";

const line = (
  kind: QuoteLine["kind"],
  cents: number,
  label: string = kind.replaceAll("_", " "),
): QuoteLine => ({
  kind,
  label,
  cents,
});

// $24,000 + $999 fee + $1,560.94 tax + $225.00 state fees - $500 discount = $26,284.94.
const LINES: QuoteLine[] = [
  line("price", 2_400_000, "Selling price"),
  line("dealer_fee", 99_900, "Pre-delivery service fee"),
  line("tax", 156_094, "Sales tax"),
  line("state_fee", 22_500, "Title and registration"),
  line("discount", -50_000, "Dealer discount"),
];
const TOTAL = 2_628_494;

const quote = (over: Partial<WrittenQuote> = {}): WrittenQuote => ({
  lines: LINES,
  statedTotalCents: TOTAL,
  source: { kind: "email_text", emailRef: "msg-1" },
  ...over,
});

describe("the check of a written quote", () => {
  it("finds nothing wrong with an itemised quote that adds up", () => {
    expect(checkQuote(quote())).toEqual({
      itemised: true,
      sums: true,
      differenceCents: 0,
      problems: [],
    });
    // Read from an attachment, the same.
    expect(
      checkQuote(quote({ source: { kind: "attachment", emailRef: "m", attachmentRef: "a" } })),
    ).toEqual(checkQuote(quote()));
  });

  it("allows no difference at all between the lines and the total", () => {
    expect(SUM_TOLERANCE_CENTS).toBe(0);
    for (const off of [1, -1, 100, -2_628_493]) {
      const check = checkQuote(quote({ statedTotalCents: TOTAL + off }));
      expect(check.sums, String(off)).toBe(false);
      expect(check.differenceCents).toBe(off);
      expect(check.problems).toContain("lines_do_not_sum");
    }
    // A quote that does not add up is still itemised: that is raised with the dealer.
    expect(checkQuote(quote({ statedTotalCents: TOTAL + 1 })).itemised).toBe(true);
  });

  it("is not itemised without a stated total, and then cannot be said to add up", () => {
    expect(checkQuote(quote({ statedTotalCents: null }))).toEqual({
      itemised: false,
      sums: false,
      differenceCents: null,
      problems: ["no_total"],
    });
  });

  it("is not itemised without one price, or without a tax or a fee", () => {
    const noPrice = checkQuote(quote({ lines: LINES.filter((each) => each.kind !== "price") }));
    expect(noPrice.itemised).toBe(false);
    expect(noPrice.problems).toContain("no_price");
    const twoPrices = checkQuote(quote({ lines: [...LINES, line("price", 1)] }));
    expect(twoPrices.itemised).toBe(false);
    expect(twoPrices.problems).toContain("two_prices");
    // A price and a total alone say nothing of what is paid on top of the price.
    const bare = checkQuote(
      quote({ lines: [line("price", 2_400_000)], statedTotalCents: 2_400_000 }),
    );
    expect(bare).toEqual({
      itemised: false,
      sums: true,
      differenceCents: 0,
      problems: ["no_tax_or_fee"],
    });
    // Any one of a tax, the dealer's fee or a state fee is enough.
    for (const kind of ["tax", "dealer_fee", "state_fee"] as const) {
      expect(
        checkQuote(
          quote({
            lines: [line("price", 2_400_000), line(kind, 100)],
            statedTotalCents: 2_400_100,
          }),
        ).itemised,
        kind,
      ).toBe(true);
    }
    expect(
      checkQuote(
        quote({
          lines: [line("price", 2_400_000), line("add_on", 100)],
          statedTotalCents: 2_400_100,
        }),
      ).problems,
    ).toEqual(["no_tax_or_fee"]);
  });

  it("refuses amounts no real quote has", () => {
    for (const cents of [
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      QUOTE_CENTS_MAX + 1,
      -QUOTE_CENTS_MAX - 1,
    ]) {
      const check = checkQuote(quote({ lines: [...LINES, line("other", cents)] }));
      expect(check.problems, String(cents)).toContain("amount_not_real");
      expect(check.itemised).toBe(false);
      expect(check.differenceCents).toBeNull();
      expect(check.sums).toBe(false);
    }
    for (const total of [0.5, Number.NaN, QUOTE_CENTS_MAX + 1]) {
      const check = checkQuote(quote({ statedTotalCents: total }));
      expect(check.problems, String(total)).toContain("amount_not_real");
      expect(check.itemised).toBe(false);
    }
    for (const total of [0, -100]) {
      const check = checkQuote(
        quote({
          lines: [line("price", 100), line("discount", -100 + total), line("tax", 0)],
          statedTotalCents: total,
        }),
      );
      expect(check.problems, String(total)).toContain("total_not_real");
      expect(check.itemised).toBe(false);
    }
    expect(
      checkQuote(
        quote({
          lines: [line("price", QUOTE_CENTS_MAX), line("tax", 0)],
          statedTotalCents: QUOTE_CENTS_MAX,
        }),
      ).problems,
    ).toEqual([]);
  });

  it("refuses a price, fee or tax below zero, and a discount or trade-in above it", () => {
    for (const kind of ["price", "dealer_fee", "add_on", "tax", "state_fee"] as const) {
      expect(checkQuote(quote({ lines: [...LINES, line(kind, -1)] })).problems, kind).toContain(
        "wrong_sign",
      );
    }
    for (const kind of ["discount", "trade_in"] as const) {
      expect(checkQuote(quote({ lines: [...LINES, line(kind, 1)] })).problems, kind).toContain(
        "wrong_sign",
      );
      expect(
        checkQuote(quote({ lines: [...LINES, line(kind, -1)], statedTotalCents: TOTAL - 1 }))
          .problems,
        kind,
      ).toEqual([]);
    }
    for (const cents of [-1, 1]) {
      expect(
        checkQuote(
          quote({ lines: [...LINES, line("other", cents)], statedTotalCents: TOTAL + cents }),
        ).problems,
      ).toEqual([]);
    }
  });

  it("reads no lines and too many as problems", () => {
    expect(checkQuote(quote({ lines: [] })).problems).toEqual([
      "no_lines",
      "no_price",
      "no_tax_or_fee",
    ]);
    expect(checkQuote(quote({ lines: [] })).differenceCents).toBeNull();
    const many = [
      line("price", 100),
      ...Array.from({ length: QUOTE_LINES_MAX }, () => line("tax", 1)),
    ];
    expect(
      checkQuote(quote({ lines: many, statedTotalCents: 100 + QUOTE_LINES_MAX })).problems,
    ).toEqual(["too_many_lines"]);
  });

  it("lists every problem once, in a fixed order", () => {
    const check = checkQuote(
      quote({
        lines: [line("discount", 5), line("add_on", -5), line("price", 1), line("price", 2)],
        statedTotalCents: null,
      }),
    );
    expect(check.problems).toEqual(["wrong_sign", "two_prices", "no_tax_or_fee", "no_total"]);
  });
});

describe("a quote whose lines are not real", () => {
  it("is neither itemised nor said to add up when a line has the wrong sign", () => {
    // A positive discount: the lines add to the total only by reading it as a charge.
    const check = checkQuote(
      quote({
        lines: [line("price", 100), line("tax", 10), line("discount", 5)],
        statedTotalCents: 115,
      }),
    );
    expect(check).toEqual({
      itemised: false,
      sums: false,
      differenceCents: null,
      problems: ["wrong_sign"],
    });
  });

  it("is neither itemised nor summed past the most lines a quote is read with", () => {
    const many = [
      line("price", 100),
      ...Array.from({ length: QUOTE_LINES_MAX }, () => line("tax", 1)),
    ];
    expect(checkQuote(quote({ lines: many, statedTotalCents: 100 + QUOTE_LINES_MAX }))).toEqual({
      itemised: false,
      sums: false,
      differenceCents: null,
      problems: ["too_many_lines"],
    });
    // At the most, it is read as any other.
    const most = many.slice(0, QUOTE_LINES_MAX);
    expect(checkQuote(quote({ lines: most, statedTotalCents: 100 + QUOTE_LINES_MAX - 1 }))).toEqual(
      { itemised: true, sums: true, differenceCents: 0, problems: [] },
    );
  });

  it("is neither itemised nor summed when a label is not one quoteLabel would keep", () => {
    const raw = `Doc${String.fromCharCode(0x202e)} fee${String.fromCharCode(0)}`;
    expect(quoteLabel(raw)).not.toBe(raw);
    for (const label of [raw, "  Doc fee", "see https://dealer.example/pay", "x".repeat(81)]) {
      const lines = LINES.map((each, at) => (at === 1 ? { ...each, label } : each));
      expect(checkQuote(quote({ lines })), JSON.stringify(label).slice(0, 40)).toEqual({
        itemised: false,
        sums: false,
        differenceCents: null,
        problems: ["label_not_clean"],
      });
    }
    // A label that is what quoteLabel gives back passes, an empty one included.
    for (const label of [quoteLabel(raw), ""]) {
      const lines = LINES.map((each, at) => (at === 1 ? { ...each, label } : each));
      expect(checkQuote(quote({ lines })).problems).toEqual([]);
    }
  });

  it("is neither itemised nor summed with an amount no real quote has", () => {
    const check = checkQuote(quote({ lines: [...LINES, line("other", 0.5)] }));
    expect([check.itemised, check.sums, check.differenceCents]).toEqual([false, false, null]);
  });
});

describe("a dealer's label for a line", () => {
  it("is cleaned as any outside name is, and capped", () => {
    expect(quoteLabel("  Doc   fee  ")).toBe("Doc fee");
    expect(quoteLabel("Fee, see https://dealer.example/pay")).toBe("Fee, see");
    expect(quoteLabel("<b>Etch</b>")).not.toContain("<");
    expect(quoteLabel("x".repeat(QUOTE_LABEL_MAX + 20))).toHaveLength(QUOTE_LABEL_MAX);
    expect(quoteLabel(42)).toBe("");
  });
});
