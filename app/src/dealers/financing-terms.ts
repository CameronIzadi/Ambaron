// A loan's rate and term as a buyer or a dealer wrote them, read by code (docs/pass.md, "The
// financing comparison"). The tools hand code the figures as text; code reads every one, so no
// rate, term or amount a comparison is worked out from is a model's arithmetic. And code looks for
// each figure in the stored words it was taken from, as whole tokens read by these same strict
// parsers (AGENTS.md, "Reading numbers out of text"): never an unanchored expression over the text.
//
// A rate is kept in thousandths of a percent, an integer: 6.49% is 6490 and 6.125% is 6125. The
// brief asked for basis points, but a basis point is a hundredth of a percent and cannot hold the
// third decimal a rate may be written with; thousandths hold every rate this reader accepts, with
// no floating point.

import { amountsIn } from "./quote-store.js";

/** The highest rate read, in thousandths of a percent: 30%. */
export const RATE_MAX_THOUSANDTHS = 30_000;
/** The shortest and the longest loan compared, in months. */
export const TERM_MONTHS_MIN = 12;
export const TERM_MONTHS_MAX = 96;

/** The longest text read as one rate: "29.999%" is 7 characters. */
const RATE_TEXT_MAX = 12;
// A whole part of one or two digits with no leading zero but "0" itself, then an optional point
// with one to three decimals, then an optional percent sign. Nothing else: no sign, no space
// inside, no comma, no exponent, no digit of another script.
const RATE = /^(0|[1-9][0-9]?)(?:\.([0-9]{1,3}))?%?$/;

/**
 * A rate as written, in thousandths of a percent, or undefined when the text is not one rate in
 * the accepted form or is above RATE_MAX_THOUSANDTHS. "6.49%" and "6.49" are 6490, "0%" is 0,
 * "6.125" is 6125. Spaces around the whole are trimmed.
 */
export function parseRate(text: string): number | undefined {
  if (typeof text !== "string" || text.length > RATE_TEXT_MAX) {
    return undefined;
  }
  const match = RATE.exec(text.trim());
  if (!match) {
    return undefined;
  }
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(3, "0"));
  const thousandths = whole * 1000 + fraction;
  return thousandths > RATE_MAX_THOUSANDTHS ? undefined : thousandths;
}

/** A count of one to three digits with no leading zero. */
const COUNT = /^[1-9][0-9]{0,2}$/;

/** A whole count as written, such as a term's "60" or "5", or undefined when it is not one. */
export function parseCount(text: string): number | undefined {
  if (typeof text !== "string" || text.length > 8) {
    return undefined;
  }
  const trimmed = text.trim();
  return COUNT.test(trimmed) ? Number(trimmed) : undefined;
}

/** How the buyer or the dealer counted the term: the tool is told which, never the word. */
export type TermUnit = "months" | "years";

/**
 * A term in months from its count and its unit, or undefined when it is not a whole number of
 * months from TERM_MONTHS_MIN to TERM_MONTHS_MAX.
 */
export function termMonths(count: number, unit: TermUnit): number | undefined {
  if (!Number.isSafeInteger(count) || count < 1) {
    return undefined;
  }
  const months = unit === "years" ? count * 12 : count;
  return months >= TERM_MONTHS_MIN && months <= TERM_MONTHS_MAX ? months : undefined;
}

/**
 * The tokens of a text a rate or a count is looked for in: split at spaces and at the marks that
 * stand between words and figures ("60-month", "6.49%,", "(5 years)", "@6.49%"), with a sentence's
 * closing marks taken off the end of each. Nothing inside a token is guessed at.
 */
export function tokensOf(text: string): string[] {
  return text
    .split(/[\s,;:()[\]{}@/"'*_=+<>|\\~-]+/)
    .map((token) => token.replace(/[.!?]+$/, ""))
    .filter((token) => token.length > 0);
}

/** Every rate written in a text, each a whole token read by parseRate. */
export function ratesIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const token of tokensOf(text)) {
    const rate = parseRate(token);
    if (rate !== undefined) {
      found.add(rate);
    }
  }
  return found;
}

/** Every whole count written in a text, each a whole token read by parseCount. */
export function countsIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const token of tokensOf(text)) {
    const count = parseCount(token);
    if (count !== undefined) {
      found.add(count);
    }
  }
  return found;
}

/** The figures of one offer as code read them from the tool's text. */
export interface OfferFigures {
  aprThousandths: number;
  /** The term's count as written, before its unit: 60, or 5 for five years. */
  termCount: number;
  amountCents: number | null;
  monthlyCents: number | null;
}

/**
 * Whether every figure of an offer is written in a text, each as a whole token read by the same
 * strict parser that read it from the tool: the rate, the term's count as written, and the amount
 * and the monthly payment where the offer gives them.
 */
export function figuresIn(text: string, figures: OfferFigures): boolean {
  const amounts = amountsIn(text);
  return (
    ratesIn(text).has(figures.aprThousandths) &&
    countsIn(text).has(figures.termCount) &&
    (figures.amountCents === null || amounts.has(figures.amountCents)) &&
    (figures.monthlyCents === null || amounts.has(figures.monthlyCents))
  );
}
