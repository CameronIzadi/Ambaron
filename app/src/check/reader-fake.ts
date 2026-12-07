// A scripted reader for tests, the demo and the eval's dry run: it answers each read with the
// outcome given for its key and reaches nothing. By default the key is a hash of what was given
// (every page's bytes, or the address and text), so a test can script an answer for a picture.

import { createHash } from "node:crypto";
import {
  checkReaderInput,
  type DocumentReader,
  type ReaderInput,
  type ReaderOutcome,
  type ReadOptions,
} from "./reader.js";
import type { Reading } from "./types.js";

/** What a read of these pages or this text is keyed by: a SHA-256 over all of it, in hex. */
export function readerKey(input: ReaderInput): string {
  const hash = createHash("sha256");
  if ("pages" in input) {
    for (const page of input.pages) {
      hash.update(`page ${page.type} ${page.bytes.byteLength}\n`);
      hash.update(page.bytes);
    }
  } else {
    hash.update(`text ${JSON.stringify([input.url, input.pageText])}`);
  }
  return hash.digest("hex");
}

/** What the fake answers a read whose key it was not given. */
export const FAKE_UNSCRIPTED: ReaderOutcome = { ok: false, cause: "unknown" };

export class FakeDocumentReader implements DocumentReader {
  /** Every read, in order, with its key and options, for tests to look at. */
  readonly reads: { key: string; input: ReaderInput; options: ReadOptions }[] = [];
  private readonly script: Map<string, ReaderOutcome>;

  constructor(
    script:
      | ReadonlyMap<string, ReaderOutcome | Reading>
      | Readonly<Record<string, ReaderOutcome | Reading>>,
    private readonly keyOf: (input: ReaderInput) => string = readerKey,
    private readonly unscripted: ReaderOutcome = FAKE_UNSCRIPTED,
  ) {
    const entries = script instanceof Map ? [...script.entries()] : Object.entries(script);
    this.script = new Map(
      entries.map(([key, value]) => [
        key,
        "ok" in value ? value : { ok: true, reading: value, usage: null },
      ]),
    );
  }

  async read(input: ReaderInput, options: ReadOptions = {}): Promise<ReaderOutcome> {
    checkReaderInput(input);
    const key = this.keyOf(input);
    this.reads.push({ key, input, options });
    // A copy, so that a caller that changes its reading cannot change the next answer.
    return structuredClone(this.script.get(key) ?? this.unscripted);
  }
}
