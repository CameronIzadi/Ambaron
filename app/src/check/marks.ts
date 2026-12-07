// The free check's result shown as the document (docs/check.md, "The pages"): the lines of the
// stored reading in the order a quote or an estimate prints them, and for each finding the lines
// it rests on, so that the result page can mark those lines and tie each mark to its finding's
// card, as Grammarly's checker marks the words a suggestion is about. Code alone, from the stored
// reading and code's own findings: nothing here changes a check, a figure or a sentence.
//
// A figure is shown exactly as printed (the reading keeps it beside the amount it was parsed
// into); a figure that could not be read says so. A line not on the document is not shown.

import type { CheckResult } from "./store.js";
import type {
  CarQuoteReading,
  Finding,
  MoneyField,
  NumberField,
  RateField,
  RepairReading,
  TextField,
} from "./types.js";
import { dollars } from "./wording.js";

/** The words this file shows, each listed in the step's wording list. */
export const DOCUMENT_WORDS = {
  notRead: "Not read",
  workedOut: "Worked out",
  cap: "The cap",
  atItsRate: "At its own rate",
  sections: {
    price: "Price",
    fees: "Fees",
    addOns: "Add-ons",
    tradeIn: "Trade-in",
    government: "Taxes and state fees",
    subtotals: "Subtotals",
    totals: "Totals",
    finance: "Financing",
    parts: "Parts",
    labour: "Labour",
    taxes: "Taxes",
  },
  /** What a line is called when the page printed no label of its own beside it. */
  unlabelled: {
    price: "Price",
    fee: "Fee",
    addOn: "Add-on",
    government: "Tax or state fee",
    part: "Part",
    labour: "Labour",
    allowance: "Trade-in allowance",
    payoff: "Trade-in payoff",
    net: "Net trade-in",
    subtotal: "Subtotal",
    total: "Total",
    balanceDue: "Balance due",
    amountPaid: "Amount paid",
    downPayment: "Down payment",
    amountFinanced: "Amount financed",
    apr: "APR",
    term: "Term",
    monthlyPayment: "Monthly payment",
    financeCharge: "Finance charge",
    totalOfPayments: "Total of payments",
    partsSubtotal: "Parts subtotal",
    labourSubtotal: "Labour subtotal",
  },
} as const;

/** One line of the document as read. */
export interface DocumentLine {
  /** The line's anchor on the page: "l-1", "l-2", ... in the order shown. */
  id: string;
  /** The line's own words on the page, or what such a line is called when it printed none. */
  label: string;
  /** A rate beside a tax line, or a quantity and a unit price ("2 x $45.00", with a times sign), as printed. */
  detail: string | null;
  /** The figure as printed, or null when it could not be read. */
  figure: string | null;
  read: boolean;
  /** A subtotal, a total or a balance, set apart from the lines above it. */
  total: boolean;
}

export interface DocumentSection {
  heading: string;
  lines: DocumentLine[];
}

export interface MarkedDocument {
  /** The vehicle as read ("2024 Honda CR-V EX"), or null when none of it was. */
  title: string | null;
  sections: DocumentSection[];
}

/** A figure a finding's card sets off large: what it is and how much. */
export interface CardFigure {
  label: string;
  value: string;
}

/** Everything the result page needs to mark the document and tie each finding to its lines. */
export interface MarkedResult {
  document: MarkedDocument;
  /**
   * For each finding, in the order of the result's findings, the ids of the lines it rests on: for
   * a payment or a finance charge, the line of the figure itself first.
   */
  marks: string[][];
}

// The dealer's own fees, as quote-checks.ts counts them for Florida's dealer-fee note.
const DEALER_OWN_FEES: readonly string[] = [
  "doc_fee",
  "electronic_filing",
  "dealer_prep",
  "advertising",
  "dealer_service",
];
const TAX_CATEGORIES: readonly string[] = ["sales_tax", "local_tax"];
const STATE_FEE_CATEGORIES: readonly string[] = ["title", "registration", "plate"];
const SHOP_FEE_CATEGORIES: readonly string[] = ["shop_supplies", "environmental"];

// One character, made from its code point: source files stay plain ASCII (as card.ts does).
const TIMES = String.fromCodePoint(0xd7);

const isRead = (field: MoneyField): boolean => field.state === "read" && field.amountCents !== null;

/** What a figure field shows: as printed when read, nothing when it could not be. */
function shown(field: MoneyField | NumberField | RateField): {
  figure: string | null;
  read: boolean;
} {
  return field.state === "read" && field.printed !== null
    ? { figure: field.printed, read: true }
    : { figure: null, read: false };
}

function textOf(field: TextField): string | null {
  return field.state === "read" && field.value !== null && field.value.trim() !== ""
    ? field.value.trim()
    : null;
}

/** Builds the document's lines and remembers which reading field each line shows. */
class Builder {
  readonly sections: DocumentSection[] = [];
  private readonly ids = new Map<object, string>();
  private count = 0;

  section(heading: string, lines: (DocumentLine | null)[]): void {
    const kept = lines.filter((line): line is DocumentLine => line !== null);
    if (kept.length > 0) {
      this.sections.push({ heading, lines: kept });
    }
  }

  /** A money line, or null when it is not on the document. */
  money(
    field: MoneyField,
    fallback: string,
    options: { total?: boolean; detail?: string | null } = {},
  ): DocumentLine | null {
    if (field.state === "not_on_document") {
      return null;
    }
    return this.line(field, field.label?.trim() || fallback, field, options);
  }

  /** A rate or a number shown on a line of its own (the APR, the term). */
  figure(field: RateField | NumberField, label: string): DocumentLine | null {
    if (field.state === "not_on_document") {
      return null;
    }
    return this.line(field, label, field, {});
  }

  /** A line whose figure is `figureOf`, remembered under `key` (a repair's whole row). */
  line(
    key: object,
    label: string,
    figureOf: MoneyField | NumberField | RateField,
    options: { total?: boolean; detail?: string | null },
  ): DocumentLine {
    this.count += 1;
    const id = `l-${this.count}`;
    this.ids.set(key, id);
    return {
      id,
      label,
      detail: options.detail ?? null,
      ...shown(figureOf),
      total: options.total === true,
    };
  }

  idOf(key: object): string | undefined {
    return this.ids.get(key);
  }
}

/** "6%" beside a tax line, when a rate was read with it. */
function rateDetail(field: RateField): string | null {
  return field.state === "read" ? field.printed : null;
}

/** "2 x $45.00" (a times sign): a quantity or hours and a unit price or rate, both as printed. */
function timesDetail(count: NumberField, each: MoneyField): string | null {
  return count.state === "read" &&
    count.printed !== null &&
    each.state === "read" &&
    each.printed !== null
    ? `${count.printed} ${TIMES} ${each.printed}`
    : null;
}

function vehicleTitle(vehicle: CarQuoteReading["vehicle"]): string | null {
  const parts = [vehicle.year, vehicle.make, vehicle.model, vehicle.trim]
    .map(textOf)
    .filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" ");
}

function carDocument(reading: CarQuoteReading, b: Builder): void {
  const w = DOCUMENT_WORDS;
  const u = w.unlabelled;
  b.section(
    w.sections.price,
    reading.price.map((line) => b.money(line, u.price)),
  );
  b.section(
    w.sections.fees,
    reading.fees.map((line) => b.money(line, u.fee)),
  );
  b.section(
    w.sections.addOns,
    reading.addOns.map((line) => b.money(line, u.addOn)),
  );
  b.section(w.sections.tradeIn, [
    b.money(reading.tradeIn.allowance, u.allowance),
    b.money(reading.tradeIn.payoff, u.payoff),
    b.money(reading.tradeIn.net, u.net),
  ]);
  b.section(
    w.sections.government,
    reading.government.map((line) =>
      b.money(line, u.government, { detail: rateDetail(line.rate) }),
    ),
  );
  b.section(w.sections.totals, [
    b.money(reading.subtotal, u.subtotal, { total: true }),
    b.money(reading.total, u.total, { total: true }),
    b.money(reading.balanceDue, u.balanceDue, { total: true }),
  ]);
  const f = reading.finance;
  b.section(w.sections.finance, [
    b.money(f.downPayment, u.downPayment),
    b.money(f.amountFinanced, u.amountFinanced),
    b.figure(f.apr, u.apr),
    b.figure(f.termMonths, u.term),
    b.money(f.monthlyPayment, u.monthlyPayment),
    b.money(f.financeCharge, u.financeCharge),
    b.money(f.totalOfPayments, u.totalOfPayments),
  ]);
}

function repairDocument(reading: RepairReading, b: Builder): void {
  const w = DOCUMENT_WORDS;
  const u = w.unlabelled;
  b.section(
    w.sections.parts,
    reading.parts.map((part) =>
      part.lineTotal.state === "not_on_document" && textOf(part.description) === null
        ? null
        : b.line(part, textOf(part.description) ?? u.part, part.lineTotal, {
            detail: timesDetail(part.quantity, part.unitPrice),
          }),
    ),
  );
  b.section(
    w.sections.labour,
    reading.labour.map((row) =>
      row.lineTotal.state === "not_on_document" && textOf(row.description) === null
        ? null
        : b.line(row, textOf(row.description) ?? u.labour, row.lineTotal, {
            detail: timesDetail(row.hours, row.rate),
          }),
    ),
  );
  b.section(
    w.sections.fees,
    reading.fees.map((line) => b.money(line, u.fee)),
  );
  b.section(w.sections.subtotals, [
    b.money(reading.partsSubtotal, u.partsSubtotal, { total: true }),
    b.money(reading.labourSubtotal, u.labourSubtotal, { total: true }),
    b.money(reading.subtotal, u.subtotal, { total: true }),
  ]);
  b.section(
    w.sections.taxes,
    reading.taxes.map((line) => b.money(line, u.government, { detail: rateDetail(line.rate) })),
  );
  b.section(w.sections.totals, [
    b.money(reading.total, u.total, { total: true }),
    b.money(reading.amountPaid, u.amountPaid, { total: true }),
    b.money(reading.balanceDue, u.balanceDue, { total: true }),
  ]);
}

/** Every line shown whose figure could not be read. */
function unreadable(document: MarkedDocument): string[] {
  return document.sections.flatMap((section) =>
    section.lines.filter((line) => !line.read).map((line) => line.id),
  );
}

/** The reading fields a car quote's finding rests on. */
function carRests(reading: CarQuoteReading, finding: Finding): object[] {
  const f = finding.figures;
  const read = <T extends MoneyField>(lines: readonly T[], keep: (line: T) => boolean) =>
    lines.filter((line) => isRead(line) && keep(line));
  const fin = reading.finance;
  switch (finding.code) {
    case "lines_do_not_add_up":
      return [reading.subtotal];
    case "total_does_not_add_up":
      return [reading.total];
    case "tax_does_not_match_rate": {
      const label = finding.words.label;
      return read(
        reading.government,
        (line) =>
          TAX_CATEGORIES.includes(line.category) &&
          line.amountCents === f.taxCents &&
          (label === undefined || line.label === label),
      ).slice(0, 1);
    }
    case "amount_financed_does_not_add_up":
      return [fin.amountFinanced];
    case "payment_does_not_match_terms":
      return [fin.monthlyPayment, fin.amountFinanced, fin.apr, fin.termMonths];
    case "payment_not_checkable":
      return [fin.monthlyPayment];
    case "finance_charge_does_not_match":
      return [fin.financeCharge, fin.amountFinanced, fin.totalOfPayments];
    case "doc_fee_above_cap":
    case "doc_fee_between_tiers":
    case "doc_fee_above_enforcement_level":
    case "doc_fee_needs_cost_filing":
      return read(reading.fees, (line) => line.category === "doc_fee");
    case "doc_fee_against_typical":
      return read(reading.fees, (line) => DEALER_OWN_FEES.includes(line.category));
    case "add_ons_found":
      return read(reading.addOns, (line) => (line.amountCents ?? 0) > 0);
    case "add_on_usually_optional": {
      const label = finding.words.label;
      return read(
        reading.addOns,
        (line) =>
          line.category === finding.words.kind &&
          line.amountCents === f.amountCents &&
          (label === undefined || line.label === label),
      ).slice(0, 1);
    }
    case "market_adjustment":
      return read(
        reading.price,
        (line) => line.category === "market_adjustment" && line.amountCents === f.amountCents,
      );
    case "florida_tax_differs":
      return read(reading.government, (line) => TAX_CATEGORIES.includes(line.category));
    case "florida_state_fees_outside_range":
      return read(reading.government, (line) => STATE_FEE_CATEGORIES.includes(line.category));
    default:
      return [];
  }
}

/** The reading rows and fields a repair's finding rests on. */
function repairRests(reading: RepairReading, finding: Finding): object[] {
  const f = finding.figures;
  switch (finding.code) {
    case "lines_do_not_add_up":
      return finding.words.part === "parts"
        ? [reading.partsSubtotal]
        : finding.words.part === "labour"
          ? [reading.labourSubtotal]
          : [reading.subtotal];
    case "total_does_not_add_up":
      return [reading.total];
    case "line_does_not_multiply": {
      const rows =
        finding.words.line === "labour"
          ? reading.labour.map((row) => ({ row, each: row.rate, total: row.lineTotal }))
          : reading.parts.map((row) => ({ row, each: row.unitPrice, total: row.lineTotal }));
      return rows
        .filter(
          ({ row, each, total }) =>
            each.amountCents === f.unitCents &&
            total.amountCents === f.lineCents &&
            (finding.words.label === undefined || textOf(row.description) === finding.words.label),
        )
        .slice(0, 1)
        .map(({ row }) => row);
    }
    case "florida_fee_statement_missing":
    case "shop_fees_share":
      return reading.fees.filter(
        (line) => isRead(line) && SHOP_FEE_CATEGORIES.includes(line.category),
      );
    case "labour_taxed_where_exempt":
    case "whole_bill_taxed_as_expected":
      return reading.taxes.filter(isRead);
    case "labour_rate":
      return reading.labour.filter((row) => row.rate.amountCents === f.rateCents);
    default:
      return [];
  }
}

/** The result's document, and for each of its findings the lines it rests on. */
export function markedResult(result: CheckResult): MarkedResult {
  const b = new Builder();
  const title = vehicleTitle(result.reading.vehicle);
  if (result.kind === "car_quote") {
    carDocument(result.reading, b);
  } else {
    repairDocument(result.reading, b);
  }
  const document: MarkedDocument = { title, sections: b.sections };
  const marks = result.findings.map((finding) => {
    if (finding.code === "fields_unreadable") {
      return unreadable(document);
    }
    const rests =
      result.kind === "car_quote"
        ? carRests(result.reading, finding)
        : repairRests(result.reading, finding);
    const ids = rests.map((key) => b.idOf(key)).filter((id): id is string => id !== undefined);
    return [...new Set(ids)];
  });
  return { document, marks };
}

/** A range of two amounts, or one when they are equal. */
function range(low: number, high: number): string {
  return low === high ? dollars(low) : `${dollars(low)} to ${dollars(high)}`;
}

/**
 * The figures a finding's card sets off large: the figure it is about, under `name` (the one line
 * it marks, or else its title), and, where the finding holds it against one, the figure it was
 * held against. Every amount is code's own, from the finding's figures.
 */
export function cardFigures(
  finding: Finding,
  name: string,
): { figure: CardFigure | null; against: CardFigure | null } {
  const f = finding.figures;
  const w = DOCUMENT_WORDS;
  const amount = (key: string): string | null => {
    const value = f[key];
    return value !== undefined && Number.isSafeInteger(value) ? dollars(value) : null;
  };
  const of = (key: string): CardFigure | null => {
    const value = amount(key);
    return value === null ? null : { label: name, value };
  };
  const held = (key: string, label: string): CardFigure | null => {
    const value = amount(key);
    return value === null ? null : { label, value };
  };
  switch (finding.code) {
    case "lines_do_not_add_up":
    case "total_does_not_add_up":
      return { figure: of("printedCents"), against: held("linesCents", w.workedOut) };
    case "tax_does_not_match_rate":
      return { figure: of("taxCents"), against: held("mostCents", w.atItsRate) };
    case "amount_financed_does_not_add_up":
      return { figure: of("amountFinancedCents"), against: held("expectedCents", w.workedOut) };
    case "payment_does_not_match_terms":
      return { figure: of("paymentCents"), against: held("computedCents", w.workedOut) };
    case "finance_charge_does_not_match":
      return { figure: of("financeChargeCents"), against: held("expectedCents", w.workedOut) };
    case "line_does_not_multiply":
      return { figure: of("lineCents"), against: held("productCents", w.workedOut) };
    case "doc_fee_above_cap":
      return { figure: of("feeCents"), against: held("capCents", w.cap) };
    case "florida_tax_differs": {
      const low = f.expectedLowCents;
      const high = f.expectedHighCents;
      return {
        figure: of("taxCents"),
        against:
          low !== undefined && high !== undefined && Number.isSafeInteger(low + high)
            ? { label: w.workedOut, value: range(low, high) }
            : null,
      };
    }
    case "payment_not_checkable":
      return { figure: of("paymentCents"), against: null };
    case "doc_fee_between_tiers":
    case "doc_fee_above_enforcement_level":
    case "doc_fee_needs_cost_filing":
      return { figure: of("feeCents"), against: null };
    case "doc_fee_against_typical":
      return { figure: of("dealerFeesCents"), against: null };
    case "add_ons_found":
      return { figure: of("totalCents"), against: null };
    case "add_on_usually_optional":
    case "market_adjustment":
      return { figure: of("amountCents"), against: null };
    case "florida_state_fees_outside_range":
      return { figure: of("feesCents"), against: null };
    case "shop_fees_share":
      return { figure: of("togetherCents"), against: null };
    case "labour_taxed_where_exempt":
      return { figure: of("taxCents"), against: null };
    case "labour_rate":
      return { figure: of("rateCents"), against: null };
    default:
      return { figure: null, against: null };
  }
}
