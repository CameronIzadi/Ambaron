// Step 4: owner agent (docs/owner-agent.md, "Loan arithmetic"). The figures are read exactly as the
// owner wrote them and taken only when they stand in the owner's own words; the payment is the free
// check's formula, and a refinance is set beside the loan now.

import { describe, expect, it } from "vitest";
import { monthlyPaymentCents } from "../src/check/payment.js";
import {
  amountInWords,
  amountsIn,
  isTerm,
  loanFigures,
  monthsInWords,
  rateInWords,
  readAmount,
  readRate,
  refinanceFigures,
} from "../src/owner-agent/loan.js";
import { OWNER_AGENT_WORDS, percentWords } from "../src/owner-agent/wording.js";

describe("the loan arithmetic's figures", () => {
  it("reads amounts and rates exactly as written, and refuses anything else", () => {
    expect(amountsIn("I owe $18,500.50 and 2k more, 14000 total")).toEqual([
      1_850_050, 200_000, 1_400_000,
    ]);
    expect(readAmount("$18,500")).toBe(1_850_000);
    expect(readAmount("18.5k")).toBe(1_850_000);
    for (const bad of ["", "abc", "$0", "18,50", "1e5", "$10,000,000.01", "-500"]) {
      expect(readAmount(bad), bad).toBeUndefined();
    }
    expect(readRate("6.9")).toBe(690);
    expect(readRate("6.9%")).toBe(690);
    expect(readRate("6.125")).toBe(612.5);
    expect(readRate("100")).toBeUndefined();
    expect(readRate("six")).toBeUndefined();
    expect(percentWords(690)).toBe("6.9%");
    expect(percentWords(612.5)).toBe("6.125%");
  });

  it("takes a figure only when it stands in the owner's own words", () => {
    const words = ["refinance $14,000 at 9.5% with 3 years left, or 48 months at 6.4"];
    expect(amountInWords(words, 1_400_000)).toBe(true);
    expect(amountInWords(words, 1_500_000)).toBe(false);
    expect(rateInWords(words, 950)).toBe(true);
    expect(rateInWords(words, 640)).toBe(true);
    expect(rateInWords(words, 690)).toBe(false);
    expect(monthsInWords(words, 36)).toBe(true);
    expect(monthsInWords(words, 48)).toBe(true);
    expect(monthsInWords(words, 60)).toBe(false);
    // A rate is not read out of an amount.
    expect(rateInWords(["$14,000"], 1400)).toBe(false);
  });

  it("takes each figure only with its own unit: no ZIP as an amount, no term as a rate", () => {
    const words = ["I'm in 33130. I owe 18500 at 6% APR for 48 months, about 2.5 years left"];
    // A ZIP code is not an amount: after "in", after a state, or one the owner gave.
    expect(amountInWords(words, 3_313_000)).toBe(false);
    expect(amountInWords(["Miami, FL 33130"], 3_313_000)).toBe(false);
    expect(amountInWords(["33130"], 3_313_000, ["33130"])).toBe(false);
    expect(amountInWords(["33130"], 3_313_000)).toBe(true);
    expect(amountInWords(["$33,130"], 3_313_000, ["33130"])).toBe(true);
    expect(amountInWords(words, 1_850_000)).toBe(true);
    // A term or a rate is not an amount.
    expect(amountInWords(words, 4_800)).toBe(false);
    expect(amountInWords(words, 600)).toBe(false);
    // "48 months" is not 48% APR, and "6% APR" is not six months.
    expect(rateInWords(words, 4_800)).toBe(false);
    expect(rateInWords(words, 600)).toBe(true);
    expect(monthsInWords(words, 6)).toBe(false);
    expect(monthsInWords(words, 48)).toBe(true);
    expect(monthsInWords(words, 30)).toBe(true);
    // A bare number is no term, and a bare decimal no rate.
    expect(monthsInWords(["for 60"], 60)).toBe(false);
    expect(rateInWords(["about 6.9 or so"], 690)).toBe(false);
    expect(rateInWords(["the rate is 6.9"], 690)).toBe(true);
    expect(monthsInWords(["a 60-month loan"], 60)).toBe(true);
    expect(isTerm(0)).toBe(false);
    expect(isTerm(84)).toBe(true);
  });

  it("works the payment by the free check's formula and the totals from it", () => {
    const loan = loanFigures(1_850_000, 690, 60);
    expect(loan.paymentCents).toBe(monthlyPaymentCents(1_850_000, 690, 60));
    expect(loan.totalCents).toBe(loan.paymentCents * 60);
    expect(loan.interestCents).toBe(loan.totalCents - 1_850_000);
    expect(loanFigures(1_200_000, 0, 48).paymentCents).toBe(25_000);
  });

  it("sets a refinance beside the loan now, with the fees' payback and a longer term flagged", () => {
    const longer = refinanceFigures({
      balanceCents: 1_400_000,
      aprBp: 950,
      months: 36,
      newAprBp: 640,
      newMonths: 48,
      feesCents: 30_000,
    });
    expect(longer.monthlyChangeCents).toBeLessThan(0);
    expect(longer.longer).toBe(true);
    expect(longer.nextTotalCents).toBe(longer.next.totalCents + 30_000);
    expect(longer.breakEvenMonths).toBe(Math.ceil(30_000 / -longer.monthlyChangeCents));
    const higher = refinanceFigures({
      balanceCents: 1_400_000,
      aprBp: 500,
      months: 36,
      newAprBp: 700,
      newMonths: 36,
      feesCents: 10_000,
    });
    expect(higher.breakEvenMonths).toBe("never");
    // $12,000 at 0% with 12 months left, against 0% over 24 with $7,000 in fees: the $500 a
    // month less would take 14 months to make up the fees, after the current loan has ended.
    const paidOff = refinanceFigures({
      balanceCents: 1_200_000,
      aprBp: 0,
      months: 12,
      newAprBp: 0,
      newMonths: 24,
      feesCents: 700_000,
    });
    expect(paidOff.monthlyChangeCents).toBe(-50_000);
    expect(paidOff.breakEvenMonths).toBe("after_current_loan");
    expect(
      refinanceFigures({
        balanceCents: 1_200_000,
        aprBp: 0,
        months: 12,
        newAprBp: 0,
        newMonths: 24,
        feesCents: 600_000,
      }).breakEvenMonths,
    ).toBe(12);
    expect(
      refinanceFigures({
        balanceCents: 1_400_000,
        aprBp: 500,
        months: 36,
        newAprBp: 400,
        newMonths: 36,
        feesCents: 0,
      }).breakEvenMonths,
    ).toBeNull();
  });
});

describe("the loan arithmetic's words", () => {
  it("sets the loan now beside the refinance, with the fees only when there are some", () => {
    expect(
      OWNER_AGENT_WORDS.loanNow({ paymentCents: 43_859, months: 48, totalCents: 2_105_232 }),
    ).toBe("Your loan now: $438.59 a month for 48 more months, $21,052.32 total remaining.");
    const next = { aprBp: 590, months: 48, paymentCents: 42_191, totalCents: 2_025_168 };
    expect(OWNER_AGENT_WORDS.loanNew({ ...next, feesCents: 25_000 })).toBe(
      "Refinanced at 5.9% APR over 48 months: $421.91 a month, $20,251.68 total, including $250 in fees.",
    );
    expect(OWNER_AGENT_WORDS.loanNew({ ...next, feesCents: 0 })).toBe(
      "Refinanced at 5.9% APR over 48 months: $421.91 a month, $20,251.68 total.",
    );
  });

  it("says the change in lower case after That's, the same payment included", () => {
    expect(OWNER_AGENT_WORDS.loanChange(-9_500, 20_000)).toBe(
      "That's $95 less per month, and $200 more in total.",
    );
    expect(OWNER_AGENT_WORDS.loanChange(9_500, -20_000)).toBe(
      "That's $95 more per month, and $200 less in total.",
    );
    const same = OWNER_AGENT_WORDS.loanChange(0, 0);
    expect(same).toBe("That's the same monthly payment, and the same total.");
    expect(same).not.toMatch(/That's [A-Z]/);
  });
});
