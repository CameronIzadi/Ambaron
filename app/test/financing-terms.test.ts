// The strict readers of a loan's rate and term (src/dealers/financing-terms.ts), on generated
// inputs: every accepted form read to the right number with no floating point, a long list of
// refused ones, and figures looked for in stored words as whole tokens only.

import { describe, expect, it } from "vitest";
import {
  countsIn,
  figuresIn,
  parseCount,
  parseRate,
  RATE_MAX_THOUSANDTHS,
  ratesIn,
  termMonths,
  tokensOf,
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

describe("looking for figures in stored words", () => {
  const SAID =
    "Navy Federal pre-approved me at 6.49% APR for a 60-month loan on $28,500, about $557.50/mo.";

  it("splits words and figures at the marks between them", () => {
    expect(tokensOf("a 60-month loan (5 years), @6.49%; done.")).toEqual([
      "a",
      "60",
      "month",
      "loan",
      "5",
      "years",
      "6.49%",
      "done",
    ]);
  });

  it("finds a rate and a count only as a whole token", () => {
    expect(ratesIn(SAID)).toContain(6490);
    expect(countsIn(SAID)).toContain(60);
    // Inside a longer token, nothing is found: no unanchored expression over the text.
    expect(ratesIn("ref 16.49x and 6.49APR")).toEqual(new Set());
    expect(countsIn("account 600123 or 60mo")).toEqual(new Set([]));
    expect(countsIn("call 555 0160")).toEqual(new Set([555]));
  });

  it("holds an offer to its words: every figure given must be there", () => {
    const figures = {
      aprThousandths: 6490,
      termCount: 60,
      amountCents: 2_850_000,
      monthlyCents: 55_750,
    };
    expect(figuresIn(SAID, figures)).toBe(true);
    expect(figuresIn(SAID, { ...figures, amountCents: null, monthlyCents: null })).toBe(true);
    expect(figuresIn(SAID, { ...figures, aprThousandths: 5900 })).toBe(false);
    expect(figuresIn(SAID, { ...figures, termCount: 72 })).toBe(false);
    expect(figuresIn(SAID, { ...figures, amountCents: 2_550_000 })).toBe(false);
    expect(figuresIn(SAID, { ...figures, monthlyCents: 55_756 })).toBe(false);
    expect(figuresIn("I want a loan for my car", figures)).toBe(false);
  });

  it("finds a term said in years by its count as written", () => {
    expect(
      figuresIn("5.9% over 5 years", {
        aprThousandths: 5900,
        termCount: 5,
        amountCents: null,
        monthlyCents: null,
      }),
    ).toBe(true);
  });
});
