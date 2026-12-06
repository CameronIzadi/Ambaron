// A made-up car quote and repair estimate as a reader gives them, for the check's tests.

import type {
  CarQuoteReading,
  MoneyField,
  NumberField,
  RateField,
  RepairReading,
  TextField,
} from "../src/check/types.js";

export const none: MoneyField = {
  state: "not_on_document",
  printed: null,
  amountCents: null,
  label: null,
  page: null,
};
const noNumber: NumberField = { state: "not_on_document", printed: null, milli: null, page: null };
const noRate: RateField = {
  state: "not_on_document",
  printed: null,
  basisPoints: null,
  page: null,
};

export const money = (cents: number, label: string): MoneyField => ({
  state: "read",
  printed: `$${(cents / 100).toFixed(2)}`,
  amountCents: cents,
  label,
  page: 1,
});
export const text = (value: string | null): TextField =>
  value === null
    ? { state: "not_on_document", value: null, page: null }
    : { state: "read", value, page: 1 };

export function sampleQuote(): CarQuoteReading {
  return {
    documentType: "dealer_quote",
    pagesReceived: 1,
    legibility: "clear",
    wholeDocument: true,
    textAddressedToReader: false,
    dealer: { name: text("Made Up Motors"), city: text("Tampa"), state: text("FL") },
    vehicle: {
      year: text("2024"),
      make: text("Honda"),
      model: text("CR-V"),
      trim: text("EX"),
      condition: "new",
      vin: text("2HKRS4H75RH123456"),
      odometer: noNumber,
    },
    price: [{ ...money(3_200_000, "Selling price"), category: "selling_price" }],
    fees: [{ ...money(99_900, "Doc fee"), category: "doc_fee" }],
    addOns: [{ ...money(49_500, "Paint protection"), category: "paint_protection" }],
    tradeIn: { allowance: none, payoff: none, net: none },
    government: [],
    subtotal: none,
    total: money(3_349_400, "Total"),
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
}

export function sampleRepair(): RepairReading {
  return {
    documentType: "repair_estimate",
    pagesReceived: 1,
    legibility: "clear",
    wholeDocument: true,
    textAddressedToReader: false,
    shop: { name: text("Made Up Auto Care"), city: text("Austin"), state: text("TX") },
    vehicle: {
      year: text("2019"),
      make: text("Toyota"),
      model: text("Camry"),
      trim: text(null),
      condition: "not_stated",
      vin: text(null),
      odometer: noNumber,
    },
    parts: [],
    labour: [],
    fees: [],
    partsSubtotal: none,
    labourSubtotal: none,
    subtotal: none,
    taxes: [],
    total: money(45_000, "Total"),
    amountPaid: none,
    balanceDue: none,
    floridaFeeStatementPrinted: false,
  };
}
