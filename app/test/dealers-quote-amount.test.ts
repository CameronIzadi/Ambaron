// How code reads an amount the model copied from a dealer's written quote
// (src/dealers/quote-amount.ts): every accepted form, on generated amounts, and a long list of
// texts that are refused.

import { describe, expect, it } from "vitest";
import { parseQuoteAmount } from "../src/dealers/quote-amount.js";
import { QUOTE_CENTS_MAX } from "../src/dealers/quotes.js";

/** A small seeded generator, so a failure names an amount that can be run again. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Whole dollars with thousands commas, written by hand rather than by toLocaleString. */
function withCommas(dollars: number): string {
  const digits = String(dollars);
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.join(",");
}

/** Every way an amount of whole cents may be written, with the cents it must read as. */
function writings(cents: number): [string, number][] {
  const dollars = Math.floor(cents / 100);
  const fraction = String(cents % 100).padStart(2, "0");
  const plain = String(dollars);
  const commas = withCommas(dollars);
  const forms: [string, number][] = [];
  for (const number of new Set([plain, commas])) {
    for (const sign of ["", "$"]) {
      const exact = `${sign}${number}.${fraction}`;
      forms.push([exact, cents], [`-${exact}`, -cents], [`(${exact})`, -cents]);
      forms.push([`  ${exact} `, cents]);
      if (fraction === "00") {
        const bare = `${sign}${number}`;
        forms.push([bare, cents], [`-${bare}`, -cents], [`(${bare})`, -cents]);
      }
    }
  }
  return forms;
}

describe("an amount on a quote, read by code", () => {
  it("reads every accepted form of generated amounts straight to cents", () => {
    const next = generator(20261129);
    const amounts = [0, 1, 99, 100, 999, 1_000, 100_000, 129_900, 2_850_000, QUOTE_CENTS_MAX];
    for (let index = 0; index < 400; index += 1) {
      const size = 10 ** Math.floor(next() * 9);
      amounts.push(Math.min(QUOTE_CENTS_MAX, Math.floor(next() * size)));
      // Whole dollars, which may be written with no decimals.
      amounts.push(Math.min(QUOTE_CENTS_MAX, Math.floor(next() * size) * 100));
    }
    for (const cents of amounts) {
      for (const [text, expected] of writings(cents)) {
        expect(parseQuoteAmount(text), text).toBe(expected === 0 ? 0 : expected);
      }
    }
  });

  it("reads the examples the contract gives", () => {
    expect(parseQuoteAmount("1,299.00")).toBe(129_900);
    expect(parseQuoteAmount("-500")).toBe(-50_000);
    expect(parseQuoteAmount("($500.00)")).toBe(-50_000);
    expect(parseQuoteAmount("$28,500")).toBe(2_850_000);
    expect(parseQuoteAmount("0.07")).toBe(7);
    expect(parseQuoteAmount("-0")).toBe(0);
    expect(Object.is(parseQuoteAmount("(0.00)"), -0)).toBe(false);
  });

  it("refuses anything else, whole", () => {
    for (const text of [
      "",
      " ",
      "abc",
      "1,29",
      "12,34,567",
      "1,2345",
      ",123",
      "123,",
      "1,,000",
      "1.2",
      "1.234",
      "1.",
      ".50",
      "1.2.3",
      "1 299",
      "$ 500",
      "500$",
      "$$500",
      "$-500",
      "-(500)",
      "(-500)",
      "--500",
      "+500",
      "(500",
      "500)",
      "()",
      "-",
      "$",
      "1e3",
      "0x1F",
      "Infinity",
      "NaN",
      "\u2212500",
      "\uFF15\uFF10\uFF10",
      "\u0665\u0660\u0660",
      "500 USD",
      "USD 500",
      "\u20AC500",
      "1.299,00",
      "10,000,000.01",
      "1000000.01",
      "100000000",
      "99999999999999999999",
      "500\u0000",
      "5\u200B00",
      "1,299.00.",
      "about 500",
      "1/2",
    ]) {
      expect(parseQuoteAmount(text), JSON.stringify(text)).toBeUndefined();
    }
    expect(parseQuoteAmount(undefined as unknown as string)).toBeUndefined();
    expect(parseQuoteAmount(500 as unknown as string)).toBeUndefined();
  });

  it("holds the cap either way", () => {
    expect(parseQuoteAmount("1,000,000.00")).toBe(QUOTE_CENTS_MAX);
    expect(parseQuoteAmount("-1,000,000.00")).toBe(-QUOTE_CENTS_MAX);
    expect(parseQuoteAmount("1,000,000.01")).toBeUndefined();
    expect(parseQuoteAmount("(1,000,000.01)")).toBeUndefined();
    expect(parseQuoteAmount("0001000000.00")).toBe(QUOTE_CENTS_MAX);
  });
});
