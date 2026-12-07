// A figure read from a dealer's web page is kept only when its printed text is on that page.
//
// The model reads the page's words and answers with each figure's printed text and its value;
// code already keeps a value only where the two agree (normalize.ts). For a link, code also has
// the words the model was given, so it can ask one thing more: are those printed characters
// really on the page? A page that talks the reader into a figure it does not print is caught
// here. A photo has no such text, so this applies to links alone (docs/check.md, known limits).

import type { Reading } from "./types.js";

/** Lower case, with every run of space made one space, for comparing printed text. */
function folded(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

const VALUE_KEYS = ["amountCents", "milli", "basisPoints", "value"] as const;

function isReadField(node: Record<string, unknown>): boolean {
  return node.state === "read" && typeof node.printed === "string";
}

/** Marks unreadable, in place, every read field whose printed text the page does not hold. */
function sweep(node: unknown, page: string): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      sweep(item, page);
    }
    return;
  }
  if (node === null || typeof node !== "object") {
    return;
  }
  const record = node as Record<string, unknown>;
  if (isReadField(record)) {
    const printed = folded(record.printed as string);
    if (printed === "" || !page.includes(printed)) {
      record.state = "unreadable";
      record.printed = null;
      for (const key of VALUE_KEYS) {
        if (key in record) {
          record[key] = null;
        }
      }
    }
    return;
  }
  for (const value of Object.values(record)) {
    sweep(value, page);
  }
}

/** The reading with every figure the page's own words do not print marked unreadable. */
export function onlyPrintedOnPage(reading: Reading, pageText: string): Reading {
  const copy = structuredClone(reading);
  sweep(copy, folded(pageText));
  return copy;
}
