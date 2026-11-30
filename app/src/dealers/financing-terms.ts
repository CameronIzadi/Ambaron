// A loan offer as a buyer or a dealer wrote it, read by code (docs/pass.md, "The financing
// comparison"). The tools hand code the figures as text; code reads every one with the strict
// readers here, so no rate, term or amount a comparison is worked out from is a model's
// arithmetic. Then code finds the offer in the stored words it was taken from: one offer, stated
// in one bounded span of one message (AGENTS.md, "Reading numbers out of text": candidates are
// whole runs of digits, read by the same strict readers, with the words beside them).
//
// What counts as stated, and nothing looser:
// - A rate is a number with its marker beside it: a percent sign (with or without one space),
//   "percent", or "APR" after it, or "APR" or "rate" before it. A bare number is never a rate.
// - A term is a whole count with its unit beside it: months, month, mos, mo; years, year, yrs, yr
//   (twelve months to the year); "72-month" and "60mo" among them. A bare number is never a term.
// - Money is a number with a dollar sign before it or "dollars" after it. An amount financed and a
//   monthly payment are told apart by the words beside them ("a month", "/mo", "monthly",
//   "payment" against "on", "for", "loan", "financing", "borrow"); a down payment by "down". Money
//   whose words say none of these, or more than one, is unclear, and an optional figure the tool
//   was given is never matched to it.
// - Signs and separators are kept: a run of digits glued to a letter, a sign or another figure is
//   no candidate ("-6.49%", "x60 months"), and a run is read whole ("6,49" is not 6, "6,490" is
//   not 6, "5.%" is not 5).
// - Each marked rate opens one offer. A message with two rates is cut into two spans at the last
//   break between them (a line, a semicolon, the end of a sentence, a comma, "and", "or", "also"),
//   and one with two rates and no break between them gives no span at all.
//
// A rate is kept in thousandths of a percent, an integer: 6.49% is 6490 and 6.125% is 6125. A
// basis point is a hundredth of a percent and cannot hold the third decimal a rate may be written
// with; thousandths hold every rate this reader accepts, with no floating point.

import { payeeKey } from "../agent/policy.js";
import { parseQuoteAmount } from "./quote-amount.js";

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

/** The longest lender's name kept. */
export const LENDER_MAX = 60;
// Letters (of any script, with their marks), spaces, and & . ' - only: no digit at all, so a
// score, a date, an income or an identity number cannot ride in on a lender's name.
const LENDER = /^\p{L}[\p{L}\p{M} &.'\u2019-]*$/u;

/** Whether a lender's name, trimmed, is one this comparison keeps. */
export function isLenderName(name: string): boolean {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed.length > 0 && trimmed.length <= LENDER_MAX && LENDER.test(trimmed);
}

/** What one run of digits in a text stands for, by the words beside it. */
type MoneyRole = "amount" | "payment" | "down" | "unclear";
interface Mention {
  start: number;
  end: number;
}
interface RateMention extends Mention {
  thousandths: number;
}
interface TermMention extends Mention {
  months: number;
}
interface MoneyMention extends Mention {
  cents: number;
  role: MoneyRole;
}

// A run of digits with its points and commas, read whole.
const RUN = /[0-9][0-9.,]*/g;
// What may not stand right before a candidate: a letter, a digit, a sign or a separator glued on.
const GLUED_BEFORE = /[\p{L}\p{N}_.,+\-\u2212]/u;

const RATE_AFTER = /^(?: ?%|\s*percent\b|\s*%?\s*apr\b)/i;
const RATE_BEFORE = /\b(?:apr|rate)\s*(?:of|is|at|:|=)?\s*$/i;
const TERM_AFTER = /^\s?-?\s?(months?|mos?|years?|yrs?|yr)(?![\p{L}\p{N}])/iu;
const DOLLARS_AFTER = /^\s*dollars\b/i;

const PAYMENT_AFTER =
  /^\s*(?:(?:a|per|each|every)\s+(?:month|mo)\b|\/\s*mo(?:nth)?\b|mo\b|monthly\b)/i;
const PAYMENT_BEFORE =
  /(?<!\bdown\s{1,3})\b(?:payments?|monthly)\s*(?:of|is|would be|will be|at|:|=)?\s*(?:about|around|roughly)?\s*$/i;
const DOWN_AFTER = /^\s*(?:down\b|cash\s+down\b)/i;
const DOWN_BEFORE =
  /\b(?:down(?:\s+payment)?|put(?:ting)?\s+down|cash\s+down)\s*(?:of|is|:|=)?\s*$/i;
const AMOUNT_AFTER = /^\s*(?:loan|financed|borrowed)\b/i;
const AMOUNT_BEFORE =
  /\b(?:on|for|borrow(?:ing|ed)?|financ(?:e|ed|ing)|loan(?:\s+amount)?(?:\s+of)?)\s*(?:a|an|the|about|around)?\s*$/i;

/** How far before or after a figure its words are read. */
const BESIDE = 40;

function roleOf(text: string, from: number, to: number): MoneyRole {
  const before = text.slice(Math.max(0, from - BESIDE), from);
  const after = text.slice(to, to + BESIDE);
  const roles = new Set<MoneyRole>();
  if (PAYMENT_AFTER.test(after) || PAYMENT_BEFORE.test(before)) {
    roles.add("payment");
  }
  if (DOWN_AFTER.test(after) || DOWN_BEFORE.test(before)) {
    roles.add("down");
  }
  if (AMOUNT_AFTER.test(after) || AMOUNT_BEFORE.test(before)) {
    roles.add("amount");
  }
  const [only] = roles;
  return roles.size === 1 && only ? only : "unclear";
}

/** Every rate, term and money figure a text states, each with the words that make it one. */
export function mentionsIn(text: string): {
  rates: RateMention[];
  terms: TermMention[];
  money: MoneyMention[];
} {
  const rates: RateMention[] = [];
  const terms: TermMention[] = [];
  const money: MoneyMention[] = [];
  for (const match of text.matchAll(RUN)) {
    const start = match.index;
    const whole = match[0];
    const before = text[start - 1] ?? "";
    // One point or comma at the end of a run, with a space or the end of the text after it, is the
    // sentence's and not the figure's ("on $28,500, $557.50 a month."). Any other is the figure's,
    // so "5.%" and "6,49%" are read whole and refused.
    const closing = /[.,]$/.test(whole) && /^(?:\s|$)/.test(text.slice(start + whole.length));
    const raw = closing ? whole.slice(0, -1) : whole;
    let end = start + raw.length;
    // Money: a dollar sign right before (with at most one space), not itself after a sign.
    const dollarAt =
      before === "$" ? start - 1 : before === " " && text[start - 2] === "$" ? start - 2 : -1;
    if (dollarAt >= 0 || DOLLARS_AFTER.test(text.slice(end))) {
      const glued = dollarAt >= 0 ? (text[dollarAt - 1] ?? "") : before;
      if (!GLUED_BEFORE.test(glued) && !/[\u2212(]/.test(glued)) {
        const cents = parseQuoteAmount(raw);
        if (cents !== undefined && cents > 0) {
          const at = dollarAt >= 0 ? dollarAt : start;
          money.push({ start: at, end, cents, role: roleOf(text, at, end) });
        }
      }
      continue;
    }
    if (GLUED_BEFORE.test(before)) {
      continue;
    }
    const after = text.slice(end);
    const rate = parseRate(raw);
    if (rate !== undefined && !raw.endsWith("%")) {
      const marker = RATE_AFTER.exec(after);
      if (marker || RATE_BEFORE.test(text.slice(Math.max(0, start - 20), start))) {
        rates.push({ start, end: end + (marker?.[0].length ?? 0), thousandths: rate });
        continue;
      }
    }
    const count = parseCount(raw);
    const unit = TERM_AFTER.exec(after);
    if (count !== undefined && unit) {
      const years = /^y/i.test(unit[1] ?? "");
      end += unit[0].length;
      terms.push({ start, end, months: years ? count * 12 : count });
    }
  }
  return { rates, terms, money };
}

// Where one offer ends and the next begins: a line, a semicolon, a sentence's end, a comma, or a
// joining word.
const BREAK = /\n|;|[.!?](?=\s)|,\s|\b(?:and|or|also|plus|vs\.?|versus)\b/gi;

/** The spans of a text, one for each marked rate: empty when two rates have no break between them. */
export function offerSpans(text: string): { start: number; end: number }[] {
  const { rates } = mentionsIn(text);
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  for (let at = 0; at < rates.length; at += 1) {
    const rate = rates[at];
    const next = rates[at + 1];
    if (!rate) {
      break;
    }
    if (!next) {
      spans.push({ start, end: text.length });
      break;
    }
    const between = text.slice(rate.end, next.start);
    let cut = -1;
    for (const found of between.matchAll(BREAK)) {
      cut = found.index;
    }
    if (cut < 0) {
      return [];
    }
    spans.push({ start, end: rate.end + cut });
    start = rate.end + cut;
  }
  return spans;
}

/** The figures of one offer as code read them from the tool's text, and its lender's name. */
export interface OfferFigures {
  aprThousandths: number;
  /** The term in months, from the count the tool was given and the unit it was told. */
  months: number;
  amountCents: number | null;
  monthlyCents: number | null;
}

/**
 * Whether a text states this offer: one span holding the rate, holding a term of these months
 * and of no other length, the amount as an amount and the payment as a payment where the offer
 * gives them, and, for a buyer's offer, the lender's name as whole words, compared without case.
 */
export function statesOffer(text: string, offer: OfferFigures, lender: string | null): boolean {
  const { rates, terms, money } = mentionsIn(text);
  const inside = (span: { start: number; end: number }) => (mention: Mention) =>
    mention.start >= span.start && mention.end <= span.end;
  const wantedLender = lender === null ? null : payeeKey(lender);
  if (wantedLender === "") {
    return false;
  }
  return offerSpans(text).some((span) => {
    const within = inside(span);
    const rate = rates.find(within);
    if (rate?.thousandths !== offer.aprThousandths) {
      return false;
    }
    const lengths = new Set(terms.filter(within).map((term) => term.months));
    if (lengths.size !== 1 || !lengths.has(offer.months)) {
      return false;
    }
    const spanMoney = money.filter(within);
    const has = (cents: number | null, role: MoneyRole) =>
      cents === null || spanMoney.some((item) => item.cents === cents && item.role === role);
    if (!has(offer.amountCents, "amount") || !has(offer.monthlyCents, "payment")) {
      return false;
    }
    return (
      wantedLender === null ||
      ` ${payeeKey(text.slice(span.start, span.end))} `.includes(` ${wantedLender} `)
    );
  });
}

/** Whether a text states this amount as cash down: with "down" beside it. */
export function statesDownPayment(text: string, cents: number): boolean {
  return mentionsIn(text).money.some((item) => item.cents === cents && item.role === "down");
}
