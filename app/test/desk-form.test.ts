// The Desk page's form as plain values (src/dealers/desk-form.ts): what a dealership typed is read
// into a quote by the quote's own strict parser, every refusal names its field in fixed words, a
// credit is typed positive and stored negative, and code's setting-out of the lines prints every
// amount so the quote's store finds it in the row's own words. Every value is invented.

import { describe, expect, it } from "vitest";
import {
  DESK_LABEL_MAX,
  deskDollars,
  deskFieldNames,
  deskLines,
  deskSumCents,
  deskText,
  readDeskForm,
} from "../src/dealers/desk-form.js";
import { DESK_ERRORS } from "../src/dealers/desk-wording.js";
import { amountsIn } from "../src/dealers/quote-store.js";
import { checkQuote } from "../src/dealers/quotes.js";

const VIN = "1HGCV1F30PA000123";

const FILLED: Record<string, string> = {
  price: "$28,500.00",
  fee_label_1: "Doc fee",
  fee_amount_1: "999",
  addon_label_1: "Protection package",
  addon_amount_1: "495.00",
  credit_label_1: "Loyalty rebate",
  credit_amount_1: "500",
  tax: "1,770",
  gov_fees: "425.10",
  total: "31,689.10",
  vin: VIN.toLowerCase(),
  stock: "H1234",
};

describe("reading the Desk form", () => {
  it("reads a filled form into a quote in whole cents", () => {
    const answer = readDeskForm(FILLED, VIN);
    expect(answer.ok).toBe(true);
    if (!answer.ok) {
      return;
    }
    expect(answer.quote).toEqual({
      priceCents: 2_850_000,
      fees: [{ label: "Doc fee", cents: 99_900 }],
      addOns: [{ label: "Protection package", cents: 49_500 }],
      credits: [{ label: "Loyalty rebate", cents: 50_000 }],
      taxCents: 177_000,
      governmentFeesCents: 42_510,
      totalCents: 3_168_910,
      vin: VIN,
      stockNumber: "H1234",
    });
    expect(deskSumCents(answer.quote)).toBe(answer.quote.totalCents);
  });

  it("names each missing required field, in the page's order", () => {
    const answer = readDeskForm({}, VIN);
    expect(answer.ok).toBe(false);
    expect(answer.ok ? [] : answer.errors).toEqual([
      { field: "price", message: DESK_ERRORS.priceMissing },
      { field: "tax", message: DESK_ERRORS.taxMissing },
      { field: "gov_fees", message: DESK_ERRORS.govFeesMissing },
      { field: "total", message: DESK_ERRORS.totalMissing },
      { field: "vin", message: DESK_ERRORS.vinMissing },
    ]);
    // Every field is written back, empty, for the page.
    expect(Object.keys(answer.typed)).toEqual(deskFieldNames());
  });

  it("refuses a minus sign, a malformed amount and a zero row", () => {
    const answer = readDeskForm(
      {
        ...FILLED,
        price: "-28500",
        tax: "1.7.70",
        fee_amount_1: "0",
        credit_amount_1: "(500)",
        total: "9".repeat(30),
      },
      VIN,
    );
    expect(answer.ok ? [] : answer.errors).toEqual([
      { field: "price", message: DESK_ERRORS.amountNegative },
      { field: "fee_amount_1", message: DESK_ERRORS.amountZero },
      { field: "credit_amount_1", message: DESK_ERRORS.amountNegative },
      { field: "tax", message: DESK_ERRORS.amountForm },
      { field: "total", message: DESK_ERRORS.amountForm },
    ]);
  });

  it("takes 0 for the tax and the government fees", () => {
    const answer = readDeskForm({ ...FILLED, tax: "0", gov_fees: "0.00", total: "29,294" }, VIN);
    expect(answer.ok && [answer.quote.taxCents, answer.quote.governmentFeesCents]).toEqual([0, 0]);
  });

  it("refuses a row with a label and no amount, or an amount and no label, and skips an empty one", () => {
    const answer = readDeskForm(
      {
        ...FILLED,
        fee_label_2: "Dealer prep",
        addon_amount_2: "100",
        credit_label_3: "   ",
        credit_amount_3: "",
      },
      VIN,
    );
    expect(answer.ok ? [] : answer.errors).toEqual([
      { field: "fee_amount_2", message: DESK_ERRORS.rowAmountMissing.fee },
      { field: "addon_label_2", message: DESK_ERRORS.labelMissing.addon },
    ]);
  });

  it("refuses an overlong label and keeps a long one's words cleaned", () => {
    const answer = readDeskForm({ ...FILLED, fee_label_1: "x".repeat(DESK_LABEL_MAX + 1) }, VIN);
    expect(answer.ok ? [] : answer.errors).toEqual([
      { field: "fee_label_1", message: DESK_ERRORS.labelLong },
    ]);
    const link = readDeskForm({ ...FILLED, fee_label_1: "Doc fee https://evil.example/x" }, VIN);
    expect(link.ok && link.quote.fees[0]?.label).toBe("Doc fee");
  });

  it("refuses a VIN that is not the car's and a stock number that is not one", () => {
    const answer = readDeskForm({ ...FILLED, vin: "2HGCV1F30PA000999", stock: "H 12/34" }, VIN);
    expect(answer.ok ? [] : answer.errors).toEqual([
      { field: "vin", message: DESK_ERRORS.vinOther },
      { field: "stock", message: DESK_ERRORS.stockForm },
    ]);
    const noStock = readDeskForm({ ...FILLED, stock: "" }, VIN);
    expect(noStock.ok && noStock.quote.stockNumber).toBeNull();
  });

  it("reads only strings, whatever else a body holds", () => {
    const answer = readDeskForm({ ...FILLED, price: ["1", "2"] as unknown as string }, VIN);
    expect(answer.ok ? [] : answer.errors).toEqual([
      { field: "price", message: DESK_ERRORS.priceMissing },
    ]);
  });
});

describe("the Desk row's words", () => {
  const read = readDeskForm(FILLED, VIN);
  if (!read.ok) {
    throw new Error("the example form does not read");
  }
  const quote = read.quote;

  it("sets out every typed line, credits below zero, and the VIN and stock number", () => {
    expect(deskText(quote)).toBe(
      [
        "Out-the-door quote submitted through Ambaron's quote form (VIN 1HGCV1F30PA000123, stock H1234):",
        "Vehicle price: $28,500.00",
        "Dealer fee, Doc fee: $999.00",
        "Add-on, Protection package: $495.00",
        "Discount or rebate, Loyalty rebate: -$500.00",
        "Sales tax: $1,770.00",
        "Government and registration fees: $425.10",
        "Total out-the-door price: $31,689.10",
      ].join("\n"),
    );
  });

  it("prints every amount where the quote's store finds it", () => {
    const found = amountsIn(deskText(quote));
    for (const line of deskLines(quote)) {
      expect(found.has(line.cents)).toBe(true);
    }
    expect(found.has(quote.totalCents)).toBe(true);
  });

  it("gives lines the written quote's check passes", () => {
    const check = checkQuote({
      lines: deskLines(quote),
      statedTotalCents: quote.totalCents,
      source: { kind: "email_text", emailRef: "x" },
    });
    expect(check).toMatchObject({ itemised: true, sums: true, problems: [] });
  });

  it("writes dollars as the strict parser reads them", () => {
    expect([deskDollars(0), deskDollars(5), deskDollars(-123_456_78), deskDollars(100)]).toEqual([
      "$0.00",
      "$0.05",
      "-$123,456.78",
      "$1.00",
    ]);
  });
});
