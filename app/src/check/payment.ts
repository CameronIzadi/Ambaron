// The arithmetic of a car loan's disclosed terms, for checking that a quote's payment, rate, term
// and amount financed agree (docs/check.md). The method is Regulation Z's actuarial method
// (12 CFR 1026, Appendix J) for the plain case: equal monthly payments, the first a full month
// after the loan starts. With amount financed A, a monthly rate r of APR / 12 and n payments, the
// payment is P = A r / (1 - (1 + r)^-n); at an APR of 0 it is A / n.
//
// A first payment more or less than a month away moves the exact figures by a little, which is
// why the regulation allows a tolerance: an APR is accurate within 1/8 of a percentage point
// (12 CFR 1026.22(a)(2)) and a finance charge within $10 when more than $1,000 is financed, $5
// otherwise (12 CFR 1026.18(d)(2)). Read on consumerfinance.gov on 2026-12-06 (research:
// output/research/check-quote-and-repair-rules.md, section 2).
//
// The payment is worked out exactly, in whole numbers (BigInt), and rounded to the cent half up,
// so that no binary fraction decides a cent.

import type { FigureSource } from "../estimate/types.js";

export const REG_Z_APR_TOLERANCE: { value: number; source: FigureSource } = {
  value: 12.5,
  source: {
    citation:
      "12 CFR 1026.22(a)(2), consumerfinance.gov: an APR in a regular transaction is accurate when it is within 1/8 of 1 percentage point of the APR worked out by Appendix J's actuarial method",
    readOn: "2026-12-06",
  },
};

export const REG_Z_FINANCE_CHARGE_TOLERANCE: {
  value: { smallCents: number; largeCents: number; smallUpToCents: number };
  source: FigureSource;
} = {
  value: { smallCents: 500, largeCents: 1_000, smallUpToCents: 100_000 },
  source: {
    citation:
      "12 CFR 1026.18(d)(2), consumerfinance.gov: a finance charge is treated as accurate within $5 when the amount financed is $1,000 or less, and within $10 above $1,000",
    readOn: "2026-12-06",
  },
};

/**
 * A gap in the monthly payment above this, in cents, is more than rounding and odd days explain
 * (the research's suggestion, not a rule): $1.
 */
export const PAYMENT_GAP_CENTS = 100;

/** The longest term the arithmetic takes, in months: fifty years. */
export const TERM_MAX_MONTHS = 600;

/** A rate in basis points as an exact fraction of whole numbers. Refuses what is not a decimal. */
function rateFraction(aprBp: number): { num: bigint; den: bigint } {
  if (!Number.isFinite(aprBp) || aprBp < 0) {
    throw new RangeError("an APR must be a rate of zero or more");
  }
  const text = String(aprBp);
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  if (match === null) {
    throw new RangeError("an APR must be written in at most six decimals of a basis point");
  }
  const fraction = match[2] ?? "";
  return {
    num: BigInt(`${match[1]}${fraction}`),
    den: 10n ** BigInt(fraction.length),
  };
}

function checkTerms(amountCents: number, termMonths: number): void {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new RangeError("an amount financed must be whole cents above zero");
  }
  if (!Number.isSafeInteger(termMonths) || termMonths < 1 || termMonths > TERM_MAX_MONTHS) {
    throw new RangeError("a term must be a whole number of months from 1 to 600");
  }
}

/** A fraction of whole numbers, rounded to the nearest whole, half up. Both are positive. */
const roundHalfUp = (num: bigint, den: bigint): bigint => (2n * num + den) / (2n * den);

/**
 * The monthly payment in whole cents for an amount financed in cents, an APR in basis points and
 * a term in months, by the actuarial formula, rounded to the cent half up. Throws RangeError for
 * terms the arithmetic does not take.
 */
export function monthlyPaymentCents(
  amountCents: number,
  aprBp: number,
  termMonths: number,
): number {
  checkTerms(amountCents, termMonths);
  const { num, den } = rateFraction(aprBp);
  const a = BigInt(amountCents);
  const n = BigInt(termMonths);
  if (num === 0n) {
    return Number(roundHalfUp(a, n));
  }
  // r = num / (den * 120000): a basis point is 1/10000 and the year has twelve months.
  const d = den * 120_000n;
  const grown = (d + num) ** n;
  const base = d ** n;
  // P = A * (num / d) * grown / (grown - base)
  return Number(roundHalfUp(a * num * grown, d * (grown - base)));
}

/** The payment as a plain number, for the search below, where a cent's exactness is not needed. */
function paymentApprox(amountCents: number, aprBp: number, termMonths: number): number {
  if (aprBp === 0) {
    return amountCents / termMonths;
  }
  const r = aprBp / 120_000;
  return (amountCents * r) / (1 - (1 + r) ** -termMonths);
}

/**
 * The APR, in basis points to a thousandth, at which a loan of this amount and term has this
 * monthly payment, found by halving the interval from 0 to 100%. Null when no rate in that
 * interval gives it: a payment below the amount divided by the term, or one so large that it
 * needs a rate above 100%.
 */
export function impliedAprBp(
  amountCents: number,
  paymentCents: number,
  termMonths: number,
): number | null {
  checkTerms(amountCents, termMonths);
  if (!Number.isSafeInteger(paymentCents) || paymentCents <= 0) {
    return null;
  }
  let low = 0;
  let high = 10_000;
  if (paymentCents < paymentApprox(amountCents, low, termMonths) - 0.5) {
    return null;
  }
  if (paymentCents > paymentApprox(amountCents, high, termMonths) + 0.5) {
    return null;
  }
  for (let step = 0; step < 60; step += 1) {
    const middle = (low + high) / 2;
    if (paymentApprox(amountCents, middle, termMonths) < paymentCents) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return Math.round(((low + high) / 2) * 1000) / 1000;
}

/** What a comparison of a quote's terms found. */
export interface PaymentComparison {
  computedCents: number;
  gapCents: number;
  /** Null when no rate from 0 to 100% gives the printed payment. */
  impliedAprBp: number | null;
  /**
   * True when the payment is more than PAYMENT_GAP_CENTS from the computed one and the rate the
   * printed payment implies is more than 1/8 point from the printed APR: both, so that a gap a
   * disclosure within the regulation's tolerance can carry is never called a disagreement.
   */
  disagrees: boolean;
}

/** Compares a printed payment with the one the printed terms give. */
export function comparePayment(
  amountCents: number,
  aprBp: number,
  termMonths: number,
  printedPaymentCents: number,
): PaymentComparison {
  const computedCents = monthlyPaymentCents(amountCents, aprBp, termMonths);
  const gapCents = printedPaymentCents - computedCents;
  const implied = impliedAprBp(amountCents, printedPaymentCents, termMonths);
  const aprOff = implied === null || Math.abs(implied - aprBp) > REG_Z_APR_TOLERANCE.value;
  return {
    computedCents,
    gapCents,
    impliedAprBp: implied,
    disagrees: Math.abs(gapCents) > PAYMENT_GAP_CENTS && aprOff,
  };
}

/** The finance charge's tolerance for an amount financed, in cents. */
export function financeChargeToleranceCents(amountFinancedCents: number): number {
  const { smallCents, largeCents, smallUpToCents } = REG_Z_FINANCE_CHARGE_TOLERANCE.value;
  return amountFinancedCents <= smallUpToCents ? smallCents : largeCents;
}
