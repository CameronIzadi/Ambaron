// The arithmetic of the financing comparison (docs/pass.md, "The financing comparison"): what a
// loan costs a month and over its term, in integer cents, for an amount, a rate in thousandths of
// a percent and a term in months. Pure functions: nothing of a buyer, a row or the database.
//
// The standard amortisation formula needs a power of a number that is not whole, so floating
// point cannot be kept out of it. It is used there alone: the payment is worked out in floating
// point and rounded to the nearest cent once, at the end, and from then on everything is integer
// cents. The total of payments is the payment times the term, and the interest is that less the
// amount. One more rule keeps the payments from falling short of the amount: the payment is never
// less than the amount divided by the term, rounded up to the cent. It decides only a rate of
// zero, whose payment is that quotient, and a loan so small and so cheap that rounding to the
// nearest cent would leave the payments short of the amount. A lender's own schedule can differ
// by a few cents, usually in the last payment, which this layout does not model.

import { RATE_MAX_THOUSANDTHS, TERM_MONTHS_MAX, TERM_MONTHS_MIN } from "./financing-terms.js";
import { QUOTE_CENTS_MAX } from "./quotes.js";

/** What a loan costs, in cents. */
export interface LoanCost {
  monthlyCents: number;
  /** The payment times the term. */
  totalCents: number;
  /** The total less the amount: never below zero. */
  interestCents: number;
}

/** Whether these are figures a loan here may have; the store and the tools hold them to these. */
export function isLoan(amountCents: number, aprThousandths: number, months: number): boolean {
  return (
    Number.isSafeInteger(amountCents) &&
    amountCents > 0 &&
    amountCents <= QUOTE_CENTS_MAX &&
    Number.isSafeInteger(aprThousandths) &&
    aprThousandths >= 0 &&
    aprThousandths <= RATE_MAX_THOUSANDTHS &&
    Number.isSafeInteger(months) &&
    months >= TERM_MONTHS_MIN &&
    months <= TERM_MONTHS_MAX
  );
}

/**
 * The monthly payment, in whole cents, by the standard amortisation formula: the amount times
 * the monthly rate, over one less the monthly rate's growth factor to the minus the term.
 * Rounded to the nearest cent, half up, and never less than the amount over the term rounded up.
 */
export function monthlyPaymentCents(
  amountCents: number,
  aprThousandths: number,
  months: number,
): number {
  if (!isLoan(amountCents, aprThousandths, months)) {
    throw new RangeError("not a loan this comparison works out");
  }
  // The amount over the term, rounded up, in integers: the least payment that covers the amount.
  const leastCovering = Math.floor((amountCents + months - 1) / months);
  if (aprThousandths === 0) {
    return leastCovering;
  }
  // Thousandths of a percent a year to a fraction a month: 6490 is 6.49% a year, 0.0649 / 12.
  const monthlyRate = aprThousandths / 100_000 / 12;
  // 1 - (1 + r)^-n, worked through log1p and expm1 so a small rate keeps its precision.
  const shrink = -Math.expm1(-months * Math.log1p(monthlyRate));
  const exact = (amountCents * monthlyRate) / shrink;
  return Math.max(Math.round(exact), leastCovering);
}

/** The monthly payment, the total of payments and the interest, in cents. */
export function loanCost(amountCents: number, aprThousandths: number, months: number): LoanCost {
  const monthlyCents = monthlyPaymentCents(amountCents, aprThousandths, months);
  const totalCents = monthlyCents * months;
  return { monthlyCents, totalCents, interestCents: totalCents - amountCents };
}

/** What code found when an offer states its own monthly payment. */
export type PaymentCheck = "matches_rate" | "payment_above_rate" | "payment_below_rate";

/**
 * The offer's stated payment against the payment its own stated amount, rate and term give:
 * within the tolerance either way it matches the rate; otherwise it is above or below it, with
 * the difference, stated less computed, in cents. Code says only the arithmetic: a payment above
 * the rate usually means something is added to the loan or the rate is not the one quoted, and
 * no text says which.
 */
export function checkStatedPayment(input: {
  amountCents: number;
  aprThousandths: number;
  months: number;
  statedMonthlyCents: number;
  toleranceCents: number;
}): { check: PaymentCheck; differenceCents: number } {
  const computed = monthlyPaymentCents(input.amountCents, input.aprThousandths, input.months);
  const differenceCents = input.statedMonthlyCents - computed;
  const check: PaymentCheck =
    Math.abs(differenceCents) <= input.toleranceCents
      ? "matches_rate"
      : differenceCents > 0
        ? "payment_above_rate"
        : "payment_below_rate";
  return { check, differenceCents };
}
