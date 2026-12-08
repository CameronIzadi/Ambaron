// Step 4: owner agent. Loan and refinance arithmetic for a member (docs/owner-agent.md, "Loan
// arithmetic"), and the checks that each figure stands in the owner's own words.
//
// The figures are the ones Bankrate's and NerdWallet's refinance calculators ask for (the balance,
// the rate and the remaining term, then the new rate and term) and the results they show (the
// payment, the change a month, the total and the interest), read on 2026-12-08 (the research file
// of step 4, owner agent). The payment is the free check's exact actuarial arithmetic
// (monthlyPaymentCents in src/check/payment.ts, Regulation Z's formula); nothing here is a lender's
// figure, and no figure reaches the owner but through code's words (src/owner-agent/wording.ts).

import { monthlyPaymentCents, TERM_MAX_MONTHS } from "../check/payment.js";

/** The largest amount the arithmetic takes: $10,000,000, far past any car loan. */
export const LOAN_AMOUNT_MAX_CENTS = 1_000_000_000;
/** The highest rate it takes: 99.99% APR, which is past any lawful car loan's. */
export const LOAN_RATE_MAX_BP = 9_999;

/** Every money figure written in a text, as whole cents: "$18,500", "18500.00", "18.5k". */
export function amountsIn(text: string): number[] {
  const found: number[] = [];
  const pattern = /\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(\s?[kK]\b)?/g;
  for (const match of text.matchAll(pattern)) {
    const whole = (match[1] ?? "").replaceAll(",", "");
    const cents = (match[2] ?? "").padEnd(2, "0");
    let value = Number(whole) * 100 + Number(cents);
    if (match[3]) {
      value *= 1000;
    }
    if (Number.isSafeInteger(value)) {
      found.push(value);
    }
  }
  return found;
}

/** A money figure the model passed, as whole cents, or undefined when it is not one figure. */
export function readAmount(value: string): number | undefined {
  const text = value.trim();
  if (!/^\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?(\s?[kK])?$/.test(text)) {
    return undefined;
  }
  const [cents] = amountsIn(text);
  return cents !== undefined && cents > 0 && cents <= LOAN_AMOUNT_MAX_CENTS ? cents : undefined;
}

/**
 * One number as it stands in a message, with what is written beside it. Each figure checks the
 * words around it for its own unit, so that "33130" in a ZIP code is not taken for $33,130, "48" in
 * "48 months" for 48% APR, or "6" in "6% APR" for six months.
 */
interface Figure {
  digits: string;
  decimals: string;
  dollar: boolean;
  comma: boolean;
  k: boolean;
  before: string;
  after: string;
}

const FIGURE = /(?<![\d.,])(\$\s?)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(\s?[kK]\b)?/g;
/** A percent sign, "percent" or "APR" just after a number: it is a rate. */
const RATE_AFTER = /^\s*(?:%|per\s?cent\b|apr\b|a\.p\.r\.)/i;
/** "rate", "APR", "interest" or "at" just before a number: it may be a rate ("at 6.4"). */
const RATE_BEFORE = /\b(?:apr|rate|interest|at)\s*(?:of|is|was|:)?\s*$/i;
/** A month or year unit just after a number: it is a term. */
const TERM_AFTER = /^\s*-?\s*(months?|mos?|years?|yrs?)\b/i;
const MONEY_AFTER = /^\s*(?:dollars?|bucks)\b/i;
/** Words that put a ZIP code after them: "zip 33130", "in 33130", "near 33130". */
const ZIP_BEFORE = /\b(?:zip|zip\s?code|postal\s?code|near|in|around)\s*(?:is|:|#)?\s*$/i;
/** A state's two capitals before the number: "Miami, FL 33130". */
const STATE_BEFORE = /\b[A-Z]{2},?\s*$/;

function figuresIn(message: string): Figure[] {
  const found: Figure[] = [];
  for (const match of message.matchAll(FIGURE)) {
    const at = match.index ?? 0;
    const end = at + match[0].length;
    const digits = match[2] ?? "";
    found.push({
      digits: digits.replaceAll(",", ""),
      decimals: match[3] ?? "",
      dollar: match[1] !== undefined,
      comma: digits.includes(","),
      k: match[4] !== undefined,
      before: message.slice(Math.max(0, at - 24), at),
      after: message.slice(end, end + 16),
    });
  }
  return found;
}

/**
 * Whether a money figure stands in one of the owner's own messages as an amount: never a number
 * written as a rate or a term, and never a bare five digits that read as a ZIP code (one of the
 * owner's own, or one written after a state or a word such as "zip" or "in"). An amount with a
 * dollar sign, a comma, a "k" or "dollars" is always one.
 */
export function amountInWords(
  words: readonly string[],
  cents: number,
  zips: readonly string[] = [],
): boolean {
  return words.some((message) =>
    figuresIn(message).some((figure) => {
      if (RATE_AFTER.test(figure.after) || TERM_AFTER.test(figure.after)) {
        return false;
      }
      if (figure.decimals.length > 2) {
        return false;
      }
      let value = Number(figure.digits) * 100 + Number(figure.decimals.padEnd(2, "0"));
      if (figure.k) {
        value *= 1000;
      }
      if (value !== cents) {
        return false;
      }
      const marked = figure.dollar || figure.comma || figure.k || MONEY_AFTER.test(figure.after);
      if (!marked && figure.decimals === "" && /^\d{5}$/.test(figure.digits)) {
        return !(
          zips.includes(figure.digits) ||
          ZIP_BEFORE.test(figure.before) ||
          STATE_BEFORE.test(figure.before)
        );
      }
      return true;
    }),
  );
}

/**
 * A rate as basis points, exactly, from its decimal text ("6.9" or "6.9%" is 690): at most four
 * decimals of a percent, so the free check's arithmetic takes it as it is.
 */
export function readRate(value: string): number | undefined {
  const match = /^\s*(\d{1,2})(?:\.(\d{1,4}))?\s*%?\s*$/.exec(value);
  if (!match) {
    return undefined;
  }
  const frac = (match[2] ?? "").padEnd(4, "0");
  // Whole percent and the first two decimals are whole basis points; the rest is a fraction of one.
  const whole = Number(match[1]) * 100 + Number(frac.slice(0, 2));
  const rest = frac.slice(2).replace(/0+$/, "");
  const bp = rest === "" ? whole : Number(`${whole}.${rest}`);
  return bp <= LOAN_RATE_MAX_BP ? bp : undefined;
}

/**
 * Whether a rate stands in one of the owner's own messages as a rate: a number with a percent sign,
 * "percent" or "APR" after it, or "rate", "APR", "interest" or "at" before it, and never one
 * written as money or as a term.
 */
export function rateInWords(words: readonly string[], bp: number): boolean {
  return words.some((message) =>
    figuresIn(message).some((figure) => {
      if (figure.dollar || figure.comma || figure.k || figure.digits.length > 2) {
        return false;
      }
      if (TERM_AFTER.test(figure.after) || MONEY_AFTER.test(figure.after)) {
        return false;
      }
      const text = figure.decimals === "" ? figure.digits : `${figure.digits}.${figure.decimals}`;
      if (readRate(text) !== bp) {
        return false;
      }
      return RATE_AFTER.test(figure.after) || RATE_BEFORE.test(figure.before);
    }),
  );
}

/**
 * Whether a term in months stands in one of the owner's own messages with its unit: as that many
 * months ("60 months", "60-month", "60 mo"), or as whole or half years ("5 years", "2.5 yrs"). A
 * number with no unit is not a term.
 */
export function monthsInWords(words: readonly string[], months: number): boolean {
  return words.some((message) =>
    figuresIn(message).some((figure) => {
      if (figure.dollar || figure.comma || figure.k) {
        return false;
      }
      const unit = TERM_AFTER.exec(figure.after)?.[1]?.toLowerCase();
      if (!unit) {
        return false;
      }
      if (unit.startsWith("y")) {
        if (figure.decimals !== "" && figure.decimals !== "5") {
          return false;
        }
        return Number(`${figure.digits}.${figure.decimals || "0"}`) * 12 === months;
      }
      return figure.decimals === "" && Number(figure.digits) === months;
    }),
  );
}

/** Whether a term is one the arithmetic takes. */
export function isTerm(months: number): boolean {
  return Number.isSafeInteger(months) && months >= 1 && months <= TERM_MAX_MONTHS;
}

/** One loan's figures: the payment, the interest and everything paid, in whole cents. */
export interface LoanFigures {
  amountCents: number;
  aprBp: number;
  months: number;
  paymentCents: number;
  interestCents: number;
  totalCents: number;
}

/**
 * A loan's payment by the actuarial formula, and the total as that payment every month. A real
 * schedule's last payment is adjusted by a few cents, so the total and the interest are "about".
 */
export function loanFigures(amountCents: number, aprBp: number, months: number): LoanFigures {
  const paymentCents = monthlyPaymentCents(amountCents, aprBp, months);
  const totalCents = paymentCents * months;
  return {
    amountCents,
    aprBp,
    months,
    paymentCents,
    interestCents: Math.max(0, totalCents - amountCents),
    totalCents,
  };
}

/** The current loan beside a refinance of its balance, and what changes. */
export interface RefinanceFigures {
  now: LoanFigures;
  next: LoanFigures;
  feesCents: number;
  /** The new loan's total from here, its fees paid at the start included. */
  nextTotalCents: number;
  /** The new payment less the current one: below zero is a lower payment. */
  monthlyChangeCents: number;
  /** The new total from here less the current one: below zero costs less in all. */
  totalChangeCents: number;
  longer: boolean;
  /**
   * Months until the lower payment has paid back the fees: null with no fees; "never" when the
   * payment does not go down; "after_current_loan" when the current loan would be paid off first,
   * so the saving a month never reaches the fees.
   */
  breakEvenMonths: number | "never" | "after_current_loan" | null;
}

/**
 * A refinance of the balance left: the current loan run to its end from here beside a new loan of
 * the same balance at the new rate and term, with any fees paid at the start. CFPB's and
 * Bankrate's point, that a longer term can cost more in all, is the `longer` flag.
 */
export function refinanceFigures(input: {
  balanceCents: number;
  aprBp: number;
  months: number;
  newAprBp: number;
  newMonths: number;
  feesCents: number;
}): RefinanceFigures {
  const now = loanFigures(input.balanceCents, input.aprBp, input.months);
  const next = loanFigures(input.balanceCents, input.newAprBp, input.newMonths);
  const nextTotalCents = next.totalCents + input.feesCents;
  const monthlyChangeCents = next.paymentCents - now.paymentCents;
  const saving = -monthlyChangeCents;
  const breakEven = saving > 0 ? Math.ceil(input.feesCents / saving) : undefined;
  return {
    now,
    next,
    feesCents: input.feesCents,
    nextTotalCents,
    monthlyChangeCents,
    totalChangeCents: nextTotalCents - now.totalCents,
    longer: input.newMonths > input.months,
    breakEvenMonths:
      input.feesCents <= 0
        ? null
        : breakEven === undefined
          ? "never"
          : breakEven > input.months
            ? "after_current_loan"
            : breakEven,
  };
}
