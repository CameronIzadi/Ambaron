// Readings for the free check's tests: a clean Florida car quote and a clean Florida repair
// estimate, each consistent in every figure, and small builders for fields. A test changes only
// what it is about.

import type {
  CarQuoteReading,
  MoneyField,
  NumberField,
  RateField,
  RepairReading,
  TextField,
} from "../src/check/types.js";

/** A read amount: the printed text and its cents, which must agree. */
export function money(printed: string, cents: number, label: string | null = null): MoneyField {
  return { state: "read", printed, amountCents: cents, label, page: 1 };
}

/** Whole cents as a printed amount: 129900 is "$1,299.00", -50000 is "($500.00)". */
export function cents(amount: number, label: string | null = null): MoneyField {
  const absolute = Math.abs(amount);
  const text = `$${Math.floor(absolute / 100).toLocaleString("en-US")}.${String(absolute % 100).padStart(2, "0")}`;
  return money(amount < 0 ? `(${text})` : text, amount, label);
}

export function notOn(): MoneyField {
  return { state: "not_on_document", printed: null, amountCents: null, label: null, page: null };
}

export function blurred(label: string | null = null): MoneyField {
  return { state: "unreadable", printed: null, amountCents: null, label, page: 1 };
}

export function rate(printed: string, basisPoints: number): RateField {
  return { state: "read", printed, basisPoints, page: 1 };
}

export function noRate(): RateField {
  return { state: "not_on_document", printed: null, basisPoints: null, page: null };
}

export function number(printed: string, milli: number): NumberField {
  return { state: "read", printed, milli, page: 1 };
}

export function noNumber(): NumberField {
  return { state: "not_on_document", printed: null, milli: null, page: null };
}

export function text(value: string): TextField {
  return { state: "read", value, page: 1 };
}

export function noText(): TextField {
  return { state: "not_on_document", value: null, page: null };
}

/**
 * A Florida dealer's quote, consistent throughout: price $30,000, doc fee $999, paint protection
 * $500, subtotal $31,499, Florida tax 6% $1,889.94 and Miami-Dade's 1% surtax on $5,000 $50,
 * title and registration $300, total $33,738.94; financed $28,738.94 after $5,000 down, at 6.9%
 * for 60 months.
 */
export function carQuote(change: Partial<CarQuoteReading> = {}): CarQuoteReading {
  return {
    documentType: "dealer_quote",
    pagesReceived: 1,
    legibility: "clear",
    wholeDocument: true,
    textAddressedToReader: false,
    dealer: { name: text("Sun Motors"), city: text("Miami"), state: text("FL") },
    vehicle: {
      year: text("2026"),
      make: text("Toyota"),
      model: text("RAV4"),
      trim: text("XLE"),
      condition: "new",
      vin: text("2T3P1RFV5RC123456"),
      odometer: number("12", 12_000),
    },
    price: [{ ...cents(3_000_000, "Selling Price"), category: "selling_price" }],
    fees: [{ ...cents(99_900, "Doc Fee"), category: "doc_fee" }],
    addOns: [{ ...cents(50_000, "Paint Protection"), category: "paint_protection" }],
    tradeIn: { allowance: notOn(), payoff: notOn(), net: notOn() },
    government: [
      { ...cents(188_994, "Sales Tax"), category: "sales_tax", rate: rate("6%", 600) },
      { ...cents(5_000, "County Tax"), category: "local_tax", rate: rate("1%", 100) },
      { ...cents(30_000, "Title & Registration"), category: "registration", rate: noRate() },
    ],
    subtotal: cents(3_149_900, "Subtotal"),
    total: cents(3_373_894, "Total"),
    balanceDue: notOn(),
    finance: {
      downPayment: cents(500_000, "Cash Down"),
      amountFinanced: cents(2_873_894, "Amount Financed"),
      apr: rate("6.9%", 690),
      termMonths: number("60", 60_000),
      monthlyPayment: cents(56_771, "Payment"),
      financeCharge: notOn(),
      totalOfPayments: notOn(),
    },
    ...change,
  };
}

/**
 * A Florida shop's estimate, consistent throughout: two parts (2 x $45.00 and 1 x $120.00), 1.5
 * hours at $150.00, shop supplies $15.00, subtotal $450.00, 6% tax on the whole $27.00 and a
 * 1% surtax of $4.50, total $481.50.
 */
export function repair(change: Partial<RepairReading> = {}): RepairReading {
  return {
    documentType: "repair_estimate",
    pagesReceived: 1,
    legibility: "clear",
    wholeDocument: true,
    textAddressedToReader: false,
    shop: { name: text("Bay Auto"), city: text("Tampa"), state: text("FL") },
    vehicle: {
      year: text("2019"),
      make: text("Honda"),
      model: text("Civic"),
      trim: noText(),
      condition: "used",
      vin: noText(),
      odometer: number("84,210", 84_210_000),
    },
    parts: [
      {
        description: text("Brake pads"),
        quantity: number("2", 2_000),
        unitPrice: cents(4_500),
        lineTotal: cents(9_000),
      },
      {
        description: text("Rotor"),
        quantity: number("1", 1_000),
        unitPrice: cents(12_000),
        lineTotal: cents(12_000),
      },
    ],
    labour: [
      {
        description: text("Replace front brakes"),
        hours: number("1.5", 1_500),
        rate: cents(15_000),
        lineTotal: cents(22_500),
      },
    ],
    fees: [{ ...cents(1_500, "Shop Supplies"), category: "shop_supplies" }],
    partsSubtotal: cents(21_000, "Parts"),
    labourSubtotal: cents(22_500, "Labor"),
    subtotal: cents(45_000, "Subtotal"),
    taxes: [
      { ...cents(2_700, "Sales Tax"), category: "sales_tax", rate: rate("6%", 600) },
      { ...cents(450, "Surtax"), category: "local_tax", rate: rate("1%", 100) },
    ],
    total: cents(48_150, "Total"),
    amountPaid: notOn(),
    balanceDue: notOn(),
    floridaFeeStatementPrinted: true,
    ...change,
  };
}
