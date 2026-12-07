// Makes a reading safe before any check uses it (docs/check.md). The model returns each figure
// twice, as printed and as parsed; code parses the printed text itself, with a strict parser of
// its own, and keeps the model's amount only when the two agree. A figure the parser refuses, or
// that disagrees, becomes unreadable: a check then leaves it out rather than work on a guess.
// Labels and texts are cleaned of control and direction characters, so that nothing read from a
// page can change how the result is shown, and cut to the schema's lengths.
//
// Plain functions: no database, no model, no network.

import {
  type CarQuoteReading,
  LABEL_MAX,
  type MoneyField,
  type NumberField,
  PRINTED_MAX,
  type RateField,
  type RepairReading,
  type TextField,
} from "./types.js";

/** The largest amount a check believes, either way: ten million dollars, in cents. */
export const AMOUNT_MAX_CENTS = 1_000_000_000;
/** The largest number that is not money a check believes, in thousandths: a million. */
export const NUMBER_MAX_MILLI = 1_000_000_000;
/** The largest rate a check believes, in basis points: 100%. */
export const RATE_MAX_BP = 10_000;
/** The characters of a VIN kept: the make, model and year part. The serial is dropped. */
export const VIN_KEPT = 11;

// C0 and C1 controls, zero-width and direction marks, and the byte-order mark: none is ever part
// of a figure's label, and the direction marks can make a label read backwards on a page.
// Tested by code point and not by a pattern: the formatter rewrites escapes in a pattern into the
// characters themselves, which would put invisible characters in this file.
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x0, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
];

const unsafe = (point: number): boolean =>
  UNSAFE_RANGES.some(([low, high]) => point >= low && point <= high);

const withoutUnsafe = (text: string): string =>
  Array.from(text, (character) => (unsafe(character.codePointAt(0) ?? 0) ? " " : character)).join(
    "",
  );

/**
 * A text from the page made safe to keep and show: unsafe characters taken out, each run of
 * white space made one space, trimmed, and cut to `max` characters (whole code points, so a cut
 * never leaves half a character). Null when nothing is left.
 */
export function cleanText(text: string | null | undefined, max: number = LABEL_MAX): string | null {
  if (typeof text !== "string") {
    return null;
  }
  const cleaned = withoutUnsafe(text).replace(/\s+/g, " ").trim();
  if (cleaned === "") {
    return null;
  }
  const points = Array.from(cleaned);
  return points.length > max ? points.slice(0, max).join("").trimEnd() : cleaned;
}

// What can be a person's details inside a label: a phone or account number (seven digits or
// more, once spaces, dashes, dots, slashes and brackets between them are taken out), an email
// address, or a whole VIN (17 letters and digits, with no I, O or Q, and at least one digit).
const LONG_NUMBER = /\d{7,}/;
const VIN_SHAPE = /^[A-HJ-NPR-Z0-9]{17}$/;

const holdsVin = (text: string): boolean =>
  text
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .some((token) => VIN_SHAPE.test(token) && /\d/.test(token));

/**
 * A label or short text that may be kept: cleanText's, or null when it holds what can be a
 * person's details (LONG_NUMBER, an "@", or a token of VIN_SHAPE). A label is kept only to name a line;
 * one that might carry a phone, an email or a car's whole VIN is not worth that risk.
 */
export function keptLabel(text: string | null | undefined, max: number = LABEL_MAX): string | null {
  const cleaned = cleanText(text, max);
  if (cleaned === null) {
    return null;
  }
  const digitsJoined = cleaned.replace(/(?<=\d)[\s().\-/]+(?=\d)/g, "");
  if (LONG_NUMBER.test(digitsJoined) || cleaned.includes("@")) {
    return null;
  }
  return holdsVin(cleaned) ? null : cleaned;
}

// Digits with commas only in whole groups of three ("1,299" or "1299", never "12,99"), then an
// optional fraction of exactly two digits. One decimal digit, three, or a comma as the decimal
// mark ("1.299,00") is refused: each has a second reading.
const MONEY_DIGITS = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?$/;

/** Printed words that mean nothing is charged. */
const NO_CHARGE = new Set(["n/c", "nc", "no charge", "free"]);

/**
 * An amount as printed, parsed into whole cents, or null when it is not one plain reading. Takes
 * "$1,299.00", "1299", "$ 1,299" and "0.00"; a credit as "(500.00)", "-500.00", "-$500.00",
 * "$-500.00", "500.00-" or "500.00 CR"; and "N/C", "no charge" or "free" as zero. Refuses
 * anything else: two signs, a sign inside parentheses, a currency other than dollars, digits
 * split by spaces, an amount above AMOUNT_MAX_CENTS.
 */
export function parseMoney(printed: string): number | null {
  let text = printed.trim();
  if (NO_CHARGE.has(text.toLowerCase())) {
    return 0;
  }
  let credit = false;
  const mark = () => {
    if (credit) {
      return false;
    }
    credit = true;
    return true;
  };
  if (text.startsWith("(") && text.endsWith(")")) {
    mark();
    text = text.slice(1, -1).trim();
  }
  if (/\s?CR$/i.test(text)) {
    if (!mark()) {
      return null;
    }
    text = text.replace(/\s?CR$/i, "").trim();
  }
  if (text.endsWith("-")) {
    if (!mark()) {
      return null;
    }
    text = text.slice(0, -1).trim();
  }
  if (text.startsWith("-")) {
    if (!mark()) {
      return null;
    }
    text = text.slice(1).trim();
  }
  if (text.startsWith("$")) {
    text = text.slice(1).trim();
  }
  if (text.startsWith("-")) {
    if (!mark()) {
      return null;
    }
    text = text.slice(1);
  }
  if (!MONEY_DIGITS.test(text)) {
    return null;
  }
  const [whole = "", fraction = "00"] = text.replace(/,/g, "").split(".");
  const cents = Number(whole) * 100 + Number(fraction);
  if (!Number.isSafeInteger(cents) || cents > AMOUNT_MAX_CENTS) {
    return null;
  }
  return credit && cents !== 0 ? -cents : 0 + cents;
}

// A plain number: digits with commas only in whole groups of three, an optional fraction of up
// to three digits, and a minus sign only in front (a returned core is printed "-1").
const NUMBER_TEXT = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,3})?$/;

/** A number as printed, in thousandths, or null. "1.5" is 1500 and "4" is 4000. */
export function parseNumber(printed: string): number | null {
  const text = printed.trim();
  if (!NUMBER_TEXT.test(text)) {
    return null;
  }
  const negative = text.startsWith("-");
  const [whole = "", fraction = ""] = text.replace(/[-,]/g, "").split(".");
  const milli = Number(whole) * 1000 + Number(fraction.padEnd(3, "0"));
  if (!Number.isSafeInteger(milli) || milli > NUMBER_MAX_MILLI) {
    return null;
  }
  return negative && milli !== 0 ? -milli : milli;
}

// A rate: digits with an optional fraction of up to four digits, then an optional percent sign.
// Basis points then carry at most two decimals (6.9375% is 693.75).
const RATE_TEXT = /^(\d{1,3})(?:\.(\d{1,4}))?\s?%?$/;

/** A rate as printed ("6.9%", "6.900 %", "6.9"), in basis points, or null. */
export function parseRate(printed: string): number | null {
  const match = RATE_TEXT.exec(printed.trim());
  if (match === null) {
    return null;
  }
  const whole = Number(match[1]);
  const fraction = (match[2] ?? "").padEnd(4, "0");
  // In hundredths of a basis point, whole numbers throughout, then one division.
  const hundredths = whole * 10_000 + Number(fraction);
  if (hundredths > RATE_MAX_BP * 100) {
    return null;
  }
  return hundredths / 100;
}

const unreadable = <F extends { state: string }>(field: F, keep: Partial<F>): F => ({
  ...field,
  ...keep,
  state: "unreadable",
});

/**
 * An amount made consistent. Read only when the printed text parses, by parseMoney, to exactly
 * the model's amount; any other read field becomes unreadable with no amount. A field that is not
 * read carries neither an amount nor its printed text, so text that was refused is never kept.
 */
export function normalizeMoney(field: MoneyField): MoneyField {
  const label = keptLabel(field.label);
  const printed = cleanText(field.printed, PRINTED_MAX);
  if (field.state === "not_on_document") {
    return { ...field, label, printed: null, amountCents: null };
  }
  if (field.state === "read" && printed !== null) {
    const parsed = parseMoney(printed);
    if (
      parsed !== null &&
      Number.isSafeInteger(field.amountCents) &&
      parsed === field.amountCents &&
      Math.abs(parsed) <= AMOUNT_MAX_CENTS
    ) {
      return { ...field, label, printed, amountCents: parsed };
    }
  }
  return unreadable(field, { label, printed: null, amountCents: null });
}

/** A number made consistent, by the same rule as normalizeMoney, with parseNumber. */
export function normalizeNumber(field: NumberField): NumberField {
  const printed = cleanText(field.printed, PRINTED_MAX);
  if (field.state === "not_on_document") {
    return { ...field, printed: null, milli: null };
  }
  if (field.state === "read" && printed !== null) {
    const parsed = parseNumber(printed);
    if (parsed !== null && Number.isSafeInteger(field.milli) && parsed === field.milli) {
      return { ...field, printed, milli: parsed };
    }
  }
  return unreadable(field, { printed: null, milli: null });
}

/** A rate made consistent, by the same rule, with parseRate. */
export function normalizeRate(field: RateField): RateField {
  const printed = cleanText(field.printed, PRINTED_MAX);
  if (field.state === "not_on_document") {
    return { ...field, printed: null, basisPoints: null };
  }
  if (field.state === "read" && printed !== null) {
    const parsed = parseRate(printed);
    if (
      parsed !== null &&
      typeof field.basisPoints === "number" &&
      Number.isFinite(field.basisPoints) &&
      Math.abs(parsed - field.basisPoints) < 1e-9
    ) {
      return { ...field, printed, basisPoints: parsed };
    }
  }
  return unreadable(field, { printed: null, basisPoints: null });
}

/** A short text made safe. A read field with nothing left after cleaning is unreadable. */
export function normalizeText(field: TextField): TextField {
  const value = keptLabel(field.value);
  if (field.state === "not_on_document") {
    return { ...field, value: null };
  }
  if (field.state === "read" && value !== null) {
    return { ...field, value };
  }
  return { ...field, state: "unreadable", value: null };
}

/**
 * The VIN, cut to its first VIN_KEPT characters (the lead's decision: the last six, the car's
 * serial, are never kept), upper-cased, with anything but letters and digits taken out.
 */
export function normalizeVin(field: TextField): TextField {
  // Not normalizeText: keptLabel refuses a whole VIN, and here it is cut instead.
  const value = cleanText(field.value);
  if (field.state !== "read" || value === null) {
    return { ...field, state: field.state === "read" ? "unreadable" : field.state, value: null };
  }
  const text = { ...field, value };
  const kept = text.value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, VIN_KEPT);
  return kept === "" ? { ...text, state: "unreadable", value: null } : { ...text, value: kept };
}

const business = (b: CarQuoteReading["dealer"]): CarQuoteReading["dealer"] => {
  const state = normalizeText(b.state);
  // A state is kept only as two letters, upper-cased: it picks a table, so nothing else will do.
  const code = state.value?.toUpperCase() ?? null;
  return {
    name: normalizeText(b.name),
    city: normalizeText(b.city),
    state:
      state.state === "read" && code !== null && /^[A-Z]{2}$/.test(code)
        ? { ...state, value: code }
        : state.state === "read"
          ? { ...state, state: "unreadable", value: null }
          : state,
  };
};

const vehicle = (v: CarQuoteReading["vehicle"]): CarQuoteReading["vehicle"] => ({
  year: normalizeText(v.year),
  make: normalizeText(v.make),
  model: normalizeText(v.model),
  trim: normalizeText(v.trim),
  condition: v.condition,
  vin: normalizeVin(v.vin),
  odometer: normalizeNumber(v.odometer),
});

const moneyLine = <L extends MoneyField>(line: L): L => ({ ...line, ...normalizeMoney(line) });

const governmentLine = (
  line: CarQuoteReading["government"][number],
): CarQuoteReading["government"][number] => ({
  ...moneyLine(line),
  rate: normalizeRate(line.rate),
});

/** A car quote's reading made safe and consistent: every field by the rules above. */
export function normalizeCarQuote(reading: CarQuoteReading): CarQuoteReading {
  return {
    ...reading,
    dealer: business(reading.dealer),
    vehicle: vehicle(reading.vehicle),
    price: reading.price.map(moneyLine),
    fees: reading.fees.map(moneyLine),
    addOns: reading.addOns.map(moneyLine),
    tradeIn: {
      allowance: normalizeMoney(reading.tradeIn.allowance),
      payoff: normalizeMoney(reading.tradeIn.payoff),
      net: normalizeMoney(reading.tradeIn.net),
    },
    government: reading.government.map(governmentLine),
    subtotal: normalizeMoney(reading.subtotal),
    total: normalizeMoney(reading.total),
    balanceDue: normalizeMoney(reading.balanceDue),
    finance: {
      downPayment: normalizeMoney(reading.finance.downPayment),
      amountFinanced: normalizeMoney(reading.finance.amountFinanced),
      apr: normalizeRate(reading.finance.apr),
      termMonths: normalizeNumber(reading.finance.termMonths),
      monthlyPayment: normalizeMoney(reading.finance.monthlyPayment),
      financeCharge: normalizeMoney(reading.finance.financeCharge),
      totalOfPayments: normalizeMoney(reading.finance.totalOfPayments),
    },
  };
}

/** A repair estimate's or invoice's reading made safe and consistent. */
export function normalizeRepair(reading: RepairReading): RepairReading {
  return {
    ...reading,
    shop: business(reading.shop),
    vehicle: vehicle(reading.vehicle),
    parts: reading.parts.map((part) => ({
      description: normalizeText(part.description),
      quantity: normalizeNumber(part.quantity),
      unitPrice: normalizeMoney(part.unitPrice),
      lineTotal: normalizeMoney(part.lineTotal),
    })),
    labour: reading.labour.map((line) => ({
      description: normalizeText(line.description),
      hours: normalizeNumber(line.hours),
      rate: normalizeMoney(line.rate),
      lineTotal: normalizeMoney(line.lineTotal),
    })),
    fees: reading.fees.map(moneyLine),
    partsSubtotal: normalizeMoney(reading.partsSubtotal),
    labourSubtotal: normalizeMoney(reading.labourSubtotal),
    subtotal: normalizeMoney(reading.subtotal),
    taxes: reading.taxes.map(governmentLine),
    total: normalizeMoney(reading.total),
    amountPaid: normalizeMoney(reading.amountPaid),
    balanceDue: normalizeMoney(reading.balanceDue),
  };
}
