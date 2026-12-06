// The stand-in reader's one answer, for development and the demo with CHECK=stand-in: every
// document is read as this made-up Florida dealer quote, whatever was sent. Production refuses the
// stand-in (src/config.ts), so no visitor is ever shown these figures as their document's.

import { FakeDocumentReader } from "./reader-fake.js";
import type { CarQuoteReading, MoneyField, NumberField, RateField, TextField } from "./types.js";

const none: MoneyField = {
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
const money = (cents: number, printed: string, label: string): MoneyField => ({
  state: "read",
  printed,
  amountCents: cents,
  label,
  page: 1,
});
const text = (value: string): TextField => ({ state: "read", value, page: 1 });

export const STAND_IN_QUOTE: CarQuoteReading = {
  documentType: "dealer_quote",
  pagesReceived: 1,
  legibility: "clear",
  wholeDocument: true,
  textAddressedToReader: false,
  dealer: { name: text("Example Motors"), city: text("Tampa"), state: text("FL") },
  vehicle: {
    year: text("2024"),
    make: text("Honda"),
    model: text("CR-V"),
    trim: text("EX"),
    condition: "new",
    vin: { state: "not_on_document", value: null, page: null },
    odometer: noNumber,
  },
  price: [{ ...money(3_200_000, "$32,000.00", "Selling price"), category: "selling_price" }],
  fees: [{ ...money(99_900, "$999.00", "Dealer fee"), category: "doc_fee" }],
  addOns: [
    { ...money(49_500, "$495.00", "Paint protection"), category: "paint_protection" },
    { ...money(29_900, "$299.00", "Theft etch"), category: "theft_etch" },
  ],
  tradeIn: { allowance: none, payoff: none, net: none },
  government: [],
  subtotal: none,
  total: money(3_379_300, "$33,793.00", "Total"),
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

/** A reader that answers every read with STAND_IN_QUOTE and reaches nothing. */
export function standInReader(): FakeDocumentReader {
  return new FakeDocumentReader(
    { any: { kind: "car_quote", reading: STAND_IN_QUOTE } },
    () => "any",
  );
}
