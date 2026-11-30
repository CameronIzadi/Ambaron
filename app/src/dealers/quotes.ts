// A dealer's written quote as typed data, and the check code makes of it. The Buying Pass reads
// what a dealer wrote into this shape, stores it, and decides from the stored quote alone
// whether the buyer is shown it as a real written out-the-door quote. So whether a quote is
// itemised, and whether its lines add up to the total the dealer stated, is worked out here by
// code and never taken from a model's word. Nothing counts quotes to decide a refund: the pass
// has no refund guarantee (Cameron, 2026-11-29, which replaced a guarantee of two itemised
// written quotes decided earlier that day).
//
// No table and no tool: the pass's session stores quotes and builds what reads them.

import { cleanLabel } from "../core/clean.js";

export type QuoteLineKind =
  | "price"
  | "dealer_fee"
  | "add_on"
  | "tax"
  | "state_fee"
  | "discount"
  | "trade_in"
  | "other";

export interface QuoteLine {
  kind: QuoteLineKind;
  /** The dealer's own words for the line, cleaned and capped (quoteLabel). */
  label: string;
  /** In cents. Negative for a discount or a trade-in, and only for those or "other". */
  cents: number;
}

/** Where a quote was read from: the words of one inbound email, or one of its attachments. */
export type QuoteSource =
  | { kind: "email_text"; emailRef: string }
  | { kind: "attachment"; emailRef: string; attachmentRef: string };

export interface WrittenQuote {
  lines: readonly QuoteLine[];
  /** The total the dealer stated, in cents. Null when the dealer stated none. */
  statedTotalCents: number | null;
  source: QuoteSource;
}

/** What can be wrong with a quote. Fixed codes, for fixed wording. */
export type QuoteProblem =
  /** No line at all, or more than a real quote has. */
  | "no_lines"
  | "too_many_lines"
  /** An amount that is not a whole number of cents, or is larger than any car's. */
  | "amount_not_real"
  /** A price, a fee, an add-on or a tax below zero, or a discount or trade-in above it. */
  | "wrong_sign"
  /** A line's label is not what quoteLabel gives back for it: it was stored uncleaned. */
  | "label_not_clean"
  /** Not one price line. */
  | "no_price"
  | "two_prices"
  /** No line of tax and no fee, so nothing says what is paid on top of the price. */
  | "no_tax_or_fee"
  /** The dealer stated no total. */
  | "no_total"
  /** The total stated is zero or less. */
  | "total_not_real"
  /** The lines do not add up to the total stated. */
  | "lines_do_not_sum";

export interface QuoteCheck {
  /**
   * Itemised: real lines (none of the problems in UNREAL below), one price
   * line, at least one tax or fee line, and a stated total above zero. What the buyer is shown
   * as a written quote. A quote can be itemised and still not add up: that is a problem of its
   * own, raised with the dealer.
   */
  itemised: boolean;
  /** True only when the lines are real, the total is real, and the lines add up to it exactly. */
  sums: boolean;
  /** The stated total less the sum of the lines, in cents, when both are real; else null. */
  differenceCents: number | null;
  /** Everything found, in the order of the union above. Empty when nothing is wrong. */
  problems: readonly QuoteProblem[];
}

/**
 * How far the lines may be from the stated total: not at all. Every amount is a whole number
 * of cents, so adding them rounds nothing. Any rounding (of a tax, say) is the dealer's, done
 * before the line was written, and a written total that is a cent off its own written lines is
 * a paper that disagrees with itself: worth asking the dealer about, and never something code
 * should settle in the dealer's favour or the buyer's.
 */
export const SUM_TOLERANCE_CENTS = 0;

/** The most lines a quote is read with. A real out-the-door quote has a dozen or two. */
export const QUOTE_LINES_MAX = 60;
/** The longest label kept for a line, in characters. */
export const QUOTE_LABEL_MAX = 80;
/** The largest amount of one line or a total: $1,000,000, more than any car a buyer here asks for. */
export const QUOTE_CENTS_MAX = 100_000_000;

/** A dealer's label for a line, made safe to store, show the buyer and give the model. */
export function quoteLabel(value: unknown): string {
  return cleanLabel(value, QUOTE_LABEL_MAX);
}

const NEGATIVE_ALLOWED: ReadonlySet<QuoteLineKind> = new Set(["discount", "trade_in", "other"]);
const POSITIVE_ALLOWED: ReadonlySet<QuoteLineKind> = new Set([
  "price",
  "dealer_fee",
  "add_on",
  "tax",
  "state_fee",
  "other",
]);
const ORDER: readonly QuoteProblem[] = [
  "no_lines",
  "too_many_lines",
  "amount_not_real",
  "wrong_sign",
  "label_not_clean",
  "no_price",
  "two_prices",
  "no_tax_or_fee",
  "no_total",
  "total_not_real",
  "lines_do_not_sum",
];

/** The problems that make a quote's lines not real, so that it is neither itemised nor summed. */
const UNREAL: readonly QuoteProblem[] = [
  "too_many_lines",
  "amount_not_real",
  "wrong_sign",
  "label_not_clean",
];

const realCents = (cents: number) =>
  Number.isSafeInteger(cents) && Math.abs(cents) <= QUOTE_CENTS_MAX;

/** Checks one quote. Pure: it reads only the quote. */
export function checkQuote(quote: WrittenQuote): QuoteCheck {
  const found = new Set<QuoteProblem>();
  const { lines } = quote;
  if (lines.length === 0) {
    found.add("no_lines");
  }
  if (lines.length > QUOTE_LINES_MAX) {
    found.add("too_many_lines");
  }
  for (const line of lines) {
    if (!realCents(line.cents)) {
      found.add("amount_not_real");
    } else if (
      (line.cents < 0 && !NEGATIVE_ALLOWED.has(line.kind)) ||
      (line.cents > 0 && !POSITIVE_ALLOWED.has(line.kind))
    ) {
      found.add("wrong_sign");
    }
    // A label reaches the buyer and the model as written, so a raw one (a direction override,
    // a NUL, a link) must have gone through quoteLabel before it was stored.
    if (typeof line.label !== "string" || line.label !== quoteLabel(line.label)) {
      found.add("label_not_clean");
    }
  }
  const prices = lines.filter((line) => line.kind === "price").length;
  if (prices === 0) {
    found.add("no_price");
  } else if (prices > 1) {
    found.add("two_prices");
  }
  const taxOrFee = lines.some(
    (line) => line.kind === "tax" || line.kind === "dealer_fee" || line.kind === "state_fee",
  );
  if (!taxOrFee) {
    found.add("no_tax_or_fee");
  }
  const total = quote.statedTotalCents;
  if (total === null) {
    found.add("no_total");
  } else if (!realCents(total)) {
    found.add("amount_not_real");
  } else if (total <= 0) {
    found.add("total_not_real");
  }

  // Lines that are not real (too many to be a quote, an amount no quote has, a sign that reads a
  // discount as a charge) are neither itemised nor added up: a sum of them would agree with the
  // total only by accident, and the buyer must never be shown one as a real quote.
  const linesReal = !UNREAL.some((problem) => found.has(problem));
  const totalReal = total !== null && realCents(total) && total > 0;
  const differenceCents =
    linesReal && totalReal && lines.length > 0
      ? total - lines.reduce((sum, line) => sum + line.cents, 0)
      : null;
  if (differenceCents !== null && Math.abs(differenceCents) > SUM_TOLERANCE_CENTS) {
    found.add("lines_do_not_sum");
  }
  const problems = ORDER.filter((problem) => found.has(problem));
  return {
    itemised: linesReal && totalReal && prices === 1 && taxOrFee,
    sums: differenceCents !== null && !found.has("lines_do_not_sum"),
    differenceCents,
    problems,
  };
}
