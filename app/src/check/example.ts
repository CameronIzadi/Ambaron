// The check's examples (docs/check.md, "The examples"): a made-up dealer quote whose total is $500
// more than its lines, which the form also shows before anything is chosen, and a made-up repair
// estimate whose one labour line charges a quarter hour more than its own hours and rate. Each is
// checked by code's own checks on every request, so the marks and cards an example page and the
// form draw are what the result page draws for such a document, never words typed for the
// picture. Neither names a state, so no state's rule is applied, nor a business, a person or a
// car. Nothing of them is stored or counted. The pages that show them say they are examples.

import { codeExaminer } from "./examine.js";
import type { CheckResult } from "./store.js";
import type {
  CarQuoteReading,
  MoneyField,
  NumberField,
  RateField,
  RepairReading,
  TextField,
} from "./types.js";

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

const text = (value: string): TextField => ({ state: "read", value, page: 1 });
const count = (milli: number, printed: string): NumberField => ({
  state: "read",
  printed,
  milli,
  page: 1,
});

/** "$1,234.50", as a shop prints it. */
function printedDollars(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const partLine = (name: string, milli: number, quantity: string, unit: number, line: number) => ({
  description: text(name),
  quantity: count(milli, quantity),
  unitPrice: money(unit, printedDollars(unit), "Price"),
  lineTotal: money(line, printedDollars(line), "Amount"),
});
const labourLine = (name: string, milli: number, hours: string, rate: number, line: number) => ({
  description: text(name),
  hours: count(milli, hours),
  rate: money(rate, printedDollars(rate), "Rate"),
  lineTotal: money(line, printedDollars(line), "Amount"),
});

/**
 * A front brake job. The pads-and-rotors labour line says 1.5 hours at $145.00 and charges $253.75,
 * which is 1.75 hours: $36.25 more than its own hours and rate. Every other figure follows from the
 * lines as printed, so the subtotals and the total agree with them, as they do on a real estimate
 * where one line was typed wrong. The tax is 7% of the parts alone.
 */
export const EXAMPLE_REPAIR: RepairReading = {
  documentType: "repair_estimate",
  pagesReceived: 1,
  legibility: "clear",
  wholeDocument: true,
  textAddressedToReader: false,
  shop: { name: noText, city: noText, state: noText },
  vehicle: {
    year: noText,
    make: noText,
    model: noText,
    trim: noText,
    condition: "not_stated",
    vin: noText,
    odometer: noNumber,
  },
  parts: [
    partLine("Front brake pads", 1000, "1", 8_999, 8_999),
    partLine("Front brake rotor", 2000, "2", 7_450, 14_900),
    partLine("Brake fluid", 1000, "1", 1_895, 1_895),
  ],
  labour: [
    labourLine("Replace front pads and rotors", 1500, "1.5", 14_500, 25_375),
    labourLine("Brake fluid flush", 800, "0.8", 14_500, 11_600),
  ],
  fees: [{ ...money(2_450, "$24.50", "Shop supplies"), category: "shop_supplies" }],
  partsSubtotal: money(25_794, "$257.94", "Parts"),
  labourSubtotal: money(36_975, "$369.75", "Labour"),
  subtotal: money(65_219, "$652.19", "Subtotal"),
  taxes: [
    {
      ...money(1_806, "$18.06", "Sales tax"),
      category: "sales_tax",
      rate: { state: "read", printed: "7.00%", basisPoints: 700, page: 1 },
    },
  ],
  total: money(67_025, "$670.25", "Total"),
  amountPaid: none,
  balanceDue: none,
  floridaFeeStatementPrinted: false,
};

/** The example quote, checked by code as a visitor's quote is, at the given moment. */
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

/** The example repair estimate, checked by code as a visitor's estimate is, at the given moment. */
export function exampleRepairResult(asOf: Date): CheckResult {
  const { reading, findings } = codeExaminer.repair(EXAMPLE_REPAIR, { asOf });
  return {
    kind: "repair",
    documentType: reading.documentType,
    reading,
    findings,
    checkedAt: asOf.toISOString(),
  };
}
