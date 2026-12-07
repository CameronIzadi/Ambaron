// The free check (docs/check.md): what a reading of a car quote or a repair estimate holds, and
// what code finds in it. A model reads the pictures into a Reading; every sum, comparison and
// figure of a finding is code's own (rule 22). The research behind the shape is
// output/research/check-document-reading.md (read 2026-12-06): a value as printed beside its
// parsed amount (AWS Textract, Azure Document Intelligence), "no value here" kept apart from
// "cannot read it" (Azure), and nothing computed by the model (Reducto).
//
// Amounts are whole cents and rates are basis points, so that every sum is exact in a number.

import { z } from "zod";
import type { FigureSource } from "../estimate/types.js";

/**
 * Three states, never two: a line that is not on the page is never a zero.
 * - read: the figure is on the page and was read; printed and amountCents are both set.
 * - unreadable: the line is there and its figure cannot be read (blur, glare, cut off).
 * - not_on_document: the line does not appear.
 */
export const FIELD_STATES = ["read", "unreadable", "not_on_document"] as const;
export type FieldState = (typeof FIELD_STATES)[number];

/** The longest a label kept from a document may be, after cleaning. */
export const LABEL_MAX = 60;
/** The longest a printed value kept from a document may be. */
export const PRINTED_MAX = 40;
/** The most pages one check takes. */
export const PAGES_MAX = 6;
/** The most lines of one kind (fees, add-ons, parts, labour) a reading keeps. */
export const LINES_MAX = 40;

const page = z.number().int().min(1).max(PAGES_MAX).nullable();

/** An amount on the document: as printed, as parsed into cents, and the line's own label. */
export const moneyField = z.object({
  state: z.enum(FIELD_STATES),
  /** Exactly as printed, e.g. "$1,299.00" or "(500.00)". Null when not on the document. */
  printed: z.string().max(PRINTED_MAX).nullable(),
  /** The amount in whole cents, negative for a credit. Null unless state is read. */
  amountCents: z.number().int().nullable(),
  /** The line's own words on the page, e.g. "Dealer Svc Fee". */
  label: z.string().max(LABEL_MAX).nullable(),
  page,
});
export type MoneyField = z.infer<typeof moneyField>;

/** A number that is not money: hours of labour, a quantity, a term in months. */
export const numberField = z.object({
  state: z.enum(FIELD_STATES),
  printed: z.string().max(PRINTED_MAX).nullable(),
  /** In thousandths, so that 1.5 hours is 1500 and a quantity of 4 is 4000. */
  milli: z.number().int().nullable(),
  page,
});
export type NumberField = z.infer<typeof numberField>;

/** A rate such as an APR or a tax rate: as printed and in basis points (6.9% is 690). */
export const rateField = z.object({
  state: z.enum(FIELD_STATES),
  printed: z.string().max(PRINTED_MAX).nullable(),
  /** Basis points, which may carry a fraction of a point (6.875% is 687.5). */
  basisPoints: z.number().nullable(),
  page,
});
export type RateField = z.infer<typeof rateField>;

/** A short text read from the page: a make, a city, a two-letter state. */
export const textField = z.object({
  state: z.enum(FIELD_STATES),
  value: z.string().max(LABEL_MAX).nullable(),
  page,
});
export type TextField = z.infer<typeof textField>;

export const DOCUMENT_TYPES = [
  "dealer_quote",
  "buyers_order",
  "retail_installment_contract",
  "repair_estimate",
  "repair_invoice",
  "not_a_quote_or_estimate",
  "unreadable",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** The kind of check a document type gets, or none. */
export type CheckKind = "car_quote" | "repair";

export function kindOf(type: DocumentType): CheckKind | null {
  switch (type) {
    case "dealer_quote":
    case "buyers_order":
    case "retail_installment_contract":
      return "car_quote";
    case "repair_estimate":
    case "repair_invoice":
      return "repair";
    default:
      return null;
  }
}

export const FEE_CATEGORIES = [
  "doc_fee",
  "electronic_filing",
  "dealer_prep",
  "destination",
  "advertising",
  "dealer_service",
  "other",
] as const;
export type FeeCategory = (typeof FEE_CATEGORIES)[number];

export const ADD_ON_CATEGORIES = [
  "paint_protection",
  "window_tint",
  "nitrogen",
  "theft_etch",
  "wheel_tire",
  "service_contract",
  "gap",
  "maintenance_plan",
  "appearance",
  "credit_insurance",
  "other",
] as const;
export type AddOnCategory = (typeof ADD_ON_CATEGORIES)[number];

export const PRICE_CATEGORIES = [
  "msrp",
  "selling_price",
  "market_adjustment",
  "dealer_discount",
  "manufacturer_rebate",
  "other_rebate",
] as const;
export type PriceCategory = (typeof PRICE_CATEGORIES)[number];

export const GOVERNMENT_CATEGORIES = [
  "sales_tax",
  "local_tax",
  "title",
  "registration",
  "plate",
  "other_state_fee",
] as const;
export type GovernmentCategory = (typeof GOVERNMENT_CATEGORIES)[number];

const line = <C extends readonly [string, ...string[]]>(categories: C) =>
  moneyField.extend({ category: z.enum(categories) });

/** A tax or state fee line: the amount, and the rate when one is printed beside it. */
const governmentLine = line(GOVERNMENT_CATEGORIES).extend({ rate: rateField });

/** The page as a whole, as the reader judged it. */
const documentFacts = {
  documentType: z.enum(DOCUMENT_TYPES),
  /** How many pictures or pages were given. */
  pagesReceived: z.number().int().min(1).max(PAGES_MAX),
  legibility: z.enum(["clear", "partly_readable", "unreadable"]),
  /** True when the pages seem to show the whole document, top to bottom, with nothing cut off. */
  wholeDocument: z.boolean(),
  /** True when the page carries words aimed at an assistant. Kept as a flag, never acted on. */
  textAddressedToReader: z.boolean(),
};

const business = z.object({
  /** The dealer's or shop's name. Kept on the visitor's own result, never on a share page. */
  name: textField,
  city: textField,
  /** Two-letter postal code. */
  state: textField,
});

const vehicle = z.object({
  year: textField,
  make: textField,
  model: textField,
  trim: textField,
  /** new, used or certified, as the page has it. */
  condition: z.enum(["new", "used", "certified", "not_stated"]),
  /** The VIN as printed. Code keeps only its first eleven characters (docs/check.md). */
  vin: textField,
  odometer: numberField,
});

export const carQuoteReading = z.object({
  ...documentFacts,
  dealer: business,
  vehicle,
  /** MSRP, selling price, market adjustment, discounts and rebates. */
  price: z.array(line(PRICE_CATEGORIES)).max(LINES_MAX),
  fees: z.array(line(FEE_CATEGORIES)).max(LINES_MAX),
  addOns: z.array(line(ADD_ON_CATEGORIES)).max(LINES_MAX),
  tradeIn: z.object({ allowance: moneyField, payoff: moneyField, net: moneyField }),
  government: z.array(governmentLine).max(LINES_MAX),
  subtotal: moneyField,
  /** The out-the-door or total cash price, as printed. */
  total: moneyField,
  balanceDue: moneyField,
  finance: z.object({
    downPayment: moneyField,
    amountFinanced: moneyField,
    apr: rateField,
    termMonths: numberField,
    monthlyPayment: moneyField,
    financeCharge: moneyField,
    totalOfPayments: moneyField,
  }),
});
export type CarQuoteReading = z.infer<typeof carQuoteReading>;

export const REPAIR_FEE_CATEGORIES = [
  "shop_supplies",
  "environmental",
  "diagnostic",
  "sublet",
  "discount",
  "other",
] as const;
export type RepairFeeCategory = (typeof REPAIR_FEE_CATEGORIES)[number];

export const repairReading = z.object({
  ...documentFacts,
  shop: business,
  vehicle,
  parts: z
    .array(
      z.object({
        description: textField,
        quantity: numberField,
        unitPrice: moneyField,
        lineTotal: moneyField,
      }),
    )
    .max(LINES_MAX),
  labour: z
    .array(
      z.object({
        description: textField,
        hours: numberField,
        rate: moneyField,
        lineTotal: moneyField,
      }),
    )
    .max(LINES_MAX),
  fees: z.array(line(REPAIR_FEE_CATEGORIES)).max(LINES_MAX),
  partsSubtotal: moneyField,
  labourSubtotal: moneyField,
  subtotal: moneyField,
  taxes: z.array(governmentLine).max(LINES_MAX),
  total: moneyField,
  amountPaid: moneyField,
  balanceDue: moneyField,
  /** True when the page carries the statement Florida requires beside shop-supply and waste fees. */
  floridaFeeStatementPrinted: z.boolean(),
});
export type RepairReading = z.infer<typeof repairReading>;

/** What a reader returns: one of the two kinds, or a page that is not either. */
export type Reading =
  | { kind: "car_quote"; reading: CarQuoteReading }
  | { kind: "repair"; reading: RepairReading }
  | {
      kind: "none";
      documentType: DocumentType;
      legibility: "clear" | "partly_readable" | "unreadable";
    };

/**
 * check: the numbers do not agree, or a fee is above a limit in law. note: information beside a
 * figure, never a charge against anyone.
 */
export type Severity = "check" | "note";

/**
 * A finding: a code from a closed list, its severity, the figures it rests on, and the source of
 * any rule or rate it uses. Its words are written by wording.ts from these alone.
 */
export interface Finding {
  code: FindingCode;
  severity: Severity;
  /** Named amounts in cents, rates in basis points, counts: what the sentence states. */
  figures: Readonly<Record<string, number>>;
  /** Names the sentence states: a state's name, a line's label as read. */
  words: Readonly<Record<string, string>>;
  /** Where a rule, a cap or a rate came from. Null for arithmetic, which needs none. */
  source: FigureSource | null;
}

export const FINDING_CODES = [
  // Arithmetic and payment, on either kind.
  "lines_do_not_add_up",
  "total_does_not_add_up",
  "tax_does_not_match_rate",
  "amount_financed_does_not_add_up",
  "payment_does_not_match_terms",
  "finance_charge_does_not_match",
  "payment_not_checkable",
  "line_does_not_multiply",
  // Car quotes.
  "doc_fee_above_cap",
  "doc_fee_between_tiers",
  "doc_fee_above_enforcement_level",
  "doc_fee_needs_cost_filing",
  "doc_fee_against_typical",
  "add_ons_found",
  "add_on_usually_optional",
  "california_add_on_rules",
  "market_adjustment",
  "florida_tax_differs",
  "florida_state_fees_outside_range",
  "state_base_tax",
  "no_state_tax_finding",
  // Repairs.
  "shop_fees_share",
  "florida_fee_statement_missing",
  "labour_taxed_where_exempt",
  "whole_bill_taxed_as_expected",
  "labour_rate",
  // Either: what could not be read.
  "fields_unreadable",
] as const;
export type FindingCode = (typeof FINDING_CODES)[number];
