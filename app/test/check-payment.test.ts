// The loan arithmetic of the free check (src/check/payment.ts): the actuarial payment, the rate a
// payment implies, and the tolerances of Regulation Z.

import { describe, expect, it } from "vitest";
import {
  comparePayment,
  financeChargeToleranceCents,
  impliedAprBp,
  monthlyPaymentCents,
  REG_Z_APR_TOLERANCE,
  REG_Z_FINANCE_CHARGE_TOLERANCE,
} from "../src/check/payment.js";

describe("monthlyPaymentCents", () => {
  it("gives the research's worked example: $30,000 at 6.9% for 60 months is $592.62", () => {
    expect(monthlyPaymentCents(3_000_000, 690, 60)).toBe(59_262);
  });

  it("gives the payments at 1/8 point either side of 6.9%", () => {
    expect(monthlyPaymentCents(3_000_000, 677.5, 60)).toBe(59_086);
    expect(monthlyPaymentCents(3_000_000, 702.5, 60)).toBe(59_439);
  });

  it("divides the amount by the term at 0%, rounding half up", () => {
    expect(monthlyPaymentCents(3_000_000, 0, 60)).toBe(50_000);
    expect(monthlyPaymentCents(1_000, 0, 3)).toBe(333);
    expect(monthlyPaymentCents(500, 0, 200)).toBe(3); // 2.5 rounds up
  });

  it("takes a rate with fractions of a basis point", () => {
    // $20,000 at 6.875% for 48 months: 47776.587... cents by exact fractions (Python), so $477.77.
    expect(monthlyPaymentCents(2_000_000, 687.5, 48)).toBe(47_777);
  });

  it("refuses terms the arithmetic does not take", () => {
    expect(() => monthlyPaymentCents(0, 690, 60)).toThrow(RangeError);
    expect(() => monthlyPaymentCents(100, 690, 0)).toThrow(RangeError);
    expect(() => monthlyPaymentCents(100, 690, 601)).toThrow(RangeError);
    expect(() => monthlyPaymentCents(100, -1, 60)).toThrow(RangeError);
    expect(() => monthlyPaymentCents(100, Number.NaN, 60)).toThrow(RangeError);
    expect(() => monthlyPaymentCents(100.5, 690, 60)).toThrow(RangeError);
  });

  it("stays exact for a long term and a large amount", () => {
    const payment = monthlyPaymentCents(100_000_000, 693.75, 600);
    expect(Number.isSafeInteger(payment)).toBe(true);
    expect(payment).toBeGreaterThan(100_000_000 * (693.75 / 120_000));
  });
});

describe("impliedAprBp", () => {
  it("finds 6.9% from the worked example's payment, within a thousandth of a point", () => {
    const implied = impliedAprBp(3_000_000, 59_262, 60);
    expect(implied).not.toBeNull();
    expect(Math.abs((implied as number) - 690)).toBeLessThan(0.5);
  });

  it("finds 0% from a payment of the amount over the term", () => {
    expect(impliedAprBp(3_000_000, 50_000, 60)).toBeLessThan(0.01);
  });

  it("is null for a payment no rate from 0 to 100% gives", () => {
    expect(impliedAprBp(3_000_000, 40_000, 60)).toBeNull();
    expect(impliedAprBp(3_000_000, 3_000_000, 60)).toBeNull();
    expect(impliedAprBp(3_000_000, 0, 60)).toBeNull();
  });
});

describe("comparePayment", () => {
  it("agrees with the payment the terms give", () => {
    const result = comparePayment(3_000_000, 690, 60, 59_262);
    expect(result).toMatchObject({ computedCents: 59_262, gapCents: 0, disagrees: false });
  });

  it("does not disagree over a gap the 1/8 point tolerance covers", () => {
    // $1.50 a month above: more than $1, but the implied rate is inside 1/8 point.
    expect(comparePayment(3_000_000, 690, 60, 59_412).disagrees).toBe(false);
  });

  it("disagrees over a gap past both the dollar and the 1/8 point", () => {
    const result = comparePayment(3_000_000, 690, 60, 61_000);
    expect(result.disagrees).toBe(true);
    expect(result.gapCents).toBe(1_738);
    expect(result.impliedAprBp).toBeGreaterThan(800);
  });

  it("does not disagree over cents on a small loan where the rate moves fast", () => {
    // $3,000 at 6.9% for 60 months is $59.26; 1/8 point is about 18 cents a month.
    expect(comparePayment(300_000, 690, 60, 5_990).disagrees).toBe(false);
  });
});

describe("the tolerances", () => {
  it("are Regulation Z's, each with its source", () => {
    expect(REG_Z_APR_TOLERANCE.value).toBe(12.5);
    expect(REG_Z_APR_TOLERANCE.source.citation).toContain("1026.22(a)(2)");
    expect(REG_Z_FINANCE_CHARGE_TOLERANCE.source.citation).toContain("1026.18(d)(2)");
    expect(financeChargeToleranceCents(100_000)).toBe(500);
    expect(financeChargeToleranceCents(100_001)).toBe(1_000);
  });
});
