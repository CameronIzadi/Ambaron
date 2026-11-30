// Storing a dealer's written quote, and reading stored ones back (docs/dealers.md, "The written
// quote"). The one write is here, as the owner role, because what a stored quote holds must be
// code's and never a run's: the run role has no INSERT on dealer_quotes or dealer_quote_lines
// (drizzle/0014_written_quote_rights.sql), and `record` is given the lines alone, cleans their
// labels, and works out checkQuote's answer and the facts itself. Whatever called it cannot hand
// it a check.
//
// The record() call is reached only through the record_quote tool's context (QuoteRecorder in
// src/agent/tools.ts), which a dealer's run alone is offered.

import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { dealerQuoteLines, dealerQuotes, dealerThreads } from "../db/schema/pass.js";
import { listings, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import {
  type QuoteFacts,
  type QuoteFlag,
  type QuoteListingFacts,
  quoteFacts,
  type TaxReason,
} from "./quote-facts.js";
import {
  checkQuote,
  type QuoteCheck,
  type QuoteLine,
  type QuoteProblem,
  quoteLabel,
  type WrittenQuote,
} from "./quotes.js";

/** What record() is given: where the quote was read from and what it says, nothing it found. */
export interface QuoteToRecord {
  customerId: string;
  threadId: string;
  emailId: string;
  /** The reference as the stored email lists it; null for the email's own words. */
  attachmentRef: string | null;
  /** The buyer's stored car code matched it to, or null. */
  listingId: string | null;
  statedTotalCents: number | null;
  /** In the dealer's order. Labels are cleaned here, whatever they were. */
  lines: readonly QuoteLine[];
}

/** A stored quote, as record() and the readers give it back. */
export interface StoredQuote {
  id: string;
  seq: number;
  threadId: string;
  listingId: string | null;
  emailId: string;
  attachmentRef: string | null;
  statedTotalCents: number | null;
  itemised: boolean;
  sums: boolean;
  differenceCents: number | null;
  problems: readonly QuoteProblem[];
  flags: readonly QuoteFlag[];
  expectedTaxLowCents: number | null;
  expectedTaxHighCents: number | null;
  taxReason: TaxReason | null;
  recordedAt: Date;
  lines: readonly QuoteLine[];
}

export type RecordAnswer =
  /** Stored now, with the check and the facts code worked out. */
  | { status: "recorded"; quote: StoredQuote; facts: QuoteFacts }
  /** This source was read before, to the same lines and total: nothing was stored again. */
  | { status: "already_recorded"; quote: StoredQuote }
  /** This source was read before, to other lines or another total: the first reading stands. */
  | { status: "different_reading"; quote: StoredQuote };

/** The one call that stores a quote, as the record_quote tool's context holds it. */
export interface QuoteRecorder {
  record(input: QuoteToRecord): Promise<RecordAnswer>;
}

type QuoteRow = typeof dealerQuotes.$inferSelect;

function storedQuote(row: QuoteRow, lines: readonly QuoteLine[]): StoredQuote {
  return {
    id: row.id,
    seq: row.seq,
    threadId: row.threadId,
    listingId: row.listingId,
    emailId: row.emailId,
    attachmentRef: row.attachmentRef,
    statedTotalCents: row.statedTotalCents,
    itemised: row.itemised,
    sums: row.sums,
    differenceCents: row.differenceCents,
    problems: row.problems as QuoteProblem[],
    flags: row.flags as QuoteFlag[],
    expectedTaxLowCents: row.expectedTaxLowCents,
    expectedTaxHighCents: row.expectedTaxHighCents,
    taxReason: row.taxReason as TaxReason | null,
    recordedAt: row.recordedAt,
    lines,
  };
}

/** The lines of some stored quotes, in each quote's order. Works as either role. */
async function linesOf(tx: Tx, quoteIds: readonly string[]): Promise<Map<string, QuoteLine[]>> {
  const byQuote = new Map<string, QuoteLine[]>();
  if (quoteIds.length === 0) {
    return byQuote;
  }
  const rows = await tx
    .select()
    .from(dealerQuoteLines)
    .where(inArray(dealerQuoteLines.quoteId, [...quoteIds]))
    .orderBy(asc(dealerQuoteLines.quoteId), asc(dealerQuoteLines.position));
  for (const row of rows) {
    const list = byQuote.get(row.quoteId) ?? [];
    list.push({ kind: row.kind, label: row.label, cents: row.cents });
    byQuote.set(row.quoteId, list);
  }
  return byQuote;
}

async function withLines(tx: Tx, rows: readonly QuoteRow[]): Promise<StoredQuote[]> {
  const lines = await linesOf(
    tx,
    rows.map((row) => row.id),
  );
  return rows.map((row) => storedQuote(row, lines.get(row.id) ?? []));
}

/** Whether two readings of one source are the same: the same total and the same lines. */
function sameReading(stored: StoredQuote, total: number | null, lines: readonly QuoteLine[]) {
  return (
    stored.statedTotalCents === total &&
    stored.lines.length === lines.length &&
    stored.lines.every(
      (line, at) =>
        line.kind === lines[at]?.kind &&
        line.label === lines[at]?.label &&
        line.cents === lines[at]?.cents,
    )
  );
}

/** What the buyer's stored car and its search say, for the facts, read as the owner for one buyer. */
async function listingFacts(
  tx: Tx,
  customerId: string,
  listingId: string,
): Promise<QuoteListingFacts | null> {
  const [row] = await tx
    .select({
      price: listings.price,
      priceWithFees: listings.priceWithFees,
      estimatedDealerFees: listings.estimatedDealerFees,
      feeDisclosure: listings.feeDisclosure,
      dealerState: listings.dealerState,
      buyerZip: searches.postalCode,
    })
    .from(listings)
    .leftJoin(
      searches,
      and(eq(searches.id, listings.searchId), eq(searches.customerId, listings.customerId)),
    )
    .where(and(eq(listings.id, listingId), eq(listings.customerId, customerId)))
    .limit(1);
  return row ? { ...row, buyerZip: row.buyerZip ?? null } : null;
}

async function readSource(
  tx: Tx,
  customerId: string,
  emailId: string,
  attachmentRef: string | null,
): Promise<StoredQuote | undefined> {
  const rows = await tx
    .select()
    .from(dealerQuotes)
    .where(
      and(
        eq(dealerQuotes.customerId, customerId),
        eq(dealerQuotes.emailId, emailId),
        attachmentRef === null
          ? isNull(dealerQuotes.attachmentRef)
          : eq(dealerQuotes.attachmentRef, attachmentRef),
      ),
    )
    .limit(1);
  const [quote] = await withLines(tx, rows);
  return quote;
}

/** Stores written quotes, as the owner role, with the check and the facts code works out. */
export class QuoteStore implements QuoteRecorder {
  constructor(private readonly deps: { db: Db; clock: Clock; toleranceCents: number }) {}

  async record(input: QuoteToRecord): Promise<RecordAnswer> {
    // Cleaned here whatever the caller did, so a stored label is always quoteLabel's.
    const lines: QuoteLine[] = input.lines.map((line) => ({
      kind: line.kind,
      label: quoteLabel(line.label),
      cents: line.cents,
    }));
    return systemRun(this.deps.db, async (tx) => {
      const earlier = await readSource(tx, input.customerId, input.emailId, input.attachmentRef);
      if (earlier) {
        return sameReading(earlier, input.statedTotalCents, lines)
          ? { status: "already_recorded" as const, quote: earlier }
          : { status: "different_reading" as const, quote: earlier };
      }
      const [thread] = await tx
        .select({ id: dealerThreads.id })
        .from(dealerThreads)
        .where(
          and(eq(dealerThreads.id, input.threadId), eq(dealerThreads.customerId, input.customerId)),
        )
        .limit(1);
      if (!thread) {
        throw new Error("a quote is recorded only in one of the buyer's own threads");
      }
      const recordedAt = this.deps.clock.now();
      const quote: WrittenQuote = {
        lines,
        statedTotalCents: input.statedTotalCents,
        source:
          input.attachmentRef === null
            ? { kind: "email_text", emailRef: input.emailId }
            : { kind: "attachment", emailRef: input.emailId, attachmentRef: input.attachmentRef },
      };
      const check: QuoteCheck = checkQuote(quote);
      const listing =
        input.listingId === null ? null : await listingFacts(tx, input.customerId, input.listingId);
      const facts = quoteFacts({
        lines,
        check,
        listing,
        asOf: recordedAt,
        toleranceCents: this.deps.toleranceCents,
      });
      const inserted = await tx
        .insert(dealerQuotes)
        .values({
          customerId: input.customerId,
          threadId: input.threadId,
          listingId: listing === null ? null : input.listingId,
          emailId: input.emailId,
          attachmentRef: input.attachmentRef,
          statedTotalCents: input.statedTotalCents,
          itemised: check.itemised,
          sums: check.sums,
          differenceCents: check.differenceCents,
          problems: [...check.problems],
          flags: [...facts.flags],
          expectedTaxLowCents: facts.tax.judged ? facts.tax.expectedLowCents : null,
          expectedTaxHighCents: facts.tax.judged ? facts.tax.expectedHighCents : null,
          taxReason: facts.tax.judged ? null : facts.tax.reason,
          recordedAt,
        })
        .onConflictDoNothing({ target: [dealerQuotes.emailId, dealerQuotes.attachmentRef] })
        .returning();
      const [row] = inserted;
      if (!row) {
        // Another call stored this source between the read above and this insert.
        const stored = await readSource(tx, input.customerId, input.emailId, input.attachmentRef);
        if (!stored) {
          throw new Error("a quote's source was taken, and no quote of it can be read");
        }
        return sameReading(stored, input.statedTotalCents, lines)
          ? { status: "already_recorded" as const, quote: stored }
          : { status: "different_reading" as const, quote: stored };
      }
      if (lines.length > 0) {
        await tx.insert(dealerQuoteLines).values(
          lines.map((line, position) => ({
            customerId: input.customerId,
            quoteId: row.id,
            position,
            kind: line.kind,
            label: line.label,
            cents: line.cents,
          })),
        );
      }
      return { status: "recorded" as const, quote: storedQuote(row, lines), facts };
    });
  }
}

/** A thread's stored quotes, the first first. Read in the buyer's scope. */
export async function threadQuotes(tx: Tx, threadId: string): Promise<StoredQuote[]> {
  const rows = await tx
    .select()
    .from(dealerQuotes)
    .where(eq(dealerQuotes.threadId, threadId))
    .orderBy(asc(dealerQuotes.seq));
  return withLines(tx, rows);
}

/**
 * Each thread's current quote (its latest by seq) among the buyer's quotes for the cars of one
 * search, with the thread's dealer as its stored car names it. Read in the buyer's scope. A
 * quote whose car was matched to none, or whose car's row has run out, belongs to no search and
 * is not here.
 */
export async function currentQuotesForSearch(
  tx: Tx,
  searchId: string,
): Promise<{ quote: StoredQuote; dealerName: string | null; car: CarName | null }[]> {
  const latest: SQL = sql`${dealerQuotes.seq} = (
    select max(q.seq) from ${dealerQuotes} q where q.thread_id = ${dealerQuotes.threadId})`;
  const rows = await tx
    .select({
      quote: dealerQuotes,
      dealerName: listings.dealerName,
      year: listings.year,
      make: listings.make,
      model: listings.model,
      trim: listings.trim,
    })
    .from(dealerQuotes)
    .innerJoin(listings, eq(listings.id, dealerQuotes.listingId))
    .where(and(eq(listings.searchId, searchId), latest))
    .orderBy(desc(dealerQuotes.seq));
  const quotes = await withLines(
    tx,
    rows.map((row) => row.quote),
  );
  return rows.map((row, at) => ({
    quote: quotes[at] as StoredQuote,
    dealerName: row.dealerName,
    car: { year: row.year, make: row.make, model: row.model, trim: row.trim },
  }));
}

/** What a car is called on a quote's text: the stored car's own words. */
export interface CarName {
  year: number;
  make: string;
  model: string;
  trim: string | null;
}
