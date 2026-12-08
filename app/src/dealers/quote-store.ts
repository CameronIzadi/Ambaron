// Storing a dealer's written quote, and reading stored ones back (docs/dealers.md, "The written
// quote"). The one write is here, as the owner role, because what a stored quote holds must be
// code's and never a run's: the run role has no INSERT on dealer_quotes or dealer_quote_lines
// (the written quotes' rights migration), and `record` is given the printed lines alone. Under
// the buyer's lock and the run's claim, it finds the run's own thread, holds the email to it and
// to the dealership, reads the lines into a quote (labels cleaned, an unsigned credit taken as
// one), finds the amounts in the email's own words, matches the car from a VIN found there, and
// works out checkQuote's answer and the facts itself. Whatever called it cannot hand it a check.
//
// The record() call is reached only through the record_quote tool's context (QuoteRecorder in
// src/agent/tools.ts), which a dealer's run alone is offered.

import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { dealerEmails, dealerQuoteLines, dealerQuotes, dealerThreads } from "../db/schema/pass.js";
import { listings, searches } from "../db/schema.js";
import { type Claim, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { parseQuoteAmount } from "./quote-amount.js";
import {
  currentQuote,
  type OrderedQuote,
  passes,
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
import { isDealershipSender } from "./sender.js";

/** What record() is given: where the quote was read from and what it says, nothing it found. */
export interface QuoteToRecord {
  customerId: string;
  /** The run's hold on its event: the write is made only while the run still has it. */
  claim: Claim;
  emailId: string;
  /** The attachment's number in the email's list, 1 for the first; null for the email's own words. */
  attachmentNumber: number | null;
  /** A VIN the model copied: used only to choose among VINs code finds in the email's words. */
  vinHint: string | null;
  /** The stated total as printed, read into cents by code; null when the dealer stated none. */
  statedTotalCents: number | null;
  /** In the dealer's order, each amount as printed, read into cents by code. */
  lines: readonly QuoteLine[];
}

/** What code found of the car: matched, or why not. */
export type CarMatch =
  | "matched"
  | "no_vin_in_email"
  | "vin_not_in_email"
  | "no_stored_car"
  | "ambiguous";

/** A stored quote, as record() and the readers give it back. */
export interface StoredQuote extends OrderedQuote {
  threadId: string;
  emailId: string;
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
  | { status: "recorded"; quote: StoredQuote; facts: QuoteFacts; car: CarMatch }
  /** Stored now as the better established reading of a source read before; the first is kept. */
  | { status: "replaced"; quote: StoredQuote; facts: QuoteFacts; car: CarMatch }
  /** This source was read before, to the same lines and total: nothing was stored again. */
  | { status: "already_recorded"; quote: StoredQuote }
  /** This source was read before, to other lines or another total, and the new reading is not
   *  the better established: the first stands. */
  | { status: "different_reading"; quote: StoredQuote }
  /** The run has no dealer's email of its own. */
  | { status: "no_thread" }
  /** The email is not an inbound email of the run's own thread. */
  | { status: "not_this_thread" }
  /** The email is not the dealership's own authenticated email (src/dealers/sender.ts). */
  | { status: "not_dealership" }
  /** The email lists no attachment with that number. */
  | { status: "no_such_attachment" };

/** The one call that stores a quote, as the record_quote tool's context holds it. */
export interface QuoteRecorder {
  record(input: QuoteToRecord): Promise<RecordAnswer>;
}

type QuoteRow = typeof dealerQuotes.$inferSelect;

function storedQuote(row: QuoteRow, emailSeq: number, lines: readonly QuoteLine[]): StoredQuote {
  return {
    id: row.id,
    seq: row.seq,
    emailSeq,
    supersedesId: row.supersedesId,
    threadId: row.threadId,
    listingId: row.listingId,
    emailId: row.emailId,
    attachmentRef: row.attachmentRef,
    sourceCheck: row.sourceCheck,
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
    hasTradeIn: lines.some((line) => line.kind === "trade_in"),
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

/** Quotes with their source email's order and their lines, in source order. */
async function loadQuotes(tx: Tx, where: ReturnType<typeof and>): Promise<StoredQuote[]> {
  const rows = await tx
    .select({ quote: dealerQuotes, emailSeq: dealerEmails.seq })
    .from(dealerQuotes)
    .innerJoin(dealerEmails, eq(dealerEmails.id, dealerQuotes.emailId))
    .where(where)
    .orderBy(asc(dealerEmails.seq), asc(dealerQuotes.seq));
  const lines = await linesOf(
    tx,
    rows.map((row) => row.quote.id),
  );
  return rows.map((row) => storedQuote(row.quote, row.emailSeq, lines.get(row.quote.id) ?? []));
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

/** The longest run of text read as one printed amount: "(-$1,000,000.00)." and room. */
const AMOUNT_RUN_MAX = 24;

/**
 * Every amount printed in a text, read by the same strict parser as the model's: each run of the
 * characters an amount is written in, with a sentence's closing mark taken off its end and an
 * unmatched parenthesis off either end, is tried whole. A text of words and figures gives a
 * handful; nothing is guessed from a run the parser refuses.
 */
export function amountsIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const match of text.matchAll(/[0-9$,.()-]+/g)) {
    let run = match[0];
    if (run.length > AMOUNT_RUN_MAX || !/[0-9]/.test(run)) {
      continue;
    }
    run = run.replace(/[.,]+$/, "");
    if (run.startsWith("(") && !run.endsWith(")")) {
      run = run.slice(1);
    }
    if (run.endsWith(")") && !run.startsWith("(")) {
      run = run.slice(0, -1);
    }
    const cents = parseQuoteAmount(run);
    if (cents !== undefined) {
      found.add(cents);
    }
  }
  return found;
}

/** A VIN: 17 letters and digits, never I, O or Q. */
const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;

/** Every whole VIN in a text: tokens of letters and digits, upper-cased, that are one. */
export function vinsIn(text: string): Set<string> {
  return new Set(
    text
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .filter((token) => VIN.test(token)),
  );
}

/**
 * The buyer's stored car a quote is for, by code alone: a whole VIN found in the email's own
 * words that exactly one of the buyer's stored cars that have not run out has. When the words
 * hold several such VINs, the model's copied VIN may say which; a VIN the model gave that is not
 * in the words matches nothing.
 */
async function matchCar(
  tx: Tx,
  customerId: string,
  text: string,
  hint: string | null,
  now: Date,
): Promise<{ listingId: string | null; car: CarMatch }> {
  const inText = vinsIn(text);
  const hinted = hint?.trim().toUpperCase();
  const useHint = hinted !== undefined && VIN.test(hinted);
  if (useHint && !inText.has(hinted)) {
    return { listingId: null, car: "vin_not_in_email" };
  }
  const candidates = useHint ? [hinted] : [...inText];
  if (candidates.length === 0) {
    return { listingId: null, car: "no_vin_in_email" };
  }
  const cars = await tx
    .select({ id: listings.id, vin: listings.vin })
    .from(listings)
    .where(
      and(
        eq(listings.customerId, customerId),
        inArray(sql`upper(${listings.vin})`, candidates),
        gt(listings.expiresAt, now),
      ),
    );
  if (cars.length === 0) {
    return { listingId: null, car: "no_stored_car" };
  }
  // Matched only when one VIN of the words leads to exactly one stored car of the buyer's.
  if (cars.length > 1) {
    return { listingId: null, car: "ambiguous" };
  }
  return { listingId: cars[0]?.id ?? null, car: "matched" };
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

/**
 * The lines as code stores them: each label cleaned, and a discount or trade-in printed with no
 * sign taken as the credit it is (the model is told to copy amounts as printed and to choose the
 * kind; it is never asked to fix a sign).
 */
function storedLines(printed: readonly QuoteLine[]): { lines: QuoteLine[]; signAssumed: boolean } {
  let signAssumed = false;
  const lines = printed.map((line) => {
    const credit = (line.kind === "discount" || line.kind === "trade_in") && line.cents > 0;
    if (credit) {
      signAssumed = true;
    }
    return {
      kind: line.kind,
      label: quoteLabel(line.label),
      cents: credit ? -line.cents : line.cents,
    };
  });
  return { lines, signAssumed };
}

/** How the car of a reading is found: from a VIN in the source's words, or the thread's own car. */
export type CarOfReading =
  /** An email's: a whole VIN in its words that one unexpired stored car has (matchCar). */
  | { kind: "match"; vinHint: string | null }
  /**
   * A Desk row's (src/dealers/desk-store.ts): the thread's own stored car, which the dealership's
   * typed VIN was checked against before the row was written; matched while it has not run out.
   */
  | { kind: "thread"; listingId: string };

/** One reading of a source, as code stores it, whoever found the source. */
export interface Reading {
  customerId: string;
  threadId: string;
  /** The stored inbound row the reading rests on: an email, or a row typed on the Desk page. */
  email: { id: string; seq: number; text: string };
  /** The attachment's reference on the stored row; null for the row's own words. */
  attachmentRef: string | null;
  /** The lines as printed or typed, in the dealer's order, each amount already read into cents. */
  printed: readonly QuoteLine[];
  statedTotalCents: number | null;
  car: CarOfReading;
}

/** What one reading came to: stored, the same as before, or not the better established. */
export type ReadingAnswer = Extract<
  RecordAnswer,
  { status: "recorded" | "replaced" | "already_recorded" | "different_reading" }
>;

/**
 * Stores one reading of a source, as the owner, in the transaction it is given, which holds the
 * buyer's lock and has already held the source to its thread and to the dealership: the email
 * path (QuoteStore.record) and the Desk's (DeskStore.submit) both come here, so a quote is written
 * by one function whichever way it came. It cleans the labels, takes an unsigned credit as one,
 * finds the amounts in the source's own words, works out checkQuote's answer and the facts, keeps a
 * second reading of one source only when it is the better established, and finds the car.
 */
export async function storeReading(
  tx: Tx,
  deps: { clock: Clock; toleranceCents: number },
  input: Reading,
): Promise<ReadingAnswer> {
  const { customerId, email, attachmentRef } = input;
  const { lines, signAssumed } = storedLines(input.printed);
  const total = input.statedTotalCents;
  const source = and(
    eq(dealerQuotes.customerId, customerId),
    eq(dealerQuotes.emailId, email.id),
    attachmentRef === null
      ? isNull(dealerQuotes.attachmentRef)
      : eq(dealerQuotes.attachmentRef, attachmentRef),
  );
  const earlier = await loadQuotes(tx, source);
  const same = earlier.find((quote) => sameReading(quote, total, lines));
  if (same) {
    return { status: "already_recorded", quote: same };
  }

  // What code establishes about the source: every amount found printed in its own words, as
  // printed (before an unsigned credit is taken as one).
  const printed = amountsIn(email.text);
  const allFound =
    input.printed.every((line) => printed.has(line.cents)) &&
    (total === null || printed.has(total));
  const sourceCheck =
    attachmentRef === null && allFound ? ("amounts_in_text" as const) : ("not_checked" as const);

  const recordedAt = deps.clock.now();
  const quote: WrittenQuote = {
    lines,
    statedTotalCents: total,
    source:
      attachmentRef === null
        ? { kind: "email_text", emailRef: email.id }
        : { kind: "attachment", emailRef: email.id, attachmentRef },
  };
  const check: QuoteCheck = checkQuote(quote);

  let supersedesId: string | null = null;
  const first = earlier.find((row) => row.supersedesId === null);
  if (first) {
    // A source is read at most twice, and the second reading stands only when it is the better
    // established: its amounts were found in the source and the first's were not, or the first
    // did not pass checkQuote and it does.
    const replaced = earlier.some((row) => row.supersedesId === first.id);
    const passesNow = check.itemised && check.sums && total !== null;
    const better =
      (sourceCheck === "amounts_in_text" && first.sourceCheck !== "amounts_in_text") ||
      (!passes(first) && passesNow);
    if (replaced || !better) {
      return { status: "different_reading", quote: earlier.at(-1) ?? first };
    }
    supersedesId = first.id;
  }

  const { listingId, car } =
    input.car.kind === "match"
      ? await matchCar(tx, customerId, email.text, input.car.vinHint, recordedAt)
      : await threadCar(tx, customerId, input.car.listingId, recordedAt);
  const listing = listingId === null ? null : await listingFacts(tx, customerId, listingId);
  const facts = quoteFacts({
    lines,
    check,
    listing,
    asOf: recordedAt,
    toleranceCents: deps.toleranceCents,
    signAssumed,
  });
  const [row] = await tx
    .insert(dealerQuotes)
    .values({
      customerId,
      threadId: input.threadId,
      listingId: listing === null ? null : listingId,
      emailId: email.id,
      attachmentRef,
      supersedesId,
      sourceCheck,
      statedTotalCents: total,
      itemised: check.itemised,
      sums: check.sums,
      differenceCents: check.differenceCents,
      problems: [...check.problems],
      flags: [...facts.flags],
      expectedTaxLowCents: facts.tax.judged ? facts.tax.expectedLowCents : null,
      expectedTaxHighCents: facts.tax.judged ? facts.tax.expectedHighCents : null,
      taxReason: facts.tax.judged ? null : facts.tax.reason,
      lineCount: lines.length,
      recordedAt,
    })
    .returning();
  if (!row) {
    throw new Error("a quote was not stored");
  }
  if (lines.length > 0) {
    await tx.insert(dealerQuoteLines).values(
      lines.map((line, position) => ({
        customerId,
        quoteId: row.id,
        position,
        kind: line.kind,
        label: line.label,
        cents: line.cents,
      })),
    );
  }
  return {
    status: supersedesId === null ? "recorded" : "replaced",
    quote: storedQuote(row, email.seq, lines),
    facts,
    car,
  };
}

/** The thread's own stored car, while it has not run out: the car of a Desk row's reading. */
async function threadCar(
  tx: Tx,
  customerId: string,
  listingId: string,
  now: Date,
): Promise<{ listingId: string | null; car: CarMatch }> {
  const [car] = await tx
    .select({ id: listings.id })
    .from(listings)
    .where(
      and(
        eq(listings.id, listingId),
        eq(listings.customerId, customerId),
        gt(listings.expiresAt, now),
      ),
    )
    .limit(1);
  return car ? { listingId: car.id, car: "matched" } : { listingId: null, car: "no_stored_car" };
}

/** Stores written quotes, as the owner role, with the check and the facts code works out. */
export class QuoteStore implements QuoteRecorder {
  constructor(private readonly deps: { db: Db; clock: Clock; toleranceCents: number }) {}

  async record(input: QuoteToRecord): Promise<RecordAnswer> {
    const { customerId } = input;
    return systemRun(this.deps.db, async (tx): Promise<RecordAnswer> => {
      // The buyer's lock first, then the run's claim, held to the end of the write: a run that
      // was replaced finds out here and stores nothing, and two readings never race. It is the
      // one order every transaction that takes both keeps, the run's own scoped ones included
      // (src/db/scope.ts), so this write and the successor's never wait on each other.
      await lockCustomer(tx, customerId);
      await renewClaimForBuyer(tx, input.customerId, input.claim);
      const [own] = await tx
        .select({ threadId: dealerEmails.threadId })
        .from(dealerEmails)
        .where(
          and(
            eq(dealerEmails.eventId, input.claim.eventId),
            eq(dealerEmails.customerId, customerId),
            eq(dealerEmails.direction, "in"),
          ),
        )
        .limit(1);
      if (!own) {
        return { status: "no_thread" };
      }
      const [found] = await tx
        .select({ email: dealerEmails, theirAddress: dealerThreads.theirAddress })
        .from(dealerEmails)
        .innerJoin(
          dealerThreads,
          and(
            eq(dealerThreads.id, dealerEmails.threadId),
            eq(dealerThreads.customerId, dealerEmails.customerId),
          ),
        )
        .where(
          and(
            eq(dealerEmails.id, input.emailId),
            eq(dealerEmails.customerId, customerId),
            eq(dealerEmails.threadId, own.threadId),
            eq(dealerEmails.direction, "in"),
          ),
        )
        .limit(1);
      if (!found) {
        return { status: "not_this_thread" };
      }
      const { email } = found;
      if (!isDealershipSender(email, { theirAddress: found.theirAddress })) {
        return { status: "not_dealership" };
      }
      let attachmentRef: string | null = null;
      if (input.attachmentNumber !== null) {
        // The reference stored is the one on the stored email, never anything the model gave.
        const listed = email.attachments[input.attachmentNumber - 1];
        if (!listed) {
          return { status: "no_such_attachment" };
        }
        attachmentRef = listed.ref;
      }
      // Everything after the source is held to the thread and the dealership is the Desk's too.
      return storeReading(tx, this.deps, {
        customerId,
        threadId: own.threadId,
        email,
        attachmentRef,
        printed: input.lines,
        statedTotalCents: input.statedTotalCents,
        car: { kind: "match", vinHint: input.vinHint },
      });
    });
  }
}

/** A thread's stored quotes, in the order of their source emails. Read in the buyer's scope. */
export async function threadQuotes(tx: Tx, threadId: string): Promise<StoredQuote[]> {
  return loadQuotes(tx, and(eq(dealerQuotes.threadId, threadId)));
}

/** What a car is called on a quote's text: the stored car's own words. */
export interface CarName {
  year: number;
  make: string;
  model: string;
  trim: string | null;
}

/**
 * Each thread's current quote (currentQuote: by the order of the source emails) among the
 * buyer's threads with a quote for a car of one search, when that current quote is for a car of
 * the search, with the stored car's dealer and name. Read in the buyer's scope. A quote matched
 * to no car, or whose car's row has run out, belongs to no search.
 */
export async function currentQuotesForSearch(
  tx: Tx,
  searchId: string,
): Promise<{ quote: StoredQuote; dealerName: string | null; car: CarName }[]> {
  const cars = await tx
    .select({
      id: listings.id,
      dealerName: listings.dealerName,
      year: listings.year,
      make: listings.make,
      model: listings.model,
      trim: listings.trim,
    })
    .from(listings)
    .where(eq(listings.searchId, searchId));
  if (cars.length === 0) {
    return [];
  }
  const byId = new Map(cars.map((car) => [car.id, car]));
  const threads = await tx
    .selectDistinct({ threadId: dealerQuotes.threadId })
    .from(dealerQuotes)
    .where(inArray(dealerQuotes.listingId, [...byId.keys()]));
  if (threads.length === 0) {
    return [];
  }
  const all = await loadQuotes(
    tx,
    and(
      inArray(
        dealerQuotes.threadId,
        threads.map((row) => row.threadId),
      ),
    ),
  );
  const out: { quote: StoredQuote; dealerName: string | null; car: CarName }[] = [];
  for (const { threadId } of threads) {
    const current = currentQuote(all.filter((quote) => quote.threadId === threadId));
    const car = current?.listingId ? byId.get(current.listingId) : undefined;
    if (current && car) {
      out.push({
        quote: current,
        dealerName: car.dealerName,
        car: { year: car.year, make: car.make, model: car.model, trim: car.trim },
      });
    }
  }
  return out;
}
