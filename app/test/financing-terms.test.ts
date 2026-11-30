// The strict readers of a loan's rate and term (src/dealers/financing-terms.ts), on generated
// inputs, and the finder of a stated offer: every accepted form read to the right number with no
// floating point, a long list of refused ones, and an offer found only as one stated offer in one
// span of one message, with Sol's and the lead's strings of the review of 2026-11-30 among them.

import { describe, expect, it } from "vitest";
import {
  isLenderName,
  mentionsIn,
  type OfferFigures,
  offerSpans,
  parseCount,
  parseRate,
  RATE_MAX_THOUSANDTHS,
  statesDownPayment,
  statesOffer,
  termMonths,
} from "../src/dealers/financing-terms.js";

/** A small seeded generator, so a failure names inputs that can be run again. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe("parseRate", () => {
  it("reads every accepted form to thousandths of a percent, generated", () => {
    const random = seeded(649);
    for (let at = 0; at < 3000; at += 1) {
      const whole = Math.floor(random() * 31);
      const places = Math.floor(random() * 4);
      const digits = Array.from({ length: places }, () => Math.floor(random() * 10)).join("");
      const percent = random() < 0.5 ? "%" : "";
      const text = `${whole}${places > 0 ? `.${digits}` : ""}${percent}`;
      const expected = whole * 1000 + Number(digits.padEnd(3, "0") || "0");
      const padded = random() < 0.2 ? ` ${text} ` : text;
      expect(parseRate(padded), JSON.stringify(padded)).toBe(
        expected > RATE_MAX_THOUSANDTHS ? undefined : expected,
      );
    }
  });

  it.each([
    ["6.49%", 6490],
    ["6.49", 6490],
    ["6.490%", 6490],
    ["6.5", 6500],
    ["6.125%", 6125],
    ["0%", 0],
    ["0", 0],
    ["0.0", 0],
    ["0.001%", 1],
    ["29.999%", 29_999],
    ["30", 30_000],
    ["30.000%", 30_000],
    ["9", 9000],
  ])("reads %s as %i", (text, thousandths) => {
    expect(parseRate(text)).toBe(thousandths);
  });

  it.each([
    "",
    " ",
    "%",
    ".",
    "6.",
    "6.%",
    ".5",
    ".5%",
    "6.4999",
    "6.4999%",
    "6,49",
    "6,49%",
    "+6.49",
    "-6.49",
    "-0",
    "(6.49)",
    "6.49 %",
    "6 .49",
    "6. 49",
    "6.49%%",
    "%6.49",
    "6.49a",
    "6.49APR",
    "6.49% APR",
    "APR",
    "06.49",
    "00",
    "007",
    "30.001",
    "31",
    "99.9",
    "100",
    "100%",
    "1e1",
    "1E1",
    "0x10",
    "6.4.9",
    "6..49",
    "Infinity",
    "NaN",
    "six",
    "6\u00a0%",
    "\uff16.49",
    "\u0666.49",
    "6\u200b.49",
    "6.49\u066a",
    "6.49\u202e",
    "1/2",
    "6-49",
    "$6.49",
    "6.49$",
    "5.9 percent",
    "0000000000006",
  ])("refuses %j", (text) => {
    expect(parseRate(text)).toBeUndefined();
  });

  it("refuses anything that is not a string", () => {
    for (const value of [6.49, null, undefined, {}, ["6.49"]]) {
      expect(parseRate(value as unknown as string)).toBeUndefined();
    }
  });
});

describe("parseCount and termMonths", () => {
  it("reads whole counts of one to three digits and nothing else, generated", () => {
    for (let count = 1; count <= 999; count += 1) {
      expect(parseCount(String(count))).toBe(count);
    }
    for (const text of [
      "0",
      "00",
      "060",
      "1000",
      "6.0",
      "60.",
      "-60",
      "+60",
      "60m",
      "6 0",
      "",
      "\uff16\uff10",
      "1e2",
    ]) {
      expect(parseCount(text), text).toBeUndefined();
    }
  });

  it("makes months from a count and the unit the tool was told, inside 12 to 96", () => {
    expect(termMonths(60, "months")).toBe(60);
    expect(termMonths(5, "years")).toBe(60);
    expect(termMonths(8, "years")).toBe(96);
    expect(termMonths(1, "years")).toBe(12);
    expect(termMonths(12, "months")).toBe(12);
    expect(termMonths(96, "months")).toBe(96);
    for (const [count, unit] of [
      [11, "months"],
      [97, "months"],
      [9, "years"],
      [60, "years"],
      [0, "months"],
      [-12, "months"],
      [1.5, "years"],
    ] as const) {
      expect(termMonths(count, unit), `${count} ${unit}`).toBeUndefined();
    }
  });
});

describe("an offer as stated in words", () => {
  const OFFER: OfferFigures = {
    aprThousandths: 6490,
    months: 60,
    amountCents: 2_850_000,
    monthlyCents: 55_750,
  };
  const BARE: OfferFigures = { ...OFFER, amountCents: null, monthlyCents: null };
  const SAID =
    "Navy Federal pre-approved me at 6.49% APR for a 60-month loan on $28,500, $557.50 a month.";

  it("finds one stated offer, with its lender, amount and payment told apart by their words", () => {
    expect(statesOffer(SAID, OFFER, "Navy Federal")).toBe(true);
    expect(statesOffer(SAID, OFFER, "navy  FEDERAL")).toBe(true);
    expect(statesOffer(SAID, BARE, "Navy Federal")).toBe(true);
    expect(statesOffer(SAID, OFFER, null)).toBe(true);
    for (const said of [
      "Navy Federal: 6.49 % for 60 months",
      "Navy Federal: 6.49 percent over 5 years",
      "Navy Federal APR 6.49, 60 months",
      "Navy Federal rate: 6.49 for 60 mo",
      "Navy Federal 6.49% for 60mo",
      "Navy Federal, 6.49% for a 60-month term",
      "Navy Federal (6.49%) for 60 months",
    ]) {
      expect(statesOffer(said, BARE, "Navy Federal"), said).toBe(true);
    }
    expect(
      statesOffer(
        "Navy Federal: 6.49% for 60 months, payment of $557.50 on a $28,500 loan",
        OFFER,
        "Navy Federal",
      ),
    ).toBe(true);
    expect(
      statesOffer(
        "Navy Federal: 6.49% for 60 months on 28500 dollars",
        { ...BARE, amountCents: 2_850_000 },
        "Navy Federal",
      ),
    ).toBe(true);
  });

  it("never takes a bare number as a rate or a term", () => {
    for (const said of [
      "Navy Federal 6.49 for 60 months",
      "Navy Federal 6.49% for 60",
      "Navy Federal said 6.49 and 60",
      "Navy Federal gave me 6.49% for sixty months",
    ]) {
      expect(statesOffer(said, BARE, "Navy Federal"), said).toBe(false);
    }
  });

  it("keeps signs and separators: a run of digits is read whole", () => {
    for (const said of [
      "Navy Federal -6.49% for 60 months",
      "Navy Federal 6,49% for 60 months",
      "Navy Federal 5.% for 60 months",
      "Navy Federal 6.4900% for 60 months",
      "Navy Federal 06.49% for 60 months",
      "Navy Federal x6.49% for 60 months",
      "Navy Federal 6.49% for -60 months",
      "Navy Federal 6.49% for 060 months",
      "Navy Federal 1e1% for 60 months",
      "Navy Federal \uff16.49% for 60 months",
    ]) {
      expect(
        statesOffer(
          said,
          { ...BARE, aprThousandths: said.includes("5.%") ? 5000 : 6490 },
          "Navy Federal",
        ),
        said,
      ).toBe(false);
    }
    expect(
      statesOffer(
        "Navy Federal 6,490% for 60 months",
        { ...BARE, aprThousandths: 6000 },
        "Navy Federal",
      ),
    ).toBe(false);
    expect(
      statesOffer(
        "Navy Federal 6,49% for 60 months",
        { ...BARE, aprThousandths: 6000 },
        "Navy Federal",
      ),
    ).toBe(false);
  });

  it("takes no money that is not an amount or a payment by its words, and refuses an unclear one", () => {
    const amount = { ...BARE, amountCents: 649_000 };
    for (const said of [
      // A price of 6,490, a ZIP, a year, a mileage and a phone number are not the amount.
      "Navy Federal 6.49% for 60 months; the car is $6,490.",
      "Navy Federal 6.49% for 60 months near 33101",
      "Navy Federal 6.49% for 60 months on a 2023 CR-V",
      "Navy Federal 6.49% for 60 months, 6,490 miles",
      "Navy Federal 6.49% for 60 months, call 305-555-0123",
      // Money with no words to say what it is.
      "Navy Federal 6.49% for 60 months, $6,490",
      // Money whose words say two things at once.
      "Navy Federal 6.49% for 60 months for $6,490 a month",
    ]) {
      expect(statesOffer(said, amount, "Navy Federal"), said).toBe(false);
    }
    // The payment is not the amount, nor the amount the payment.
    expect(
      statesOffer(SAID, { ...OFFER, amountCents: 55_750, monthlyCents: 2_850_000 }, "Navy Federal"),
    ).toBe(false);
    // A score or an income is not money of the offer.
    expect(
      statesOffer(
        "my score is 720, I make $85,000; Navy Federal 6.49% for 60 months",
        { ...BARE, amountCents: 8_500_000 },
        "Navy Federal",
      ),
    ).toBe(false);
  });

  it("takes one offer from one span: never figures of two offers mixed, nor spread over messages", () => {
    const two =
      "Navy Federal 6.49% for 60 months on $28,500, and Chase 5.90% for 72 months on $25,000";
    expect(statesOffer(two, { ...BARE, amountCents: 2_850_000 }, "Navy Federal")).toBe(true);
    expect(
      statesOffer(
        two,
        { ...BARE, aprThousandths: 5900, months: 72, amountCents: 2_500_000 },
        "Chase",
      ),
    ).toBe(true);
    // Mixed: Navy Federal's rate with Chase's term or amount, or another lender's name.
    expect(statesOffer(two, { ...BARE, months: 72 }, "Navy Federal")).toBe(false);
    expect(statesOffer(two, { ...BARE, amountCents: 2_500_000 }, "Navy Federal")).toBe(false);
    expect(statesOffer(two, BARE, "Chase")).toBe(false);
    // Two rates with no break between them give no span at all.
    expect(statesOffer("Navy Federal 6.49% 5.90% for 60 months", BARE, "Navy Federal")).toBe(false);
    // One offer across two messages is in neither.
    expect(statesOffer("Navy Federal offered 6.49%", BARE, "Navy Federal")).toBe(false);
    expect(statesOffer("for 60 months", BARE, "Navy Federal")).toBe(false);
    // A span with two lengths is no one offer.
    expect(statesOffer("Navy Federal 6.49% for 60 or 72 months", BARE, "Navy Federal")).toBe(false);
    // The lender must be named in the offer's own span, as whole words.
    expect(statesOffer("6.49% for 60 months", BARE, "Navy Federal")).toBe(false);
    expect(statesOffer("Navy Federally 6.49% for 60 months", BARE, "Navy Federal")).toBe(false);
  });

  it("finds a down payment only with the words that make it cash down", () => {
    expect(statesDownPayment("I'm putting $3,000 down", 300_000)).toBe(true);
    expect(statesDownPayment("down payment of $3,000", 300_000)).toBe(true);
    expect(statesDownPayment("$3,000 cash down", 300_000)).toBe(true);
    expect(statesDownPayment("my repair budget is $3,000", 300_000)).toBe(false);
    expect(statesDownPayment("I have $3,000", 300_000)).toBe(false);
    expect(statesDownPayment("3,000 down", 300_000)).toBe(false);
  });

  it("lists what a text states, with each figure's span", () => {
    const { rates, terms, money } = mentionsIn(SAID);
    expect(rates.map((rate) => rate.thousandths)).toEqual([6490]);
    expect(terms.map((term) => term.months)).toEqual([60]);
    expect(money.map((item) => [item.cents, item.role])).toEqual([
      [2_850_000, "amount"],
      [55_750, "payment"],
    ]);
    expect(offerSpans(SAID)).toEqual([{ start: 0, end: SAID.length }]);
  });
});

describe("a lender's name", () => {
  it("is letters, spaces and & . ' - only, with no digit", () => {
    for (const name of [
      "Navy Federal",
      "Ally",
      "AT&T Credit",
      "St. Mary's Credit Union",
      "Cr\u00e9dit Agricole",
      "Chase-Bank",
    ]) {
      expect(isLenderName(name), name).toBe(true);
    }
    for (const name of [
      "",
      "   ",
      "Chase 720",
      "Chase 01/02/1990",
      "Chase 123-45-6789",
      "Chase, score 720",
      "Chase (income)",
      "Chase: $85,000",
      "1st Bank",
      "x".repeat(61),
      "Chase\u200b",
    ]) {
      expect(isLenderName(name), JSON.stringify(name)).toBe(false);
    }
  });
});
