// Which moves of the buyer's the stored quotes support (docs/dealers.md, "Negotiation"): code's,
// never the model's. supportedAsks is a pure function of one thread's current quote and the current
// quotes of the pass's other threads; movesOfThread reads them. The tools refuse a move not
// supported, the note lists the supported ones (can_ask), and the text that reports a quote offers
// the first in the offer order.

import { and, eq, inArray, ne } from "drizzle-orm";
import { DealerEmailPayload } from "../actions/payloads.js";
import type { Tx } from "../db/client.js";
import { dealerReplyAsks, dealerThreads, passes as passesTable } from "../db/schema/pass.js";
import { type ActionStatus, actions } from "../db/schema.js";
import { passLocked } from "./acceptances.js";
import {
  type DealerAskMove,
  type NamedLine,
  type OfferedMove,
  offerLine,
} from "./negotiation-wording.js";
import { threadNames } from "./news.js";
import { currentQuote, passes } from "./quote-facts.js";
import { type StoredQuote, threadQuotes } from "./quote-store.js";

/** One other thread's current quote, as supportedAsks reads it. */
export interface OtherQuote {
  threadId: string;
  quote: StoredQuote;
}

/** What the stored quotes support for one thread, with the stored figures each move names. */
export interface MoveSupport {
  /** The supported asks, in the order of DEALER_ASK_MOVES. */
  asks: DealerAskMove[];
  /** For beat_best_quote: the lowest other current quote that passes, below this one's total. */
  beat?: { threadId: string; quoteId: string; totalCents: number } | undefined;
  /** For remove_add_ons: the add-on lines above zero. */
  addOns: NamedLine[];
  /** For lower_dealer_fee: the dealer fee lines above zero. */
  fees: NamedLine[];
}

/** The order the offer line tries moves in; best_price is never offered unasked. */
export const OFFER_ORDER: readonly DealerAskMove[] = [
  "beat_best_quote",
  "remove_add_ons",
  "lower_dealer_fee",
];

/**
 * The asks the stored quotes support for a thread: beat_best_quote when its current quote has a
 * stated total and another dealer of the pass has a current quote that passes (itemised, adds up,
 * a stated total) with a lower total, the lowest of them named; remove_add_ons when the current
 * quote has an add-on line above zero; lower_dealer_fee when it has a dealer fee line above zero;
 * best_price when it has a stated total. None without a current quote. Only a quote whose every
 * amount code found in the dealer's own email (sourceCheck "amounts_in_text", checkedQuote) counts,
 * this dealer's and the other's: one not checked supports nothing.
 */
export function supportedAsks(
  current: StoredQuote | undefined,
  others: readonly OtherQuote[],
): MoveSupport {
  if (!current || !checkedQuote(current)) {
    return { asks: [], addOns: [], fees: [] };
  }
  const total = current.statedTotalCents;
  const lower =
    total === null
      ? []
      : others
          .filter(
            (other) =>
              other.quote.id !== current.id &&
              checkedQuote(other.quote) &&
              passes(other.quote) &&
              (other.quote.statedTotalCents as number) < total,
          )
          .sort(
            (a, b) => (a.quote.statedTotalCents as number) - (b.quote.statedTotalCents as number),
          );
  const best = lower[0];
  const above = (kind: string) =>
    current.lines
      .filter((line) => line.kind === kind && line.cents > 0)
      .map((line) => ({ label: line.label, cents: line.cents }));
  const addOns = above("add_on");
  const fees = above("dealer_fee");
  const asks: DealerAskMove[] = [
    ...(best ? (["beat_best_quote"] as const) : []),
    ...(addOns.length > 0 ? (["remove_add_ons"] as const) : []),
    ...(fees.length > 0 ? (["lower_dealer_fee"] as const) : []),
    ...(total !== null ? (["best_price"] as const) : []),
  ];
  return {
    asks,
    ...(best
      ? {
          beat: {
            threadId: best.threadId,
            quoteId: best.quote.id,
            totalCents: best.quote.statedTotalCents as number,
          },
        }
      : {}),
    addOns,
    fees,
  };
}

/**
 * Whether code found every amount of a quote in the dealer's own email: the only quotes a move or
 * an acceptance may rest on.
 */
export function checkedQuote(quote: Pick<StoredQuote, "sourceCheck">): boolean {
  return quote.sourceCheck === "amounts_in_text";
}

/**
 * The one move the offer line names: the first in OFFER_ORDER that is supported and that the buyer
 * has not already made with this dealer (`made`, movesMade), or none.
 */
export function offeredMoveOf(
  support: MoveSupport,
  made: readonly DealerAskMove[] = [],
): DealerAskMove | undefined {
  return OFFER_ORDER.find((move) => support.asks.includes(move) && !made.includes(move));
}

/** The figures the offer line names for its move, with the other dealer's name for a counter. */
export function offeredFigures(
  support: MoveSupport,
  otherDealer: string,
  made: readonly DealerAskMove[] = [],
): OfferedMove | undefined {
  switch (offeredMoveOf(support, made)) {
    case "beat_best_quote":
      return support.beat
        ? { move: "beat_best_quote", otherDealer, otherTotalCents: support.beat.totalCents }
        : undefined;
    case "remove_add_ons":
      return {
        move: "remove_add_ons",
        addOnsCents: support.addOns.reduce((sum, line) => sum + line.cents, 0),
      };
    case "lower_dealer_fee":
      return {
        move: "lower_dealer_fee",
        feeCents: support.fees.reduce((sum, line) => sum + line.cents, 0),
        fees: support.fees.length,
      };
    default:
      return undefined;
  }
}

/**
 * The offer line for the text that reports a quote of this thread (docs/dealers.md, "Negotiation"):
 * the first move the stored quotes support, by OFFER_ORDER, that the buyer has not already made
 * with this dealer (movesMade), named with its stored figures; none when
 * the quote is no longer the thread's current one, the thread is closed, its pass is not live, an
 * accepted quote locks the pass (passLocked: the buyer's own moves on an open thread still work,
 * but none is offered), an email waits for the buyer's YES, or nothing is supported. Read in the
 * scope the news is written in.
 */
export async function offerLineFor(
  tx: Tx,
  input: { customerId: string; threadId: string; quoteId: string },
): Promise<string | undefined> {
  const moves = await movesOfThread(tx, input.customerId, input.threadId);
  if (
    !moves?.thread.passId ||
    moves.thread.status !== "open" ||
    moves.current?.id !== input.quoteId
  ) {
    return undefined;
  }
  const [pass] = await tx
    .select({ id: passesTable.id })
    .from(passesTable)
    .where(
      and(
        eq(passesTable.id, moves.thread.passId),
        eq(passesTable.customerId, input.customerId),
        eq(passesTable.status, "live"),
      ),
    )
    .limit(1);
  if (!pass || (await passLocked(tx, input.customerId, moves.thread.passId))) {
    return undefined;
  }
  // While an email waits for the buyer's YES, a bare "yes" must answer that question alone.
  const [waiting] = await tx
    .select({ id: dealerReplyAsks.id })
    .from(dealerReplyAsks)
    .where(
      and(eq(dealerReplyAsks.customerId, input.customerId), eq(dealerReplyAsks.state, "waiting")),
    )
    .limit(1);
  if (waiting) {
    return undefined;
  }
  const other = moves.support.beat
    ? (await threadNames(tx, input.customerId, moves.support.beat.threadId)).dealer
    : "";
  // A move the buyer already made with this dealer is not offered again: offered after every
  // answer, it would put the same question to them each time. They can still ask in their words.
  const made = await movesMade(tx, input.customerId, moves.thread.id);
  const figures = offeredFigures(moves.support, other, made);
  if (!figures) {
    return undefined;
  }
  const names = await threadNames(tx, input.customerId, moves.thread.id);
  return offerLine(names.dealer, figures);
}

/** The states of an email the buyer said YES to that count as the move made: it went or may go. */
const MADE_STATUSES: ActionStatus[] = ["approved", "sending", "sent", "unknown"];

/**
 * The moves the buyer has made with a thread's dealer (a thread is one dealer of one pass, by
 * dealer_threads_pass_dealer): a counter whose ask they answered YES and whose email is approved,
 * being sent, sent or of unknown outcome. A NO, a void or an expired ask, and an email that
 * definitely did not go (failed, cancelled), make no move. Read in the buyer's scope or the owner's.
 */
export async function movesMade(
  tx: Tx,
  customerId: string,
  threadId: string,
): Promise<DealerAskMove[]> {
  const rows = await tx
    .select({ payload: actions.payload })
    .from(dealerReplyAsks)
    .innerJoin(
      actions,
      and(eq(actions.id, dealerReplyAsks.actionId), eq(actions.customerId, customerId)),
    )
    .where(
      and(
        eq(dealerReplyAsks.customerId, customerId),
        eq(dealerReplyAsks.threadId, threadId),
        eq(dealerReplyAsks.kind, "counter"),
        eq(dealerReplyAsks.state, "yes"),
        inArray(actions.status, MADE_STATUSES),
      ),
    );
  const made: DealerAskMove[] = [];
  for (const row of rows) {
    const move = DealerEmailPayload.safeParse(row.payload).data?.askMove;
    if (move !== undefined && !made.includes(move)) {
      made.push(move);
    }
  }
  return made;
}

/** A thread with its current quote and what the stored quotes support for it. */
export interface ThreadMoves {
  thread: typeof dealerThreads.$inferSelect;
  current: StoredQuote | undefined;
  support: MoveSupport;
}

/**
 * One of the buyer's dealer threads with its current quote and the moves the stored quotes support:
 * the current quotes of every other dealer thread of the same pass are read for a counter. In the
 * buyer's scope or the owner's; undefined when the thread is not the buyer's dealer thread of a
 * pass. It does not ask whether the thread is open, the pass live or moves open: callers do.
 */
export async function movesOfThread(
  tx: Tx,
  customerId: string,
  threadId: string,
): Promise<ThreadMoves | undefined> {
  const [thread] = await tx
    .select()
    .from(dealerThreads)
    .where(and(eq(dealerThreads.id, threadId), eq(dealerThreads.customerId, customerId)))
    .limit(1);
  if (!thread?.passId || thread.counterparty !== "dealer") {
    return undefined;
  }
  const current = currentQuote(await threadQuotes(tx, thread.id));
  const siblings = await tx
    .select({ id: dealerThreads.id })
    .from(dealerThreads)
    .where(
      and(
        eq(dealerThreads.customerId, customerId),
        eq(dealerThreads.passId, thread.passId),
        eq(dealerThreads.counterparty, "dealer"),
        ne(dealerThreads.id, thread.id),
      ),
    );
  const others: OtherQuote[] = [];
  for (const sibling of siblings) {
    const quote = currentQuote(await threadQuotes(tx, sibling.id));
    if (quote) {
      others.push({ threadId: sibling.id, quote });
    }
  }
  return { thread, current, support: supportedAsks(current, others) };
}
