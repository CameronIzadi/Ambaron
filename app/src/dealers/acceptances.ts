// The quotes a buyer accepted with their Buying Pass, and the lock an acceptance puts on the pass
// (docs/dealers.md, "Negotiation"; docs/pass.md, "The accepted-quote lock"). Read helpers only, in
// any scope that may read pass_acceptances: the owner writes a row in the transaction that takes the
// buyer's YES (src/dealers/reply-asks.ts), and nothing else writes one.
//
// While a pass has an acceptance that has not fallen through, it is locked: no thread is opened with
// a new dealer, the second wave does not open, no plan of first emails is made, sent or released, no
// first email of a released plan is recorded and no follow-up goes, and no move is offered after a
// quote. Threads already open stay open: a dealer's reply still runs, and the buyer's own moves on an
// open thread still work. The one reopening ("the deal fell through") lifts the lock once; a second
// acceptance locks the pass for good. The ten dealers and the ninety days are counted as before.

import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { passAcceptances, passes } from "../db/schema/pass.js";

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

/** Whether an acceptance locks the pass now. */
export async function passLocked(tx: Tx, customerId: string, passId: string): Promise<boolean> {
  return (await liveAcceptanceOf(tx, customerId, passId)) !== undefined;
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
