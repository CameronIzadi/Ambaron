// The example the check's form shows before anything is chosen (docs/check.md, "The pages"): a
// made-up dealer quote whose total is $500 more than its lines, checked by code's own checks, so
// that the marked line and the card beside the form are what the result page draws for such a
// quote, never words typed for the picture. It names no state, so no state's rule is applied, and
// no business. The form's footer says its quotes are examples.

import { codeExaminer } from "./examine.js";
import type { CheckResult } from "./store.js";
import type { CarQuoteReading, MoneyField, NumberField, RateField, TextField } from "./types.js";

const none: MoneyField = {
  state: "not_on_document",
  printed: null,
  amountCents: null,
  label: null,
  page: null,
};
const noText: TextField = { state: "not_on_document", value: null, page: null };
const noNumber: NumberField = { state: "not_on_document", printed: null, milli: null, page: null };
const noRate: RateField = {
  state: "not_on_document",
  printed: null,
  basisPoints: null,
  page: null,
};
const money = (cents: number, printed: string, label: string): MoneyField => ({
  state: "read",
  printed,
  amountCents: cents,
  label,
  page: 1,
});

/** Selling price $28,500, doc fee $899, paint protection $495: $29,894, printed as $30,394. */
export const EXAMPLE_QUOTE: CarQuoteReading = {
  documentType: "dealer_quote",
  pagesReceived: 1,
  legibility: "clear",
  wholeDocument: true,
  textAddressedToReader: false,
  dealer: { name: noText, city: noText, state: noText },
  vehicle: {
    year: noText,
    make: noText,
    model: noText,
    trim: noText,
    condition: "new",
    vin: noText,
    odometer: noNumber,
  },
  price: [{ ...money(2_850_000, "$28,500.00", "Selling price"), category: "selling_price" }],
  fees: [{ ...money(89_900, "$899.00", "Doc fee"), category: "doc_fee" }],
  addOns: [{ ...money(49_500, "$495.00", "Paint protection"), category: "paint_protection" }],
  tradeIn: { allowance: none, payoff: none, net: none },
  government: [],
  subtotal: none,
  total: money(3_039_400, "$30,394.00", "Total"),
  balanceDue: none,
  finance: {
    downPayment: none,
    amountFinanced: none,
    apr: noRate,
    termMonths: noNumber,
    monthlyPayment: none,
    financeCharge: none,
    totalOfPayments: none,
  },
};

/** The example, checked by code as a visitor's quote is, at the given moment. */
export function exampleResult(asOf: Date): CheckResult {
  const { reading, findings } = codeExaminer.carQuote(EXAMPLE_QUOTE, { asOf });
  return {
    kind: "car_quote",
    documentType: reading.documentType,
    reading,
    findings,
    checkedAt: asOf.toISOString(),
  };
}
