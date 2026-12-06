// One free check from start to end (docs/check.md, "One check"): what was handed in is taken in,
// the limits are counted and an attempt recorded before anything costs money, the document is
// read once, code alone checks the reading, the result is stored, and the attempt is settled
// with what the read cost. Nothing here keeps a picture or a page's words, and nothing tries
// again: the visitor's own second press is the only retry, and it counts against the limits.

import type { CheckSettings } from "../config.js";
import type { Db } from "../db/client.js";
import { type LinkReader, type LinkRefusal, type PictureRefusal, takePictures } from "./intake.js";
import { onlyPrintedOnPage } from "./page-evidence.js";
import type { DocumentReader, ReaderInput } from "./reader.js";
import {
  type AttemptOutcome,
  beginAttempt,
  type CheckResult,
  type LimitReached,
  saveCheck,
  settleAttempt,
} from "./store.js";
import type { CarQuoteReading, CheckKind, Finding, RepairReading } from "./types.js";

/**
 * What code does with a reading: its figures made plain and checked against each other and the
 * rules (`src/check/normalize.ts`, `quote-checks.ts`, `repair-checks.ts`), handed in by the app
 * so the service holds no rule of its own.
 */
export interface CheckExaminer {
  carQuote(
    reading: CarQuoteReading,
    context: ExamineContext,
  ): { reading: CarQuoteReading; findings: Finding[] };
  repair(
    reading: RepairReading,
    context: ExamineContext,
  ): { reading: RepairReading; findings: Finding[] };
}

/** When the rules are taken, and the buyer's ZIP code when they gave one (a car quote's tax). */
export interface ExamineContext {
  asOf: Date;
  buyerZip?: string | undefined;
}

/** What was handed in: pictures of a document, or a link to a page of one. */
export type CheckInput = ({ pictures: readonly Uint8Array[] } | { link: string }) & {
  kindHint?: CheckKind | undefined;
  buyerZip?: string | undefined;
};

/** Why there is no result. Each has one fixed sentence (`src/check/wording.ts`). */
export type CheckRefusal =
  | PictureRefusal
  | LinkRefusal
  | `limit_${LimitReached}`
  | "not_a_document"
  | "not_read";

export type CheckAnswer = { ok: true; checkId: string } | { ok: false; refusal: CheckRefusal };

export interface CheckServiceDeps {
  db: Db;
  settings: Pick<
    CheckSettings,
    | "CHECK_PER_ADDRESS_10MIN"
    | "CHECK_PER_ADDRESS_DAY"
    | "CHECK_DAILY_MAX"
    | "CHECK_DAILY_SPEND_MICROS"
    | "CHECK_KEEP_DAYS"
    | "CHECK_LINES_KEEP_DAYS"
  >;
  reader: DocumentReader;
  /** Null when links are not read (no agent name of ours is set). */
  links: LinkReader | null;
  examine: CheckExaminer;
  now?: () => Date;
}

export class CheckService {
  private readonly now: () => Date;

  constructor(private readonly deps: CheckServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * One check. `addressHash` is the visitor's network address as a keyed hash, or undefined when
   * it could not be read (then only the limit on everyone holds).
   */
  async check(input: CheckInput, addressHash: string | undefined): Promise<CheckAnswer> {
    // Pictures are checked before an attempt is counted: a wrong file costs nothing and a
    // visitor who picks one is told at once.
    let readerInput: ReaderInput | undefined;
    if ("pictures" in input) {
      const taken = takePictures(input.pictures);
      if (!taken.ok) {
        return { ok: false, refusal: taken.refusal };
      }
      readerInput = { pages: taken.pictures };
    } else if (!this.deps.links) {
      return { ok: false, refusal: "links_off" };
    }
    const { db, settings } = this.deps;
    const begun = await beginAttempt(db, { addressHash, now: this.now(), settings });
    if (!begun.ok) {
      return { ok: false, refusal: `limit_${begun.reached}` };
    }
    const attemptId = begun.attemptId;
    let outcome: AttemptOutcome = "failed";
    // Nothing is spent until the model is asked; from then on, a cost the answer does not give
    // is not known, and the attempt keeps its reserve (store.ts, READ_RESERVE_MICROS).
    let cost: number | null = 0;
    let pageText: string | undefined;
    try {
      if (!readerInput && "link" in input && this.deps.links) {
        // A link is read only once the limits allow it, so the check is no free fetcher.
        const page = await this.deps.links.read(input.link);
        if (!page.ok) {
          return { ok: false, refusal: page.refusal };
        }
        readerInput = { pageText: page.text, url: page.host };
        pageText = page.text;
      }
      if (!readerInput) {
        return { ok: false, refusal: "not_read" };
      }
      cost = null;
      const read = await this.deps.reader.read(readerInput, { kindHint: input.kindHint });
      cost = read.usage?.costMicros ?? null;
      if (!read.ok) {
        outcome = read.cause === "refused" ? "refused" : "failed";
        return { ok: false, refusal: "not_read" };
      }
      const asOf = this.now();
      // A figure a page's own words do not print is not kept (page-evidence.ts).
      const reading =
        pageText === undefined ? read.reading : onlyPrintedOnPage(read.reading, pageText);
      let result: CheckResult;
      if (reading.kind === "car_quote") {
        const examined = this.deps.examine.carQuote(reading.reading, {
          asOf,
          buyerZip: input.buyerZip,
        });
        result = {
          kind: "car_quote",
          documentType: examined.reading.documentType,
          reading: examined.reading,
          findings: examined.findings,
          checkedAt: asOf.toISOString(),
        };
      } else if (reading.kind === "repair") {
        const examined = this.deps.examine.repair(reading.reading, { asOf });
        result = {
          kind: "repair",
          documentType: examined.reading.documentType,
          reading: examined.reading,
          findings: examined.findings,
          checkedAt: asOf.toISOString(),
        };
      } else {
        outcome = "not_a_document";
        return { ok: false, refusal: "not_a_document" };
      }
      const saved = await saveCheck(db, { result, now: asOf, settings });
      outcome = "read";
      return { ok: true, checkId: saved.id };
    } finally {
      // Settled once, whatever happened: a read that threw still spent what it spent.
      await settleAttempt(db, { attemptId, outcome, costMicros: cost }).catch(() => {});
    }
  }
}
