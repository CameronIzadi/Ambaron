// The financing comparison's arithmetic (src/dealers/financing-math.ts), held two ways that do not
// call it. The table's figures were worked outside this code with Python's exact fractions: the
// regular payment is the amortisation formula rounded half up to the cent, and the interest is the
// schedule's, each month's interest on the balance rounded half up and the last payment whatever
// clears the balance. And a second working in this file, by another form of the formula (the
// amount over the sum of each month's discount) and a schedule written apart, is compared with the
// code on generated loans.

import { describe, expect, it } from "vitest";
import {
  checkStatedPayment,
  isLoan,
  loanCost,
  monthlyPaymentCents,
} from "../src/dealers/financing-math.js";

const Q = 1_200_000n;
const halfUp = (num: bigint, den: bigint) => (2n * num + den) / (2n * den);

/**
 * The regular payment by another form: the exact payment X makes the amount equal the payments
 * discounted, A = X * sum over k of (1 + r)^-k, so X = A * (q + p)^n over the sum of
 * q^k * (q + p)^(n - k), for k from 1 to n.
 */
function paymentBySum(amount: number, apr: number, months: number): bigint {
  const a = BigInt(amount);
  const p = BigInt(apr);
  const n = BigInt(months);
  if (p === 0n) {
    return halfUp(a, n);
  }
  let sum = 0n;
  for (let k = 1n; k <= n; k += 1n) {
    sum += Q ** k * (Q + p) ** (n - k);
  }
  return halfUp(a * (Q + p) ** n, sum);
}

/** The schedule, written apart from the code's. */
function interestBySchedule(amount: number, apr: number, months: number, payment: bigint) {
  let balance = BigInt(amount);
  let interest = 0n;
  for (let month = 1; month <= months; month += 1) {
    const due = halfUp(balance * BigInt(apr), Q);
    interest += due;
    const owed = balance + due;
    if (month === months || owed <= payment) {
      return { interest: Number(interest), last: Number(owed) };
    }
    balance = owed - payment;
  }
  throw new Error("unreachable");
}

describe("what a loan costs, against figures worked outside the code", () => {
  it.each([
    // amount, rate (thousandths of a percent), months, monthly, interest, last payment
    // $28,500 at 6.49% for 60 months: $557.50 a month, $4,950.12 of interest, the last $557.62.
    [2_850_000, 6490, 60, 55_750, 495_012, 55_762],
    [2_850_000, 5900, 60, 54_966, 447_972, 54_978],
    // A rate of zero: no interest, and the payments add up to the amount exactly.
    [2_850_000, 0, 60, 47_500, 0, 47_500],
    [2_850_001, 0, 60, 47_500, 0, 47_501],
    // 96 months, and the highest rate.
    [2_850_000, 6490, 96, 38_137, 811_116, 38_101],
    [2_850_000, 30_000, 60, 92_207, 2_682_444, 92_231],
    // One cent: a payment of nothing and one last cent, with no interest.
    [1, 6490, 60, 0, 0, 1],
    // The largest amount at the highest rate for the longest term.
    [100_000_000, 30_000, 96, 2_757_662, 164_735_442, 2_757_552],
    // Half-cent edges a float gets wrong: $10,000.21 at 0.001% for 60, $77,999.87 at 0.001% for 13.
    [1_000_021, 1, 60, 16_667, 25, 16_693],
    [7_799_987, 1, 13, 600_002, 47, 600_010],
    [2_000_000, 7250, 96, 27_517, 641_616, 27_501],
    [50_000, 3500, 12, 4246, 954, 4248],
    [3_500_000, 12_990, 72, 70_241, 1_557_338, 70_227],
    [2_850_000, 6125, 48, 67_096, 370_597, 67_085],
    [1_000_000, 29_999, 36, 42_451, 528_234, 42_449],
  ])("%i cents at %i for %i months", (amount, apr, months, monthly, interest, last) => {
    expect(loanCost(amount, apr, months)).toEqual({
      monthlyCents: monthly,
      interestCents: interest,
      totalCents: amount + interest,
      lastPaymentCents: last,
    });
  });

  it("agrees with a second working on generated loans, and interest is never below zero", () => {
    let state = 11;
    const next = (below: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * below);
    };
    for (let at = 0; at < 400; at += 1) {
      const amount = 1 + next(at % 3 === 0 ? 10_000 : 100_000_000);
      const apr = at % 7 === 0 ? 0 : next(30_001);
      const months = 12 + next(85);
      const payment = paymentBySum(amount, apr, months);
      const cost = loanCost(amount, apr, months);
      const label = `${amount} ${apr} ${months}`;
      expect(BigInt(cost.monthlyCents), label).toBe(payment);
      const schedule = interestBySchedule(amount, apr, months, payment);
      expect(cost.interestCents, label).toBe(schedule.interest);
      expect(cost.lastPaymentCents, label).toBe(schedule.last);
      expect(cost.interestCents, label).toBeGreaterThanOrEqual(0);
      expect(cost.totalCents, label).toBe(amount + cost.interestCents);
      if (apr === 0) {
        expect(cost.interestCents, label).toBe(0);
      }
    }
  });

  it("refuses figures that are no loan here", () => {
    expect(isLoan(2_850_000, 6490, 60)).toBe(true);
    for (const [amount, apr, months] of [
      [0, 6490, 60],
      [-1, 6490, 60],
      [100_000_001, 6490, 60],
      [2_850_000.5, 6490, 60],
      [2_850_000, -1, 60],
      [2_850_000, 30_001, 60],
      [2_850_000, 6490.5, 60],
      [2_850_000, 6490, 11],
      [2_850_000, 6490, 97],
      [2_850_000, 6490, Number.NaN],
    ]) {
      expect(isLoan(amount as number, apr as number, months as number)).toBe(false);
      expect(() => monthlyPaymentCents(amount as number, apr as number, months as number)).toThrow(
        RangeError,
      );
    }
  });
});

describe("an offer's own stated payment", () => {
  const offer = { amountCents: 2_850_000, aprThousandths: 6490, months: 60, toleranceCents: 200 };

  it("matches the rate within the tolerance either way", () => {
    for (const stated of [55_750, 55_950, 55_550]) {
      expect(checkStatedPayment({ ...offer, statedMonthlyCents: stated })).toEqual({
        check: "matches_rate",
        differenceCents: stated - 55_750,
      });
    }
  });

  it("is above or below the rate past the tolerance, with the difference", () => {
    expect(checkStatedPayment({ ...offer, statedMonthlyCents: 58_870 })).toEqual({
      check: "payment_above_rate",
      differenceCents: 3120,
    });
    expect(checkStatedPayment({ ...offer, statedMonthlyCents: 55_549 })).toEqual({
      check: "payment_below_rate",
      differenceCents: -201,
    });
    expect(checkStatedPayment({ ...offer, toleranceCents: 0, statedMonthlyCents: 55_751 })).toEqual(
      { check: "payment_above_rate", differenceCents: 1 },
    );
  });
});
