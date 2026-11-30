// The arithmetic of the financing comparison (docs/pass.md, "The financing comparison"): what a
// loan costs a month and in interest, in integer cents, for an amount, a rate in thousandths of a
// percent and a term in months. Pure functions: nothing of a buyer, a row or the database.
//
// Everything is exact. The monthly rate is a ratio of integers (the rate in thousandths of a
// percent over 1,200,000), so the standard amortisation formula is worked in integer fractions
// with BigInt and rounded half up by integer division: there is no floating point in this file,
// and a payment that lies a hair below half a cent is never rounded up by a float that cannot hold
// it.
//
// The regular payment is the formula's, rounded to the nearest cent. The interest is the
// schedule's, as a lender keeps one: each month's interest is the balance times the monthly rate,
// rounded to the nearest cent, and the last payment is whatever clears the balance. So a rate of
// zero has no interest at all and its payments add up to the amount exactly, and no rounding of
// the payment is ever counted as interest. The total of payments is the amount plus that interest.
// A lender's own schedule can differ by a few cents.

import { RATE_MAX_THOUSANDTHS, TERM_MONTHS_MAX, TERM_MONTHS_MIN } from "./financing-terms.js";
import { QUOTE_CENTS_MAX } from "./quotes.js";

/** The rate's denominator: thousandths of a percent a year, to a fraction a month. */
const MONTHLY_DENOMINATOR = 1_200_000n;

/** What a loan costs, in cents. */
export interface LoanCost {
  /** The regular monthly payment: the formula's, to the nearest cent. */
  monthlyCents: number;
  /** The schedule's interest: never below zero, and zero at a rate of zero. */
  interestCents: number;
  /** The amount plus the interest. */
  totalCents: number;
  /** The last payment, which clears the balance: it may differ from the regular one by cents. */
  lastPaymentCents: number;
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

/** A non-negative fraction rounded to the nearest whole, half up, by integer division. */
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

function assertLoan(amountCents: number, aprThousandths: number, months: number): void {
  if (!isLoan(amountCents, aprThousandths, months)) {
    throw new RangeError("not a loan this comparison works out");
  }
}

/**
 * The regular monthly payment, in whole cents, by the standard amortisation formula. With the
 * monthly rate p/q, the payment A * r / (1 - (1 + r)^-n) is A * p * (q + p)^n over
 * q * ((q + p)^n - q^n), exactly; at a rate of zero it is the amount over the term. Rounded half up.
 */
export function monthlyPaymentCents(
  amountCents: number,
  aprThousandths: number,
  months: number,
): number {
  assertLoan(amountCents, aprThousandths, months);
  const amount = BigInt(amountCents);
  const n = BigInt(months);
  if (aprThousandths === 0) {
    return Number(roundHalfUp(amount, n));
  }
  const p = BigInt(aprThousandths);
  const q = MONTHLY_DENOMINATOR;
  const grown = (q + p) ** n;
  return Number(roundHalfUp(amount * p * grown, q * (grown - q ** n)));
}

/**
 * The regular payment, the schedule's interest, the total and the last payment, in cents. Each
 * month's interest is the balance times the monthly rate, to the nearest cent; the payment that
 * would clear the balance, or the last of the term, is the balance and that month's interest.
 */
export function loanCost(amountCents: number, aprThousandths: number, months: number): LoanCost {
  const regular = BigInt(monthlyPaymentCents(amountCents, aprThousandths, months));
  const p = BigInt(aprThousandths);
  let balance = BigInt(amountCents);
  let interest = 0n;
  let last = 0n;
  for (let month = 1; month <= months; month += 1) {
    const due = roundHalfUp(balance * p, MONTHLY_DENOMINATOR);
    interest += due;
    if (month === months || balance + due <= regular) {
      last = balance + due;
      break;
    }
    balance = balance + due - regular;
  }
  return {
    monthlyCents: Number(regular),
    interestCents: Number(interest),
    totalCents: amountCents + Number(interest),
    lastPaymentCents: Number(last),
  };
}

/** What code found when an offer states its own monthly payment. */
export type PaymentCheck = "matches_rate" | "payment_above_rate" | "payment_below_rate";

/**
 * The offer's stated payment against the regular payment its own stated amount, rate and term
 * give: within the tolerance either way it matches the rate; otherwise it is above or below it,
 * with the difference, stated less computed, in cents. Code says only the arithmetic: a payment
 * above the rate usually means something is added to the loan or the rate is not the one quoted,
 * and no text says which.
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
