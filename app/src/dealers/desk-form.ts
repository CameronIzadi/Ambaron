// The Desk page's form as plain values (docs/desk.md, "The form"): what the dealership typed, read
// into a quote by code, with every refusal a field's own words; the quote's lines as the written
// quote's store takes them; and code's own plain-text setting-out of exactly those lines, which is
// the Desk row's words, so the store's "amounts in the source's own words" check reads every amount.
//
// No database, no model and no page: the routes call readDeskForm, and the store calls deskLines
// and deskText. There is no free-text note: a field that could carry a person's details is left
// out (docs/desk.md, "Known limits"). A line's label is the dealership's own words, cleaned and
// capped as every quote label is.

import { cleanLabel } from "../core/clean.js";
import { cleanStockNumber } from "../listings/desk.js";
import { redactInbound } from "../secrets/redact.js";
import { DESK_ERRORS, DESK_LINE_NAMES } from "./desk-wording.js";
import { parseQuoteAmount } from "./quote-amount.js";
import type { QuoteLine } from "./quotes.js";

/** How many rows of each repeated kind the form has. */
export const DESK_ROWS = { fee: 3, addon: 6, credit: 3 } as const;
export type DeskRowKind = keyof typeof DESK_ROWS;

/** The longest a typed label or amount may be. Longer is refused, never cut. */
export const DESK_LABEL_MAX = 60;
export const DESK_AMOUNT_MAX = 20;

/** One typed row: what it is for, in the dealership's words, and its amount in cents (above 0). */
export interface DeskItem {
  label: string;
  cents: number;
}

/** The quote a submitted form says, every amount in whole cents. */
export interface DeskQuote {
  priceCents: number;
  fees: DeskItem[];
  addOns: DeskItem[];
  /** Discounts and rebates, each typed as a positive amount and taken off the total. */
  credits: DeskItem[];
  taxCents: number;
  governmentFeesCents: number;
  totalCents: number;
  vin: string;
  stockNumber: string | null;
}

/** The form's fields as typed, for writing back after a refusal or on the review page. */
export type DeskTyped = Record<string, string>;

/** One refusal: the field's name and the words shown at the top and beside the field. */
export interface DeskFieldError {
  field: string;
  message: string;
}

export type DeskFormAnswer =
  | { ok: true; quote: DeskQuote; typed: DeskTyped }
  | { ok: false; errors: DeskFieldError[]; typed: DeskTyped };

/** The names of every field the form posts, in the page's order. */
export function deskFieldNames(): string[] {
  const rows = (kind: DeskRowKind) =>
    Array.from({ length: DESK_ROWS[kind] }, (_, at) => [
      `${kind}_label_${at + 1}`,
      `${kind}_amount_${at + 1}`,
    ]).flat();
  return [
    "price",
    ...rows("fee"),
    ...rows("addon"),
    ...rows("credit"),
    "tax",
    "gov_fees",
    "total",
    "vin",
    "stock",
  ];
}

/** One posted field as received: a string, or "" when missing or not a string. */
function field(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  return typeof value === "string" ? value : "";
}

type Amount = { cents: number } | { error: string };

/** A typed dollar amount, read by the quote's strict parser: never negative, never empty. */
function amount(typed: string, zeroAllowed: boolean): Amount {
  const text = typed.trim();
  if (text === "") {
    return { error: "missing" };
  }
  if (text.length > DESK_AMOUNT_MAX) {
    return { error: DESK_ERRORS.amountForm };
  }
  if (text.startsWith("-") || text.startsWith("(")) {
    return { error: DESK_ERRORS.amountNegative };
  }
  const cents = parseQuoteAmount(text);
  if (cents === undefined) {
    return { error: DESK_ERRORS.amountForm };
  }
  if (cents === 0 && !zeroAllowed) {
    return { error: DESK_ERRORS.amountZero };
  }
  return { cents };
}

/** A typed label, cleaned as a quote's label is, after anything that must not be kept is removed. */
function label(typed: string): string {
  return cleanLabel(redactInbound(typed), DESK_LABEL_MAX);
}

/**
 * Reads a posted form into a quote, or the refusals of its fields in the page's order. `carVin` is
 * the thread's car's VIN: a typed VIN that is not it is refused here, and again by the store.
 */
export function readDeskForm(body: Record<string, unknown>, carVin: string): DeskFormAnswer {
  const typed: DeskTyped = {};
  for (const name of deskFieldNames()) {
    typed[name] = field(body, name);
  }
  const errors: DeskFieldError[] = [];
  const need = (name: string, zeroAllowed: boolean, missing: string): number => {
    const read = amount(typed[name] ?? "", zeroAllowed);
    if ("error" in read) {
      errors.push({ field: name, message: read.error === "missing" ? missing : read.error });
      return 0;
    }
    return read.cents;
  };

  const priceCents = need("price", false, DESK_ERRORS.priceMissing);
  const rows = (kind: DeskRowKind): DeskItem[] => {
    const items: DeskItem[] = [];
    for (let at = 1; at <= DESK_ROWS[kind]; at += 1) {
      const labelName = `${kind}_label_${at}`;
      const amountName = `${kind}_amount_${at}`;
      const typedLabel = typed[labelName] ?? "";
      const typedAmount = typed[amountName] ?? "";
      if (typedLabel.trim() === "" && typedAmount.trim() === "") {
        continue;
      }
      const cleaned = label(typedLabel);
      if (typedLabel.length > DESK_LABEL_MAX) {
        errors.push({ field: labelName, message: DESK_ERRORS.labelLong });
      } else if (cleaned === "") {
        errors.push({ field: labelName, message: DESK_ERRORS.labelMissing[kind] });
      }
      const read = amount(typedAmount, false);
      if ("error" in read) {
        errors.push({
          field: amountName,
          message: read.error === "missing" ? DESK_ERRORS.rowAmountMissing[kind] : read.error,
        });
        continue;
      }
      items.push({ label: cleaned, cents: read.cents });
    }
    return items;
  };
  const fees = rows("fee");
  const addOns = rows("addon");
  const credits = rows("credit");
  const taxCents = need("tax", true, DESK_ERRORS.taxMissing);
  const governmentFeesCents = need("gov_fees", true, DESK_ERRORS.govFeesMissing);
  const totalCents = need("total", false, DESK_ERRORS.totalMissing);

  const vin = (typed.vin ?? "").trim().toUpperCase();
  if (vin === "") {
    errors.push({ field: "vin", message: DESK_ERRORS.vinMissing });
  } else if (vin !== carVin.trim().toUpperCase()) {
    errors.push({ field: "vin", message: DESK_ERRORS.vinOther });
  }
  const stockTyped = (typed.stock ?? "").trim();
  const stockNumber = stockTyped === "" ? null : cleanStockNumber(stockTyped);
  if (stockTyped !== "" && stockNumber === null) {
    errors.push({ field: "stock", message: DESK_ERRORS.stockForm });
  }

  if (errors.length > 0) {
    return { ok: false, errors, typed };
  }
  return {
    ok: true,
    typed,
    quote: {
      priceCents,
      fees,
      addOns,
      credits,
      taxCents,
      governmentFeesCents,
      totalCents,
      vin,
      stockNumber,
    },
  };
}

/** The quote's lines as the written quote's store takes them, in the form's order: credits below 0. */
export function deskLines(quote: DeskQuote): QuoteLine[] {
  return [
    { kind: "price", label: DESK_LINE_NAMES.price, cents: quote.priceCents },
    ...quote.fees.map((item) => ({ kind: "dealer_fee" as const, ...item })),
    ...quote.addOns.map((item) => ({ kind: "add_on" as const, ...item })),
    ...quote.credits.map((item) => ({
      kind: "discount" as const,
      label: item.label,
      cents: -item.cents,
    })),
    { kind: "tax", label: DESK_LINE_NAMES.tax, cents: quote.taxCents },
    { kind: "state_fee", label: DESK_LINE_NAMES.governmentFees, cents: quote.governmentFeesCents },
  ];
}

/** The sum of the quote's lines, credits taken off, in cents. */
export function deskSumCents(quote: DeskQuote): number {
  return deskLines(quote).reduce((sum, line) => sum + line.cents, 0);
}

/** An amount in cents as the page and the Desk row write it: "$1,299.00", "-$500.00". */
export function deskDollars(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const whole = Math.floor(Math.abs(cents) / 100).toLocaleString("en-US");
  const fraction = String(Math.abs(cents) % 100).padStart(2, "0");
  return `${sign}$${whole}.${fraction}`;
}

/** One line of a quote as the review page and the Desk row's words name it, in the form's order. */
export interface DeskRow {
  name: string;
  cents: number;
}

/** The quote's lines named for a person: a row's kind before the dealership's own words. */
export function deskRows(quote: DeskQuote): DeskRow[] {
  const kindName: Record<QuoteLine["kind"], string> = {
    price: "",
    dealer_fee: DESK_LINE_NAMES.feeRow,
    add_on: DESK_LINE_NAMES.addOnRow,
    discount: DESK_LINE_NAMES.creditRow,
    trade_in: DESK_LINE_NAMES.creditRow,
    tax: "",
    state_fee: "",
    other: "",
  };
  return deskLines(quote).map((line) => {
    const head = kindName[line.kind];
    return { name: head ? `${head}, ${line.label}` : line.label, cents: line.cents };
  });
}

/**
 * The Desk row's words: code's setting-out of exactly the typed lines, one to a line, each amount
 * written so that the strict parser reads it back to the same cents, with the car's VIN and stock
 * number, which the dealership typed. Nothing the dealership did not type is in it but fixed words.
 */
export function deskText(quote: DeskQuote): string {
  const ids = quote.stockNumber
    ? `VIN ${quote.vin}, stock ${quote.stockNumber}`
    : `VIN ${quote.vin}`;
  return [
    `${DESK_LINE_NAMES.heading} (${ids}):`,
    ...deskRows(quote).map((row) => `${row.name}: ${deskDollars(row.cents)}`),
    `${DESK_LINE_NAMES.total}: ${deskDollars(quote.totalCents)}`,
  ].join("\n");
}

/** A quote as the form's typed values, to start the form from it: amounts without the dollar sign. */
export function deskTypedOf(quote: DeskQuote): DeskTyped {
  const typed: DeskTyped = {};
  for (const name of deskFieldNames()) {
    typed[name] = "";
  }
  const amount = (cents: number) => deskDollars(cents).slice(1);
  typed.price = amount(quote.priceCents);
  const rows = (kind: DeskRowKind, items: readonly DeskItem[]) => {
    items.slice(0, DESK_ROWS[kind]).forEach((item, at) => {
      typed[`${kind}_label_${at + 1}`] = item.label;
      typed[`${kind}_amount_${at + 1}`] = amount(item.cents);
    });
  };
  rows("fee", quote.fees);
  rows("addon", quote.addOns);
  rows("credit", quote.credits);
  typed.tax = amount(quote.taxCents);
  typed.gov_fees = amount(quote.governmentFeesCents);
  typed.total = amount(quote.totalCents);
  typed.vin = quote.vin;
  typed.stock = quote.stockNumber ?? "";
  return typed;
}
