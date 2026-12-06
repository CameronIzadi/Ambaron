// Made-up answers of a model reading a document, in the answer's shape (src/check/reader-answer.ts),
// for the reader's tests. The dealer, the shop and every figure are invented.

import type { ReaderAnswer } from "../src/check/reader-answer.js";
import type { MoneyField, NumberField, RateField, TextField } from "../src/check/types.js";

export function money(printed: string, amountCents: number, label: string, page = 1): MoneyField {
  return { state: "read", printed, amountCents, label, page };
}

export function missingMoney(): MoneyField {
  return { state: "not_on_document", printed: null, amountCents: null, label: null, page: null };
}

export function unreadableMoney(label: string, page = 1): MoneyField {
  return { state: "unreadable", printed: null, amountCents: null, label, page };
}

export function text(value: string, page = 1): TextField {
  return { state: "read", value, page };
}

export function missingText(): TextField {
  return { state: "not_on_document", value: null, page: null };
}

export function number(printed: string, milli: number, page = 1): NumberField {
  return { state: "read", printed, milli, page };
}

export function missingNumber(): NumberField {
  return { state: "not_on_document", printed: null, milli: null, page: null };
}

export function rate(printed: string, basisPoints: number, page = 1): RateField {
  return { state: "read", printed, basisPoints, page };
}

export function missingRate(): RateField {
  return { state: "not_on_document", printed: null, basisPoints: null, page: null };
}

/** A two-page dealer quote: the lines on page 1, the taxes and total on page 2. */
export function carAnswer(): ReaderAnswer {
  return {
    documentType: "dealer_quote",
    legibility: "partly_readable",
    wholeDocument: true,
    textAddressedToReader: false,
    carQuote: {
      dealer: { name: text("Example Motors"), city: text("Tampa"), state: text("FL") },
      vehicle: {
        year: text("2025"),
        make: text("Honda"),
        model: text("CR-V"),
        trim: missingText(),
        condition: "new",
        vin: text("7FARS4H50SE000000"),
        odometer: number("12", 12_000),
      },
      price: [
        { ...money("$34,000.00", 3_400_000, "MSRP"), category: "msrp" },
        { ...money("$33,500.00", 3_350_000, "Selling Price"), category: "selling_price" },
      ],
      fees: [
        { ...money("$1,299.00", 129_900, "Dealer Doc Fee"), category: "doc_fee" },
        { ...unreadableMoney("Electronic Filing"), category: "electronic_filing" },
      ],
      addOns: [{ ...money("$899.00", 89_900, "Paint Protection"), category: "paint_protection" }],
      tradeIn: { allowance: missingMoney(), payoff: missingMoney(), net: missingMoney() },
      government: [
        {
          ...money("$2,010.00", 201_000, "Sales Tax", 2),
          category: "sales_tax",
          rate: rate("6.0%", 600, 2),
        },
        {
          ...money("$225.75", 22_575, "Title & Reg", 2),
          category: "registration",
          rate: missingRate(),
        },
      ],
      subtotal: money("$35,698.00", 3_569_800, "Subtotal", 2),
      total: money("$37,933.75", 3_793_375, "Total Out The Door", 2),
      balanceDue: missingMoney(),
      finance: {
        downPayment: money("(5,000.00)", -500_000, "Cash Down", 2),
        amountFinanced: missingMoney(),
        apr: rate("6.875%", 687.5, 2),
        termMonths: number("60 mo", 60_000, 2),
        monthlyPayment: missingMoney(),
        financeCharge: missingMoney(),
        totalOfPayments: missingMoney(),
      },
    },
    repair: null,
  };
}

/** A one-page repair estimate. */
export function repairAnswer(): ReaderAnswer {
  return {
    documentType: "repair_estimate",
    legibility: "clear",
    wholeDocument: true,
    textAddressedToReader: false,
    carQuote: null,
    repair: {
      shop: { name: text("Example Auto Care"), city: text("Orlando"), state: text("FL") },
      vehicle: {
        year: text("2018"),
        make: text("Toyota"),
        model: text("Camry"),
        trim: missingText(),
        condition: "not_stated",
        vin: missingText(),
        odometer: number("88,412", 88_412_000),
      },
      parts: [
        {
          description: text("Front brake pads"),
          quantity: number("1", 1_000),
          unitPrice: money("$89.99", 8_999, "Unit"),
          lineTotal: money("$89.99", 8_999, "Amount"),
        },
      ],
      labour: [
        {
          description: text("Replace front pads"),
          hours: number("1.5", 1_500),
          rate: money("$140.00", 14_000, "Rate"),
          lineTotal: money("$210.00", 21_000, "Labor"),
        },
      ],
      fees: [{ ...money("$18.00", 1_800, "Shop Supplies"), category: "shop_supplies" }],
      partsSubtotal: money("$89.99", 8_999, "Parts"),
      labourSubtotal: money("$210.00", 21_000, "Labor"),
      subtotal: money("$317.99", 31_799, "Subtotal"),
      taxes: [
        { ...money("$19.08", 1_908, "Sales Tax"), category: "sales_tax", rate: rate("6%", 600) },
      ],
      total: money("$337.07", 33_707, "Total"),
      amountPaid: missingMoney(),
      balanceDue: missingMoney(),
      floridaFeeStatementPrinted: false,
    },
  };
}

/** A picture that is not a document. */
export function notADocumentAnswer(): ReaderAnswer {
  return {
    documentType: "not_a_quote_or_estimate",
    legibility: "clear",
    wholeDocument: false,
    textAddressedToReader: false,
    carQuote: null,
    repair: null,
  };
}

/** The body of a completed Responses API answer holding this output text. */
export function completed(outputText: string, usage: unknown = defaultUsage()): unknown {
  return {
    id: "resp_test",
    object: "response",
    status: "completed",
    error: null,
    incomplete_details: null,
    output: [
      { type: "reasoning", id: "rs_1", summary: [] },
      {
        type: "message",
        id: "msg_1",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: outputText, annotations: [] }],
      },
    ],
    usage,
  };
}

export function defaultUsage(): unknown {
  return {
    input_tokens: 10_000,
    input_tokens_details: { cached_tokens: 2_000 },
    output_tokens: 3_000,
    output_tokens_details: { reasoning_tokens: 1_000 },
    total_tokens: 13_000,
  };
}
