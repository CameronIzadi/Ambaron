// An amount on a dealer's written quote, as the model copied it from the paper, read into cents
// by code (docs/dealers.md, "The written quote"). The model proposes the lines; code reads
// every figure, so no amount a quote is checked or stored with is the model's arithmetic. No
// floating point: the digits go straight to cents.
//
// Accepted, and nothing else: digits, with thousands commas only in their right places; an
// optional point and exactly two decimals; an optional dollar sign before the digits; and a
// negative written with a leading minus or in parentheses (not both). Spaces around the whole
// are trimmed, and none is allowed inside it.

import { QUOTE_CENTS_MAX } from "./quotes.js";

/** The longest text read as one amount: "-$1,000,000.00" is 14 characters. */
const AMOUNT_TEXT_MAX = 20;

// One or more digits with no commas, or one to three digits then groups of a comma and three.
const DIGITS = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/;

/**
 * The amount a quote's text says, in whole cents, or undefined when the text is not one amount
 * in an accepted form or is larger than QUOTE_CENTS_MAX either way. "1,299.00" is 129900,
 * "-500" and "($500.00)" are -50000, "$28,500" is 2850000.
 */
export function parseQuoteAmount(text: string): number | undefined {
  if (typeof text !== "string" || text.length > AMOUNT_TEXT_MAX) {
    return undefined;
  }
  let rest = text.trim();
  let negative = false;
  if (rest.startsWith("(") && rest.endsWith(")")) {
    negative = true;
    rest = rest.slice(1, -1);
  } else if (rest.startsWith("-")) {
    negative = true;
    rest = rest.slice(1);
  }
  if (rest.startsWith("$")) {
    rest = rest.slice(1);
  }
  const point = rest.indexOf(".");
  const whole = point < 0 ? rest : rest.slice(0, point);
  const fraction = point < 0 ? "00" : rest.slice(point + 1);
  if (!DIGITS.test(whole) || !/^\d{2}$/.test(fraction)) {
    return undefined;
  }
  const dollars = whole.replaceAll(",", "");
  // At most seven digits of dollars can be under the cap, so the sum below is exact.
  if (dollars.replace(/^0+(?=\d)/, "").length > 7) {
    return undefined;
  }
  const cents = Number(dollars) * 100 + Number(fraction);
  if (cents > QUOTE_CENTS_MAX) {
    return undefined;
  }
  // "-0" and "(0.00)" are zero, not a negative zero.
  return negative && cents !== 0 ? -cents : cents;
}
