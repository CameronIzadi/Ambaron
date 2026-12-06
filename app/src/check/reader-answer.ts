// What a model answers when it reads a document, and how code turns that answer into a Reading.
// The answer is one object whose first keys say what the document is and whose two branches hold
// a car quote's or a repair's lines, the other null: OpenAI's strict subset wants an object at the
// root, never a union (Structured Outputs guide, read 2026-12-06).
//
// Code, not the model, keeps a reading honest. An amount said to be read must be printed, and its
// printed text must parse to the same cents, or it is taken as unreadable: the printed value
// beside its parsed one is Textract's and Azure's pattern, used here as a cross-check
// (output/research/check-document-reading.md). A field that is not read holds no number. Nothing
// is ever filled in or repaired: a disagreement only ever lowers a field to unreadable.

import { z } from "zod";
import {
  carQuoteReading,
  DOCUMENT_TYPES,
  kindOf,
  LABEL_MAX,
  type MoneyField,
  type NumberField,
  PAGES_MAX,
  PRINTED_MAX,
  type RateField,
  type Reading,
  repairReading,
  type TextField,
} from "./types.js";

export const LEGIBILITY = ["clear", "partly_readable", "unreadable"] as const;

/** The facts of the whole document the answer gives first. pagesReceived is code's own count. */
const omitted = {
  documentType: true,
  pagesReceived: true,
  legibility: true,
  wholeDocument: true,
  textAddressedToReader: true,
} as const;

export const carQuoteLines = carQuoteReading.omit(omitted);
export const repairLines = repairReading.omit(omitted);

/** The model's answer, in the order its keys are written: what the document is, then its lines. */
export const readerAnswer = z.object({
  documentType: z.enum(DOCUMENT_TYPES),
  legibility: z.enum(LEGIBILITY),
  wholeDocument: z.boolean(),
  textAddressedToReader: z.boolean(),
  carQuote: carQuoteLines.nullable(),
  repair: repairLines.nullable(),
});
export type ReaderAnswer = z.infer<typeof readerAnswer>;

/** The longest each kept string may be, by its key. Strict mode cannot bound a string's length. */
const STRING_MAX: Readonly<Record<string, number>> = {
  printed: PRINTED_MAX,
  label: LABEL_MAX,
  value: LABEL_MAX,
};

/**
 * Control and format characters (bidi marks, zero-width joins) and line or paragraph separators
 * become spaces, runs of space one space, and the ends are trimmed, so a label shows as one plain
 * line and cannot reorder what is printed around it.
 */
function plainLine(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The answer as parsed JSON, made fit for the schema before it is checked: each kept string made
 * one plain line and cut to its longest (empty becomes null), and a page number that names no page
 * given becomes null. Strict mode cannot say either, and a long label or a stray page number
 * should not throw away a whole reading. Nothing else is touched.
 */
export function tidyAnswer(value: unknown, pagesReceived: number, key = ""): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => tidyAnswer(item, pagesReceived));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, inner]) => [name, tidyAnswer(inner, pagesReceived, name)]),
    );
  }
  if (typeof value === "string" && Object.hasOwn(STRING_MAX, key)) {
    const line = plainLine(value).slice(0, STRING_MAX[key]).trim();
    return line === "" ? null : line;
  }
  if (key === "page" && typeof value === "number") {
    const pages = Math.min(pagesReceived, PAGES_MAX);
    return Number.isInteger(value) && value >= 1 && value <= pages ? value : null;
  }
  return value;
}

/**
 * The one number in a printed value, as a sign, whole part and fraction, or undefined when there
 * is not exactly one. Thousands commas must group by three. "(500.00)", "-500", "500.00-" and
 * "500.00 CR" are negative.
 */
function printedNumber(
  printed: string,
): { negative: boolean; whole: string; fraction: string } | undefined {
  const numbers = printed.match(/\d[\d,]*(?:\.\d+)?|\.\d+/g);
  if (numbers?.length !== 1) {
    return undefined;
  }
  const [token] = numbers as [string];
  if (token.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(token)) {
    return undefined;
  }
  const [whole = "", fraction = ""] = token.replaceAll(",", "").split(".");
  const negative = /\(.*\)|-|\u2212/.test(printed) || /\bCR\b/i.test(printed);
  return { negative, whole: whole === "" ? "0" : whole, fraction };
}

/** A printed amount in whole cents, or undefined when it is not one plain amount. */
export function printedCents(printed: string): number | undefined {
  const number = printedNumber(printed);
  if (!number || number.fraction.length > 2) {
    return undefined;
  }
  const cents = Number(number.whole) * 100 + Number(number.fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) {
    return undefined;
  }
  return number.negative && cents !== 0 ? -cents : cents;
}

/** A printed count or measure in thousandths, or undefined when it is not one plain number. */
export function printedMilli(printed: string): number | undefined {
  const number = printedNumber(printed);
  if (!number || number.fraction.length > 3) {
    return undefined;
  }
  const milli = Number(number.whole) * 1000 + Number(number.fraction.padEnd(3, "0"));
  if (!Number.isSafeInteger(milli)) {
    return undefined;
  }
  return number.negative && milli !== 0 ? -milli : milli;
}

/**
 * The basis points a printed rate can stand for: the number as a percent, and, when no percent
 * sign is printed and the number is below 1, the same number as a fraction (".07" for 7%).
 */
export function printedBasisPoints(printed: string): number[] {
  const number = printedNumber(printed);
  if (!number || number.negative || number.fraction.length > 6) {
    return [];
  }
  const read = Number(`${number.whole}.${number.fraction || "0"}`);
  const candidates = [Math.round(read * 100 * 1e6) / 1e6];
  if (!printed.includes("%") && read < 1) {
    candidates.push(Math.round(read * 10_000 * 1e6) / 1e6);
  }
  return candidates;
}

function unreadable<F extends { state: string }>(field: F, cleared: Partial<F>): F {
  return { ...field, ...cleared, state: "unreadable" };
}

export function settleMoney(field: MoneyField): MoneyField {
  if (field.state === "read") {
    const parsed = field.printed === null ? undefined : printedCents(field.printed);
    if (field.amountCents === null || parsed !== field.amountCents) {
      return unreadable(field, { amountCents: null });
    }
    return field;
  }
  return field.state === "not_on_document"
    ? { ...field, printed: null, amountCents: null }
    : { ...field, amountCents: null };
}

export function settleNumber(field: NumberField): NumberField {
  if (field.state === "read") {
    const parsed = field.printed === null ? undefined : printedMilli(field.printed);
    if (field.milli === null || parsed !== field.milli) {
      return unreadable(field, { milli: null });
    }
    return field;
  }
  return field.state === "not_on_document"
    ? { ...field, printed: null, milli: null }
    : { ...field, milli: null };
}

export function settleRate(field: RateField): RateField {
  if (field.state === "read") {
    const points = field.basisPoints;
    const candidates = field.printed === null ? [] : printedBasisPoints(field.printed);
    if (points === null || !candidates.some((candidate) => Math.abs(candidate - points) < 1e-6)) {
      return unreadable(field, { basisPoints: null });
    }
    return field;
  }
  return field.state === "not_on_document"
    ? { ...field, printed: null, basisPoints: null }
    : { ...field, basisPoints: null };
}

export function settleText(field: TextField): TextField {
  if (field.state === "read") {
    return field.value === null ? unreadable(field, {}) : field;
  }
  return { ...field, value: null };
}

/**
 * Every field of a reading settled by its kind, which is told by its keys: every field has a
 * state, and its number's key names its kind. Lines and their categories are kept as they came.
 */
function settleAll(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(settleAll);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const settled = Object.fromEntries(
    Object.entries(record).map(([name, inner]) => [name, settleAll(inner)]),
  );
  if (!("state" in record)) {
    return settled;
  }
  if ("amountCents" in record) {
    return settleMoney(settled as MoneyField);
  }
  if ("milli" in record) {
    return settleNumber(settled as NumberField);
  }
  if ("basisPoints" in record) {
    return settleRate(settled as RateField);
  }
  if ("value" in record) {
    return settleText(settled as TextField);
  }
  return settled;
}

/**
 * The Reading an answer stands for, or undefined when it stands for none: a car document with no
 * car lines, a repair with no repair lines, or a result the schema refuses after settling. The
 * branch the document type does not use is dropped, whatever it holds.
 */
export function readingFromAnswer(
  answer: ReaderAnswer,
  pagesReceived: number,
): Reading | undefined {
  const facts = {
    documentType: answer.documentType,
    pagesReceived,
    legibility: answer.legibility,
    wholeDocument: answer.wholeDocument,
    textAddressedToReader: answer.textAddressedToReader,
  };
  const kind = kindOf(answer.documentType);
  if (kind === null) {
    return { kind: "none", documentType: answer.documentType, legibility: answer.legibility };
  }
  if (kind === "car_quote") {
    if (answer.carQuote === null) {
      return undefined;
    }
    const checked = carQuoteReading.safeParse({
      ...facts,
      ...(settleAll(answer.carQuote) as object),
    });
    return checked.success ? { kind, reading: checked.data } : undefined;
  }
  if (answer.repair === null) {
    return undefined;
  }
  const checked = repairReading.safeParse({ ...facts, ...(settleAll(answer.repair) as object) });
  return checked.success ? { kind, reading: checked.data } : undefined;
}

/**
 * A model's output text as a Reading: parsed, tidied, checked against the answer's schema and
 * settled. Undefined for anything that is not one.
 */
export function readingFromText(text: string, pagesReceived: number): Reading | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const answer = readerAnswer.safeParse(tidyAnswer(parsed, pagesReceived));
  return answer.success ? readingFromAnswer(answer.data, pagesReceived) : undefined;
}
