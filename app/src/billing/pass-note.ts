// What a buyer's run is told about their Buying Pass, in the note code writes last (docs/pass.md,
// "What the model is told"; AGENTS.md, "What the model is given, in order"). Read from stored rows
// in the run's own scope: the run role may read what a pass is, the request to end it and the
// buyer's dealer threads, and nothing of the provider's or of a refund's record. Everything that
// varies is here and nothing of it is in the rules. The phrases are fixed and chosen by code.

import { and, countDistinct, desc, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerThreads, type PassEndReason, passes } from "../db/schema/pass.js";
import { actions } from "../db/schema.js";
import { END_QUESTION_HOURS, type RefundLabel, refundLabelOf } from "./pass-store.js";
import { type PassSettings, passEndDate } from "./pass-wording.js";

/** What comes next for a live pass, as code knows it today. */
export const PASS_NEXT_STEP =
  "No dealer is emailed until the buyer approves the first email, which code texts them first.";

/** Why a pass ended, in the note's words. A checkout that expired unpaid was never a pass. */
const ENDED_BECAUSE: Record<Exclude<PassEndReason, "checkout_expired">, string> = {
  expired: "it reached the end of its time",
  purchased: "the buyer confirmed they bought a car",
  cancelled: "the buyer cancelled it after dealers had been contacted, so it was not refunded",
  refunded: "it was cancelled with a full refund of what was paid; refund says where that stands",
  disputed: "the payment was disputed with the buyer's bank",
};

/** The question end_buying_pass sent that is waiting for the buyer's whole-message YES or NO. */
const WAITING: Record<"cancel" | "bought_a_car", string> = {
  cancel:
    "a question whether to end the pass, which code texted; it ends only on the buyer's whole-message YES",
  bought_a_car:
    "a question whether the buyer bought a car, which code texted; the pass ends only on their whole-message YES",
};

/** The buyer's Buying Pass as the note gives it. */
export interface PassForModel {
  on_sale: boolean;
  status: "live" | "ended" | "none";
  live_until?: string;
  dealers_written_to?: number;
  next_step?: string;
  waiting_for_buyer?: string;
  ended_because?: string;
  /** Where the pass's refund stands, in fixed labels (refundLabelOf): for an ended pass. */
  refund?: RefundLabel;
}

/**
 * The buyer's pass for the note, true now (Sol's finding 18): on sale or not; a pass that is live
 * by the database's clock read at this statement, with its last day on the buyer's clock, how many
 * distinct dealers of this pass an email may have gone to (sending, sent or unknown: the fact
 * outreachBegun reads), what happens next while that is none, and a question only while it can still be answered (under END_QUESTION_HOURS old,
 * on the app's clock as the gate reads it);
 * or the latest pass that ended, a live row past its end among them, why, and where its refund
 * stands, as fixed labels and never "refunded in full" at the moment it was decided.
 */
export async function passForModel(
  tx: Tx,
  input: {
    customerId: string;
    onSale: boolean;
    settings: PassSettings;
    timezone: string;
    /** The app's clock, which the question's time was written on and answerEndQuestion reads. */
    now: Date;
  },
): Promise<PassForModel> {
  const [row] = await tx
    .select({
      id: passes.id,
      status: passes.status,
      endReason: passes.endReason,
      endsAt: passes.endsAt,
      endAskedReason: passes.endAskedReason,
      refundCase: passes.refundCase,
      refundState: passes.refundState,
      refundReason: passes.refundReason,
      over: sql<boolean>`${passes.endsAt} <= clock_timestamp()`,
      endAskedAt: passes.endAskedAt,
    })
    .from(passes)
    .where(
      and(
        eq(passes.customerId, input.customerId),
        inArray(passes.status, ["live", "ended"]),
        sql`${passes.endReason} is distinct from 'checkout_expired'`,
      ),
    )
    // A live pass first, then the latest that ended.
    .orderBy(sql`${passes.status} = 'live' desc`, desc(passes.endedAt))
    .limit(1);
  if (!row) {
    return { on_sale: input.onSale, status: "none" };
  }
  if (row.status === "live" && row.endsAt && !row.over) {
    const [written] = await tx
      .select({ count: countDistinct(dealerThreads.dealerId) })
      .from(dealerThreads)
      .where(
        and(
          eq(dealerThreads.customerId, input.customerId),
          eq(dealerThreads.passId, row.id),
          eq(dealerThreads.counterparty, "dealer"),
          sql`exists (
            select 1 from ${actions}
            where ${actions.customerId} = ${input.customerId} and ${actions.kind} = 'email.send'
              and ${actions.status} in ('sending', 'sent', 'unknown')
              and (${actions.payload} ->> 'threadId') = ${dealerThreads.id}::text
          )`,
        ),
      );
    const dealers = written?.count ?? 0;
    return {
      on_sale: input.onSale,
      status: "live",
      live_until: passEndDate(row.endsAt, input.timezone, input.settings),
      dealers_written_to: dealers,
      // Only while no dealer has been written to: after that, the first approval is behind them.
      ...(dealers === 0 ? { next_step: PASS_NEXT_STEP } : {}),
      ...(row.endAskedReason &&
      row.endAskedAt &&
      input.now.getTime() - row.endAskedAt.getTime() < END_QUESTION_HOURS * 3_600_000
        ? { waiting_for_buyer: WAITING[row.endAskedReason] }
        : {}),
    };
  }
  const reason: Exclude<PassEndReason, "checkout_expired"> =
    row.status === "live" || !row.endReason || row.endReason === "checkout_expired"
      ? "expired"
      : row.endReason;
  return {
    on_sale: input.onSale,
    status: "ended",
    ended_because: ENDED_BECAUSE[reason],
    refund: refundLabelOf(row),
  };
}
