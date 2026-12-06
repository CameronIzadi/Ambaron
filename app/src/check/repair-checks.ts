// The checks of a repair estimate or invoice, by code alone (docs/check.md): each line's
// multiplication, the subtotals and the total, shop-supply and environmental fees as a share of
// the bill, Florida's required statement beside those fees, and whether labour is taxed where
// the shop's state does not tax it. No database, no model, no network.
//
// A labour rate is stated as a figure and never compared with an average: the one published
// table of shop rates by state (Tekmetric's) bars reuse in its terms (research, section 4c).
// A shop's bill is worked to the cent, so the tolerances here are cents, not dollars.

import { normalizeRepair } from "./normalize.js";
import { nearest, ordered, taxCents } from "./quote-checks.js";
import {
  FLORIDA_ESTIMATE_OVER_CENTS,
  type StateRules,
  tableRules,
  type VehicleCondition,
} from "./rules.js";
import type { Finding, FindingCode, MoneyField, RepairReading, Severity } from "./types.js";

export interface RepairCheckOptions {
  /** The shop's state, two letters. */
  shopState: string;
  /** The car's condition, when known from outside the page; else the page's own. */
  condition?: VehicleCondition | undefined;
  asOf: Date;
}

/** The rounding one multiplied line may carry: a cent. */
export const REPAIR_LINE_CENTS = 1;
/** The rounding a tax line may carry against its rate: two cents. */
export const REPAIR_TAX_CENTS = 2;

const isRead = (field: MoneyField): boolean => field.state === "read" && field.amountCents !== null;

const cents = (field: MoneyField): number => field.amountCents ?? 0;

function finding(
  code: FindingCode,
  severity: Severity,
  figures: Record<string, number>,
  words: Record<string, string> = {},
  source: Finding["source"] = null,
): Finding {
  return { code, severity, figures, words, source };
}

/** A sum of lines, or null when any is unreadable. A line not on the page adds nothing. */
function sumOf(lines: readonly MoneyField[]): number | null {
  let total = 0;
  for (const line of lines) {
    if (line.state === "unreadable") {
      return null;
    }
    if (isRead(line)) {
      total += cents(line);
    }
  }
  return total;
}

/** A quantity in thousandths times a price in cents, rounded to the cent half up (away from 0). */
function times(milli: number, unitCents: number): number {
  const product = milli * unitCents;
  const sign = product < 0 ? -1 : 1;
  return sign * Math.floor((Math.abs(product) + 500) / 1000);
}

function multiplyChecks(reading: RepairReading): Finding[] {
  const found: Finding[] = [];
  for (const part of reading.parts) {
    const { quantity, unitPrice, lineTotal } = part;
    if (quantity.state !== "read" || quantity.milli === null) continue;
    if (!isRead(unitPrice) || !isRead(lineTotal)) continue;
    const product = times(quantity.milli, cents(unitPrice));
    if (Math.abs(product - cents(lineTotal)) > REPAIR_LINE_CENTS) {
      const words: Record<string, string> = { line: "part" };
      if (part.description.value !== null) words.label = part.description.value;
      found.push(
        finding(
          "line_does_not_multiply",
          "check",
          {
            quantityMilli: quantity.milli,
            unitCents: cents(unitPrice),
            productCents: product,
            lineCents: cents(lineTotal),
          },
          words,
        ),
      );
    }
  }
  for (const line of reading.labour) {
    const { hours, rate, lineTotal } = line;
    if (hours.state !== "read" || hours.milli === null) continue;
    if (!isRead(rate) || !isRead(lineTotal)) continue;
    const product = times(hours.milli, cents(rate));
    if (Math.abs(product - cents(lineTotal)) > REPAIR_LINE_CENTS) {
      const words: Record<string, string> = { line: "labour" };
      if (line.description.value !== null) words.label = line.description.value;
      found.push(
        finding(
          "line_does_not_multiply",
          "check",
          {
            quantityMilli: hours.milli,
            unitCents: cents(rate),
            productCents: product,
            lineCents: cents(lineTotal),
          },
          words,
        ),
      );
    }
  }
  return found;
}

/** A fee line's amount, a discount always taken off whichever way it is printed. */
const feeCents = (line: RepairReading["fees"][number]) =>
  line.category === "discount" ? -Math.abs(cents(line)) : cents(line);

function sumChecks(reading: RepairReading): Finding[] {
  if (!reading.wholeDocument) {
    return [];
  }
  const found: Finding[] = [];
  const partLines = sumOf(reading.parts.map((part) => part.lineTotal));
  const labourLines = sumOf(reading.labour.map((line) => line.lineTotal));

  const subtotalCheck = (part: "parts" | "labour", lines: number | null, printed: MoneyField) => {
    const count = part === "parts" ? reading.parts.length : reading.labour.length;
    if (lines === null || !isRead(printed) || count === 0) return;
    if (Math.abs(lines - cents(printed)) > REPAIR_LINE_CENTS * count) {
      found.push(
        finding(
          "lines_do_not_add_up",
          "check",
          {
            printedCents: cents(printed),
            linesCents: lines,
            differenceCents: cents(printed) - lines,
          },
          { part },
        ),
      );
    }
  };
  subtotalCheck("parts", partLines, reading.partsSubtotal);
  subtotalCheck("labour", labourLines, reading.labourSubtotal);

  // The printed subtotals stand for their lines where they are read; else the lines' own sums.
  const parts = isRead(reading.partsSubtotal) ? cents(reading.partsSubtotal) : partLines;
  const labour = isRead(reading.labourSubtotal) ? cents(reading.labourSubtotal) : labourLines;
  if (
    parts === null ||
    labour === null ||
    reading.partsSubtotal.state === "unreadable" ||
    reading.labourSubtotal.state === "unreadable" ||
    reading.fees.some((line) => line.state === "unreadable")
  ) {
    return found;
  }
  const fees = reading.fees.filter(isRead).reduce((total, line) => total + feeCents(line), 0);
  const count =
    reading.parts.length + reading.labour.length + reading.fees.filter(isRead).length + 2;
  const tolerance = REPAIR_LINE_CENTS * count;

  if (isRead(reading.subtotal)) {
    const printed = cents(reading.subtotal);
    const { closest, agrees } = nearest(
      printed,
      [parts + labour + fees, parts + labour],
      tolerance,
    );
    if (!agrees) {
      found.push(
        finding(
          "lines_do_not_add_up",
          "check",
          { printedCents: printed, linesCents: closest, differenceCents: printed - closest },
          { part: "whole" },
        ),
      );
    }
  }

  const taxes = sumOf(reading.taxes);
  if (isRead(reading.total) && taxes !== null && reading.subtotal.state !== "unreadable") {
    const candidates = [parts + labour + fees + taxes];
    if (isRead(reading.subtotal)) {
      // A subtotal of parts and labour alone has the fees still to come after it.
      const beforeFees = Math.abs(cents(reading.subtotal) - (parts + labour)) <= tolerance;
      candidates.push(cents(reading.subtotal) + (beforeFees ? fees : 0) + taxes);
    }
    const printed = cents(reading.total);
    const { closest, agrees } = nearest(
      printed,
      candidates,
      tolerance + REPAIR_LINE_CENTS * reading.taxes.length,
    );
    if (!agrees) {
      found.push(
        finding("total_does_not_add_up", "check", {
          printedCents: printed,
          linesCents: closest,
          differenceCents: printed - closest,
        }),
      );
    }
  }
  return found;
}

function shopFeeChecks(
  reading: RepairReading,
  options: RepairCheckOptions,
  rules: StateRules,
): Finding[] {
  const supplies = reading.fees.filter((line) => line.category === "shop_supplies");
  const environmental = reading.fees.filter((line) => line.category === "environmental");
  const found: Finding[] = [];
  const anyRead = [...supplies, ...environmental].some(isRead);
  const bill = isRead(reading.total)
    ? cents(reading.total)
    : isRead(reading.subtotal)
      ? cents(reading.subtotal)
      : null;
  // The statement belongs on a written estimate, which the law asks for over $150; an invoice
  // or a smaller job need not carry it.
  if (
    options.shopState.trim().toUpperCase() === "FL" &&
    reading.documentType === "repair_estimate" &&
    bill !== null &&
    bill > FLORIDA_ESTIMATE_OVER_CENTS &&
    anyRead &&
    reading.wholeDocument &&
    !reading.floridaFeeStatementPrinted
  ) {
    found.push(
      finding("florida_fee_statement_missing", "check", {}, {}, rules.floridaRepairFeeStatement()),
    );
  }
  const suppliesCents = sumOf(supplies);
  const environmentalCents = sumOf(environmental);
  if (suppliesCents === null || environmentalCents === null || !anyRead) {
    return found;
  }
  const together = suppliesCents + environmentalCents;
  if (together <= 0) {
    return found;
  }
  const figures: Record<string, number> = { togetherCents: together };
  if (supplies.some(isRead)) figures.suppliesCents = suppliesCents;
  if (environmental.some(isRead)) figures.environmentalCents = environmentalCents;
  if (bill !== null && bill > 0) {
    figures.billCents = bill;
    figures.shareBp = Math.round((together * 10_000) / bill);
  }
  found.push(finding("shop_fees_share", "note", figures));
  return found;
}

/**
 * Whether the tax lines show labour taxed. A tax line is placed only by its own printed rate: its
 * amount is matched against that rate on bases with labour (parts and labour, with and without
 * the fees) and without it (parts, with and without the fees). Only a line that matches a base
 * with labour and none without it shows labour taxed, and that line, its rate and the base it
 * matched are returned; anything else, or any tax line unreadable, places nothing.
 */
function labourTaxed(
  reading: RepairReading,
): { taxCents: number; rateBp: number; baseCents: number } | null {
  if (reading.taxes.some((line) => line.state === "unreadable")) {
    return null;
  }
  const parts = isRead(reading.partsSubtotal)
    ? cents(reading.partsSubtotal)
    : sumOf(reading.parts.map((part) => part.lineTotal));
  const labour = isRead(reading.labourSubtotal)
    ? cents(reading.labourSubtotal)
    : sumOf(reading.labour.map((line) => line.lineTotal));
  const fees = reading.fees.some((line) => line.state === "unreadable")
    ? null
    : reading.fees.filter(isRead).reduce((total, line) => total + feeCents(line), 0);
  if (parts === null || labour === null || fees === null || labour <= 0) {
    return null;
  }
  const withLabour = [parts + labour, parts + labour + fees];
  const without = [parts, parts + fees];
  for (const line of reading.taxes) {
    const rate = line.rate.basisPoints;
    if (!isRead(line) || line.rate.state !== "read" || rate === null || rate <= 0) continue;
    const matches = (base: number) =>
      Math.abs(taxCents(base, rate) - cents(line)) <= REPAIR_TAX_CENTS;
    const base = withLabour.find(matches);
    if (base !== undefined && !without.some(matches)) {
      return { taxCents: cents(line), rateBp: rate, baseCents: base };
    }
  }
  return null;
}

function repairTaxChecks(
  reading: RepairReading,
  options: RepairCheckOptions,
  rules: StateRules,
): Finding[] {
  const condition = options.condition ?? reading.vehicle.condition;
  const rule = rules.repairLabourTax(options.shopState, condition);
  const matched = labourTaxed(reading);
  if (rule === undefined || matched === null) {
    return [];
  }
  if (rule.kind === "labour_exempt") {
    return [
      finding(
        "labour_taxed_where_exempt",
        "check",
        { ...matched },
        { state: rule.name, why: rule.why },
        rule.source,
      ),
    ];
  }
  if (rule.when === "parts_supplied") {
    const parts = sumOf(reading.parts.map((part) => part.lineTotal));
    if (parts === null || parts <= 0) {
      return [];
    }
  }
  return [
    finding(
      "whole_bill_taxed_as_expected",
      "note",
      {},
      { state: rule.name, when: rule.when },
      rule.source,
    ),
  ];
}

function labourRates(reading: RepairReading): Finding[] {
  const rates = new Set<number>();
  for (const line of reading.labour) {
    if (isRead(line.rate) && cents(line.rate) > 0) {
      rates.add(cents(line.rate));
    }
  }
  return [...rates].map((rate) => finding("labour_rate", "note", { rateCents: rate }));
}

function unreadableFields(reading: RepairReading): Finding[] {
  const fields: string[] = [];
  const money = (field: MoneyField) => field.state === "unreadable";
  if (
    reading.parts.some(
      (part) =>
        part.quantity.state === "unreadable" || money(part.unitPrice) || money(part.lineTotal),
    )
  ) {
    fields.push("parts");
  }
  if (
    reading.labour.some(
      (line) => line.hours.state === "unreadable" || money(line.rate) || money(line.lineTotal),
    )
  ) {
    fields.push("labour");
  }
  if (reading.fees.some(money)) fields.push("fees");
  if (money(reading.partsSubtotal) || money(reading.labourSubtotal) || money(reading.subtotal)) {
    fields.push("subtotal");
  }
  if (reading.taxes.some((line) => money(line) || line.rate.state === "unreadable")) {
    fields.push("taxes");
  }
  if (money(reading.total)) fields.push("total");
  if (fields.length === 0) {
    return [];
  }
  return [
    finding("fields_unreadable", "note", { count: fields.length }, { fields: fields.join(",") }),
  ];
}

/**
 * Every finding code makes of a repair estimate or invoice, checks first. The reading is
 * normalized first (normalize.ts).
 */
export function checkRepair(
  raw: RepairReading,
  options: RepairCheckOptions,
  rules: StateRules = tableRules,
): Finding[] {
  const reading = normalizeRepair(raw);
  return ordered([
    ...multiplyChecks(reading),
    ...sumChecks(reading),
    ...repairTaxChecks(reading, options, rules),
    ...shopFeeChecks(reading, options, rules),
    ...labourRates(reading),
    ...unreadableFields(reading),
  ]);
}
