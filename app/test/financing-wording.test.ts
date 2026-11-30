// The financing comparison's fixed text (src/dealers/financing-wording.ts): every layout it can
// have, the ranking within a term only, the dealer's lower rate named, a stated payment above or
// below its rate, no line over 30 characters where names allow, and none of the words of advice.
// The figures were worked by hand (test/financing-math.test.ts has the working).

import { describe, expect, it } from "vitest";
import type { StoredOffer } from "../src/dealers/financing-store.js";
import {
  type ComparisonBasis,
  comparisonText,
  FINANCING_LINE_WIDTH,
  FINANCING_SENTENCES,
  rateText,
} from "../src/dealers/financing-wording.js";

let made = 0;
function offer(over: Partial<StoredOffer> = {}): StoredOffer {
  made += 1;
  return {
    id: `00000000-0000-4000-8000-${String(made).padStart(12, "0")}`,
    source: "buyer",
    lender: "Navy Federal",
    aprThousandths: 6490,
    termMonths: 60,
    amountCents: null,
    monthlyCents: null,
    paymentCheck: null,
    paymentDifferenceCents: null,
    threadId: null,
    sourceCheck: "in_buyer_words",
    recordedAt: new Date("2026-11-30T15:00:00Z"),
    ...over,
  };
}

const DEALER = {
  source: "dealer" as const,
  lender: "Coral Springs Honda",
  threadId: "00000000-0000-4000-8000-0000000000aa",
  sourceCheck: "amounts_in_text" as const,
};
const QUOTE: ComparisonBasis = { kind: "quote", amountCents: 2_850_000, downCents: null };

describe("the comparison's text", () => {
  it("shows each offer on the one amount and names the lowest interest within a term", () => {
    const text = comparisonText(QUOTE, [offer(), offer({ ...DEALER, aprThousandths: 5900 })]);
    expect(text).toBe(
      [
        "On $28,500 financed:",
        "(your latest written quote's",
        "total)",
        "",
        "Coral Springs Honda",
        "5.90% for 60 months",
        "$549.66 a month",
        "$4,479.72 in interest",
        "From their email.",
        "",
        "Navy Federal",
        "6.49% for 60 months",
        "$557.50 a month",
        "$4,950.12 in interest",
        "",
        "Lowest interest:",
        "Coral Springs Honda",
        "$470.40 less interest than the",
        "next.",
        "",
        "These are the figures you and",
        "the dealer gave me. I haven't",
        "checked them with any lender.",
      ].join("\n"),
    );
  });

  it("names where the amount came from: a quote less a down payment, or the buyer's own amount", () => {
    const down = comparisonText({ kind: "quote", amountCents: 2_550_000, downCents: 300_000 }, [
      offer(),
    ]);
    expect(down.split("\n").slice(0, 4)).toEqual([
      "On $25,500 financed:",
      "(your latest written quote's",
      "total, less your $3,000 down)",
      "",
    ]);
    const own = comparisonText({ kind: "buyer", amountCents: 2_850_000 }, [offer()]);
    expect(own.split("\n").slice(0, 2)).toEqual([
      "On $28,500 financed:",
      "(the amount you gave me)",
    ]);
  });

  it("shows one offer alone with nothing ranked, and whose figures they are", () => {
    expect(comparisonText(QUOTE, [offer()]).split("\n").slice(4)).toEqual([
      "Navy Federal",
      "6.49% for 60 months",
      "$557.50 a month",
      "$4,950.12 in interest",
      "",
      "These are the figures you gave",
      "me. I haven't checked them",
      "with any lender.",
    ]);
    const dealerOnly = comparisonText(QUOTE, [offer({ ...DEALER, sourceCheck: "not_checked" })]);
    expect(dealerOnly).toContain("As I read their attachment.");
    expect(dealerOnly).toContain("These are the figures the\ndealer gave me.");
  });

  it("ranks nothing when no two offers share a term, and says why", () => {
    const text = comparisonText(QUOTE, [
      offer({ termMonths: 72 }),
      offer({ lender: "Ally", aprThousandths: 4900, termMonths: 36 }),
    ]);
    expect(text).not.toContain("Lowest");
    expect(text).toContain(
      "These run for different\nlengths, so the totals aren't\nlike for like.",
    );
    // Shortest term first.
    expect(text.indexOf("Ally")).toBeLessThan(text.indexOf("Navy Federal"));
  });

  it("ranks each term two offers share, by its term, and leaves a tie unranked", () => {
    const text = comparisonText(QUOTE, [
      offer(),
      offer({ lender: "Chase", aprThousandths: 6990 }),
      offer({ lender: "Ally", aprThousandths: 4900, termMonths: 36 }),
      offer({ lender: "PenFed", aprThousandths: 5250, termMonths: 36 }),
      offer({ lender: "Suncoast", aprThousandths: 7000, termMonths: 72 }),
    ]);
    expect(text).toContain("Lowest interest at 36 months:\nAlly\n");
    expect(text).toContain("Lowest interest at 60 months:\nNavy Federal\n");
    expect(text).not.toContain("Lowest interest at 72 months");
    expect(text).not.toContain("different lengths");
    const tie = comparisonText(QUOTE, [offer(), offer({ lender: "Chase" })]);
    expect(tie).not.toContain("Lowest");
    expect(tie.indexOf("Navy Federal")).toBeLessThan(tie.indexOf("Chase"));
  });

  it("says when a stated payment is above or below what its rate gives", () => {
    const above = comparisonText(QUOTE, [
      offer({
        amountCents: 2_850_000,
        monthlyCents: 58_870,
        paymentCheck: "payment_above_rate",
        paymentDifferenceCents: 3120,
      }),
    ]);
    expect(above).toContain("Their payment is $31.20 a\nmonth more than this rate\ngives.");
    const below = comparisonText(QUOTE, [
      offer({ paymentCheck: "payment_below_rate", paymentDifferenceCents: -2500 }),
    ]);
    expect(below).toContain("Their payment is $25 a month\nless than this rate gives.");
    const matches = comparisonText(QUOTE, [
      offer({ paymentCheck: "matches_rate", paymentDifferenceCents: 150 }),
    ]);
    expect(matches).not.toContain("Their payment");
  });

  it("says whose figures they are, for every mix of sources", () => {
    const second = { ...DEALER, lender: "Kendall Toyota", threadId: "t2" };
    for (const [offers, words] of [
      [[offer()], "you"],
      [[offer(DEALER)], "the dealer"],
      [[offer(DEALER), offer({ ...DEALER, termMonths: 72 })], "the dealer"],
      [[offer(DEALER), offer(second)], "the dealers"],
      [[offer(), offer(DEALER)], "you and the dealer"],
      [[offer(), offer(DEALER), offer(second)], "you and the dealers"],
    ] as const) {
      expect(comparisonText(QUOTE, offers).replaceAll("\n", " ")).toContain(
        `These are the figures ${words} gave me. I haven't checked them with any lender.`,
      );
    }
  });

  it("writes rates with two decimals, or three when they have them", () => {
    expect([0, 1, 50, 5900, 6490, 6125, 6005, 6050, 30_000].map(rateText)).toEqual([
      "0.00%",
      "0.001%",
      "0.05%",
      "5.90%",
      "6.49%",
      "6.125%",
      "6.005%",
      "6.05%",
      "30.00%",
    ]);
  });

  it("refuses to write a comparison of nothing", () => {
    expect(() => comparisonText(QUOTE, [])).toThrow();
  });
});

describe("every text the comparison can write", () => {
  /** Every layout: each mix of sources, checks, terms and closings, on each kind of amount. */
  function everyText(): string[] {
    const bases: ComparisonBasis[] = [
      QUOTE,
      { kind: "quote", amountCents: 1_234_567, downCents: 123_456 },
      { kind: "buyer", amountCents: 50_000 },
    ];
    const sets: StoredOffer[][] = [
      [offer()],
      [offer(DEALER)],
      [offer({ ...DEALER, sourceCheck: "not_checked" })],
      [offer(), offer({ ...DEALER, aprThousandths: 5900 })],
      [offer(), offer({ lender: "Chase" })],
      [offer({ termMonths: 72 }), offer({ lender: "Ally", termMonths: 36 })],
      [
        offer({ paymentCheck: "payment_above_rate", paymentDifferenceCents: 123_456 }),
        offer({ lender: "Ally", paymentCheck: "payment_below_rate", paymentDifferenceCents: -9 }),
        offer({ lender: "PenFed", aprThousandths: 0, termMonths: 96 }),
        offer({ lender: "Truist", aprThousandths: 30_000, termMonths: 96 }),
        offer({ lender: "Suncoast", aprThousandths: 29_999, termMonths: 12 }),
        offer({ ...DEALER, aprThousandths: 1, termMonths: 12, threadId: "t3" }),
      ],
    ];
    return bases.flatMap((basis) => sets.map((offers) => comparisonText(basis, offers)));
  }

  it("keeps every line to 30 characters but a lender's name", () => {
    const names = new Set([
      "Navy Federal",
      "Coral Springs Honda",
      "Chase",
      "Ally",
      "PenFed",
      "Truist",
      "Suncoast",
    ]);
    for (const text of everyText()) {
      for (const line of text.split("\n")) {
        if (!names.has(line)) {
          expect(line.length, line).toBeLessThanOrEqual(FINANCING_LINE_WIDTH);
        }
      }
    }
  });

  it("never advises: no best, recommend, should, save, qualify, approve, deal or good", () => {
    const forbidden =
      /\b(best|recommend\w*|should|sav(e|es|ed|ing|ings)|qualif\w*|approv\w*|deal|good|great|cheap\w*|better|pick|choose|go with|you could get)\b/i;
    // The fixed sentences themselves, filled with a figure, and every layout made of them.
    const filled = Object.values(FINANCING_SENTENCES).map((sentence) =>
      typeof sentence === "string" ? sentence : String((sentence as (n: number) => string)(6490)),
    );
    for (const text of [...filled, ...everyText()]) {
      expect(text, text).not.toMatch(forbidden);
    }
  });
});
