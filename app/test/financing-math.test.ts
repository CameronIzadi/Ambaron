// The financing comparison's arithmetic (src/dealers/financing-math.ts) against figures worked
// out by hand. Each payment below was worked with the formula
//   payment = A * r / (1 - (1 + r)^-n),   r = APR / 12,
// in 60-digit decimal arithmetic outside this code, and rounded half up to the cent; the exact
// value is written beside it, so the rounding can be seen.

import { describe, expect, it } from "vitest";
import {
  checkStatedPayment,
  isLoan,
  loanCost,
  monthlyPaymentCents,
} from "../src/dealers/financing-math.js";

describe("the monthly payment, against hand-worked figures", () => {
  it.each([
    // $28,500 at 6.49% for 60 months: 557.5017... -> $557.50; 60 payments $33,450.00.
    [2_850_000, 6490, 60, 55_750, 3_345_000, 495_000],
    // $28,500 at 5.90% for 60 months: 549.6606... -> $549.66; $32,979.60; interest $4,479.60.
    [2_850_000, 5900, 60, 54_966, 3_297_960, 447_960],
    // A rate of zero: the amount over the term, $475.00, and no interest.
    [2_850_000, 0, 60, 47_500, 2_850_000, 0],
    // 96 months: $20,000 at 7.25%: 275.1692... -> $275.17; $26,416.32; interest $6,416.32.
    [2_000_000, 7250, 96, 27_517, 2_641_632, 641_632],
    // A small amount: $500 at 3.5% for 12 months: 42.4608... -> $42.46; interest $9.52.
    [50_000, 3500, 12, 4246, 50_952, 952],
    // $35,000 at 12.99% for 72 months: 702.4089... -> $702.41; interest $15,573.52.
    [3_500_000, 12_990, 72, 70_241, 5_057_352, 1_557_352],
    // A third decimal: $28,500 at 6.125% for 48 months: 670.9578... -> $670.96.
    [2_850_000, 6125, 48, 67_096, 3_220_608, 370_608],
    // The top rate: $10,000 at 29.999% for 36 months: 424.5102... -> $424.51.
    [1_000_000, 29_999, 36, 42_451, 1_528_236, 528_236],
    // $28,500 at 6.49% for 72 months: 478.9473... -> $478.95.
    [2_850_000, 6490, 72, 47_895, 3_448_440, 598_440],
  ])(
    "%i cents at %i thousandths of a percent for %i months",
    (amount, apr, months, monthly, total, interest) => {
      expect(loanCost(amount, apr, months)).toEqual({
        monthlyCents: monthly,
        totalCents: total,
        interestCents: interest,
      });
    },
  );

  it("never lets the payments fall short of the amount", () => {
    // $1.00 at 0.001% for 96 months: the formula gives 1.0417 cents, nearest is 1 cent, which
    // would pay back 96 cents. The least covering payment, 2 cents, is taken instead.
    expect(monthlyPaymentCents(100, 1, 96)).toBe(2);
    // $1.00 at zero for 96 months: 1.0417 cents rounded up.
    expect(monthlyPaymentCents(100, 0, 96)).toBe(2);
    // A zero rate that divides evenly is exact.
    expect(loanCost(1_200_000, 0, 48)).toEqual({
      monthlyCents: 25_000,
      totalCents: 1_200_000,
      interestCents: 0,
    });
  });

  it("pays back at least the amount for every loan, generated", () => {
    let state = 7;
    const next = (below: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * below);
    };
    for (let at = 0; at < 5000; at += 1) {
      const amount = 1 + next(at % 3 === 0 ? 10_000 : 100_000_000);
      const apr = at % 7 === 0 ? 0 : next(30_001);
      const months = 12 + next(85);
      const cost = loanCost(amount, apr, months);
      expect(cost.totalCents, `${amount} ${apr} ${months}`).toBeGreaterThanOrEqual(amount);
      expect(cost.interestCents).toBeGreaterThanOrEqual(0);
      expect(Number.isSafeInteger(cost.monthlyCents)).toBe(true);
      // A higher rate never costs less.
      if (apr < 30_000) {
        expect(loanCost(amount, apr + 1, months).totalCents).toBeGreaterThanOrEqual(
          cost.totalCents,
        );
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
