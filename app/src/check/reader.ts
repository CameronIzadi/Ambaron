// The seam between the free check and whatever reads a customer's document (docs/check.md). A
// reader takes the pages of one document, or the visible text of one dealer page, and answers
// with a Reading or with why it has none. Nothing here tries again: a failed read reports its
// cause, and the visitor's own retry is the only retry.

import { type CheckKind, PAGES_MAX, type Reading } from "./types.js";

export const PAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PageType = (typeof PAGE_TYPES)[number];

/** One photograph or scan of one page, as the site holds it after converting HEIC. */
export interface PageImage {
  bytes: Uint8Array;
  type: PageType;
}

/**
 * One to PAGES_MAX pages of ONE document, in order, or a dealer page's visible text and its
 * address. The caller caps the text's length and the pictures' sizes.
 */
export type ReaderInput = { pages: readonly PageImage[] } | { pageText: string; url: string };

export interface ReadOptions {
  /** What the visitor said the document is. The model is told the pages decide. */
  kindHint?: CheckKind;
  signal?: AbortSignal;
}

/** Tokens and what they cost. Micro-dollars, so that a sum of many reads stays exact. */
export interface ReaderUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costMicros: number;
}

/**
 * Why there is no reading.
 * - refused: the model declined to answer (a refusal item in place of the reading).
 * - incomplete: the answer was cut off (output cap, content filter).
 * - unknown: no answer was read: the request failed, timed out or was turned away.
 * - invalid_answer: an answer came back and is not a reading the schema allows.
 */
export const READER_FAILURES = ["refused", "incomplete", "unknown", "invalid_answer"] as const;
export type ReaderFailure = (typeof READER_FAILURES)[number];

export type ReaderOutcome =
  | {
      ok: true;
      reading: Reading;
      /** Null when the provider's answer carried no usable token counts. */
      usage: ReaderUsage | null;
    }
  | {
      ok: false;
      cause: ReaderFailure;
      /** Set when the provider answered and its counts could be read. */
      usage?: ReaderUsage;
      /** The provider's HTTP status when it answered with an error. Never its words. */
      httpStatus?: number;
    };

export interface DocumentReader {
  read(input: ReaderInput, options?: ReadOptions): Promise<ReaderOutcome>;
}

/**
 * List prices in dollars per million tokens. Terra's are OpenAI's pricing and model pages,
 * developers.openai.com, read 2026-12-06 (output/research/check-document-reading.md). Sol's are
 * the lead's of 2026-11-27, as scripts/eval-lib.ts has them. Images are billed as input tokens;
 * Terra's image multiplier is on no page read that day, so a page's cost is known only from the
 * counts the answer reports. A model with no price here is refused, so no read goes unpriced.
 */
export const READER_PRICES: Readonly<
  Record<string, { input: number; cachedInput: number; output: number }>
> = {
  "gpt-6.1-terra": { input: 1.0, cachedInput: 0.05, output: 5.0 },
  "gpt-6.2-sol": { input: 2.0, cachedInput: 0.1, output: 10.0 },
};

export const READER_MODEL_DEFAULT = "gpt-6.1-terra";

/**
 * What a read cost, in whole micro-dollars rounded up. At a price in dollars per million tokens
 * a token costs that many micro-dollars, so the sum is the counts times the prices.
 */
export function costMicros(
  model: string,
  counts: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
): number {
  const price = Object.hasOwn(READER_PRICES, model) ? READER_PRICES[model] : undefined;
  if (!price) {
    throw new Error("the reader's model has no price");
  }
  const fresh = counts.inputTokens - counts.cachedInputTokens;
  return Math.ceil(
    fresh * price.input +
      counts.cachedInputTokens * price.cachedInput +
      counts.outputTokens * price.output,
  );
}

/**
 * Throws for input no caller should hand a reader: no pages, too many, an empty one, or a type
 * the provider does not take. These are the site's own mistakes, never a provider's outcome.
 */
export function checkReaderInput(input: ReaderInput): void {
  if ("pages" in input) {
    if (input.pages.length < 1 || input.pages.length > PAGES_MAX) {
      throw new TypeError(`a read takes 1 to ${PAGES_MAX} pages`);
    }
    for (const page of input.pages) {
      if (!(page.bytes instanceof Uint8Array) || page.bytes.byteLength === 0) {
        throw new TypeError("a page has no bytes");
      }
      if (!(PAGE_TYPES as readonly string[]).includes(page.type)) {
        throw new TypeError("a page is not a JPEG, PNG or WebP picture");
      }
    }
    return;
  }
  if (typeof input.pageText !== "string" || input.pageText.trim() === "") {
    throw new TypeError("a page's text is empty");
  }
  if (typeof input.url !== "string") {
    throw new TypeError("a page's text has no address");
  }
}

/** How many pages a reading of this input says it was given. Page text is one page. */
export function pagesOf(input: ReaderInput): number {
  return "pages" in input ? input.pages.length : 1;
}
