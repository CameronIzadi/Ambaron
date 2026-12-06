// The quotes a buyer accepted with their Buying Pass, and the lock an acceptance puts on the pass
// (docs/dealers.md, "Negotiation"; docs/pass.md, "The accepted-quote lock"). Read helpers in any
// scope that may read pass_acceptances, and recordAcceptance, the one writer: the owner writes a row
// when the acceptance email the buyer said YES to is recorded as sent or as unknown (the outbox, or
// the gate's answer after it), and never for one that definitely did not go.
//
// While a pass has an acceptance that has not fallen through, or an acceptance email the buyer said
// YES to that is approved, being sent, or settled before its row was written, it is locked
// (lockOf): no thread is opened with
// a new dealer, the second wave does not open, no plan of first emails is made, sent or released, no
// first email of a released plan is recorded and no follow-up goes, and no move is offered after a
// quote. Threads already open stay open: a dealer's reply still runs, and the buyer's own moves on an
// open thread still work. The one reopening ("the deal fell through") lifts the lock once; a second
// acceptance locks the pass for good. The ten dealers and the ninety days are counted as before.

import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerReplyAsks, passAcceptances, passes } from "../db/schema/pass.js";
import { actions } from "../db/schema.js";

export type AcceptanceRow = typeof passAcceptances.$inferSelect;

/** How many acceptances a pass may hold: the first, and one more after its one reopening. */
export const ACCEPTANCES_MAX = 2;

/** Every acceptance of the pass, first first. */
export async function acceptancesOf(
  tx: Tx,
  customerId: string,
  passId: string,
): Promise<AcceptanceRow[]> {
  return tx
    .select()
    .from(passAcceptances)
    .where(and(eq(passAcceptances.customerId, customerId), eq(passAcceptances.passId, passId)))
    .orderBy(asc(passAcceptances.ordinal));
}

/**
 * The pass's acceptance that has not fallen through, which locks it; undefined when the pass is not
 * locked. With no pass named, the buyer's live pass's.
 */
export async function liveAcceptanceOf(
  tx: Tx,
  customerId: string,
  passId?: string,
): Promise<AcceptanceRow | undefined> {
  const [row] = await tx
    .select({ acceptance: passAcceptances })
    .from(passAcceptances)
    .innerJoin(
      passes,
      and(eq(passes.id, passAcceptances.passId), eq(passes.customerId, passAcceptances.customerId)),
    )
    .where(
      and(
        eq(passAcceptances.customerId, customerId),
        isNull(passAcceptances.fellThroughAt),
        passId === undefined ? eq(passes.status, "live") : eq(passAcceptances.passId, passId),
      ),
    )
    .limit(1);
  return row?.acceptance;
}

/**
 * An acceptance email the buyer said YES to that has no acceptance row yet: approved or being sent,
 * or recorded as sent or unknown before its row was written (recordAcceptance). It locks the pass as
 * a row does, since the dealer may already hold the buyer's name and number. With no pass named, the
 * buyer's live pass's.
 */
async function pendingAcceptanceOf(
  tx: Tx,
  customerId: string,
  passId?: string,
): Promise<{ threadId: string; passId: string } | undefined> {
  const [row] = await tx
    .select({ threadId: dealerReplyAsks.threadId, passId: dealerReplyAsks.passId })
    .from(dealerReplyAsks)
    .innerJoin(actions, eq(actions.id, dealerReplyAsks.actionId))
    .innerJoin(
      passes,
      and(eq(passes.id, dealerReplyAsks.passId), eq(passes.customerId, dealerReplyAsks.customerId)),
    )
    .where(
      and(
        eq(dealerReplyAsks.customerId, customerId),
        eq(dealerReplyAsks.kind, "accept"),
        eq(dealerReplyAsks.state, "yes"),
        inArray(actions.status, ["approved", "sending", "sent", "unknown"]),
        passId === undefined ? eq(passes.status, "live") : eq(dealerReplyAsks.passId, passId),
        sql`not exists (select 1 from ${passAcceptances} p where p.action_id = ${dealerReplyAsks.actionId})`,
      ),
    )
    .limit(1);
  return row;
}

/** What locks the pass now, if anything: an acceptance row, or an acceptance email on its way. */
export interface PassLock {
  threadId: string;
  /** 1 for the pass's first acceptance, 2 after its one reopening. */
  ordinal: number;
  /** A row that has not fallen through, when there is one: the fell-through question needs it. */
  row?: AcceptanceRow | undefined;
}

/** The lock on the pass (the buyer's live pass's when none is named), or undefined. */
export async function lockOf(
  tx: Tx,
  customerId: string,
  passId?: string,
): Promise<PassLock | undefined> {
  const live = await liveAcceptanceOf(tx, customerId, passId);
  if (live) {
    return { threadId: live.threadId, ordinal: live.ordinal, row: live };
  }
  const pending = await pendingAcceptanceOf(tx, customerId, passId);
  if (!pending) {
    return undefined;
  }
  const rows = await acceptancesOf(tx, customerId, pending.passId);
  return { threadId: pending.threadId, ordinal: rows.length + 1 };
}

/** Whether an acceptance, or an acceptance email on its way, locks the pass now. */
export async function passLocked(tx: Tx, customerId: string, passId: string): Promise<boolean> {
  return (await lockOf(tx, customerId, passId)) !== undefined;
}

/**
 * Writes the acceptance row of an acceptance email the buyer said YES to, once that email is
 * recorded as sent or as unknown (the dealer may hold the buyer's name and number), never for one
 * that definitely did not go. As the owner, under the buyer's lock; nothing when the email is no
 * acceptance or its row exists already. Its place is the pass's count of rows plus one.
 */
export async function recordAcceptance(
  tx: Tx,
  input: { customerId: string; actionId: string; at: Date },
): Promise<void> {
  const [ask] = await tx
    .select()
    .from(dealerReplyAsks)
    .innerJoin(actions, eq(actions.id, dealerReplyAsks.actionId))
    .where(
      and(
        eq(dealerReplyAsks.customerId, input.customerId),
        eq(dealerReplyAsks.actionId, input.actionId),
        eq(dealerReplyAsks.kind, "accept"),
        eq(dealerReplyAsks.state, "yes"),
        inArray(actions.status, ["sent", "unknown"]),
      ),
    )
    .limit(1);
  const quoteId = ask?.dealer_reply_asks.quoteIds[0];
  if (!ask || !quoteId) {
    return;
  }
  const [already] = await tx
    .select({ id: passAcceptances.id })
    .from(passAcceptances)
    .where(eq(passAcceptances.actionId, input.actionId))
    .limit(1);
  if (already) {
    return;
  }
  const { passId, threadId } = ask.dealer_reply_asks;
  const rows = await acceptancesOf(tx, input.customerId, passId);
  await tx.insert(passAcceptances).values({
    customerId: input.customerId,
    passId,
    threadId,
    quoteId,
    actionId: input.actionId,
    ordinal: rows.length + 1,
    acceptedAt: input.at,
  });
}

/**
 * The buyer's acceptance whose "did the deal fall through?" question was sent and not yet answered
 * YES or NO, if any (its question columns are set, and it has not fallen through).
 */
export async function fellQuestionOf(
  tx: Tx,
  customerId: string,
): Promise<AcceptanceRow | undefined> {
  const [row] = await tx
    .select()
    .from(passAcceptances)
    .where(
      and(
        eq(passAcceptances.customerId, customerId),
        isNull(passAcceptances.fellThroughAt),
        isNotNull(passAcceptances.fellQuestionActionId),
      ),
    )
    .limit(1);
  return row;
}

/**
 * What a tool that would start something new with dealers tells the model while the pass is locked
 * (start_buying_pass, send_dealer_plan), in fixed words.
 */
export function acceptedLock(dealer: string, reopenable: boolean): Record<string, unknown> {
  return {
    ok: false,
    error: reopenable
      ? `the buyer accepted ${dealer}'s quote, so the Buying Pass contacts no new dealers and nothing was sent. Tell the buyer. Only if they say in their own words that the deal with ${dealer} fell through, call deal_fell_through.`
      : `the buyer accepted ${dealer}'s quote after their Buying Pass was reopened once, so it contacts no new dealers and nothing was sent. Tell the buyer; it cannot be reopened again.`,
  };
}
