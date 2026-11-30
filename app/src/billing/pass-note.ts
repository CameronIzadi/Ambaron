// What a buyer's run is told about their Buying Pass, in the note code writes last (docs/pass.md,
// "What the model is told"; AGENTS.md, "What the model is given, in order"). Read from stored rows
// in the run's own scope: the run role may read what a pass is, the request to end it and the
// buyer's dealer threads, and nothing of the provider's or of a refund's record. Everything that
// varies is here and nothing of it is in the rules. The phrases are fixed and chosen by code.

import { and, count, desc, eq, ne } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerThreads, type PassEndReason, passes } from "../db/schema/pass.js";
import { type PassSettings, passEndDate } from "./pass-wording.js";

/** What comes next for a live pass, as code knows it today. */
export const PASS_NEXT_STEP =
  "No dealer is emailed until the buyer approves the first email, which code texts them first.";

/** Why a pass ended, in the note's words. A checkout that expired unpaid was never a pass. */
const ENDED_BECAUSE: Record<Exclude<PassEndReason, "checkout_expired">, string> = {
  expired: "it reached the end of its time",
  purchased: "the buyer confirmed they bought a car",
  cancelled: "the buyer cancelled it after dealers had been contacted, so it was not refunded",
  refunded: "it was cancelled and refunded in full",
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
}

/**
 * The buyer's pass for the note: on sale or not; a live pass with its last day on the buyer's
 * clock, how many dealers have been written to (the buyer's dealer threads), what happens next
 * and any question waiting; or the latest pass that ended, and why.
 */
export async function passForModel(
  tx: Tx,
  input: { customerId: string; onSale: boolean; settings: PassSettings; timezone: string },
): Promise<PassForModel> {
  const rows = await tx
    .select({ endReason: passes.endReason })
    .from(passes)
    .where(
      and(
        eq(passes.customerId, input.customerId),
        eq(passes.status, "ended"),
        ne(passes.endReason, "checkout_expired"),
      ),
    )
    .orderBy(desc(passes.endedAt))
    .limit(1);
  const [live] = await tx
    .select({ endsAt: passes.endsAt, endAskedReason: passes.endAskedReason })
    .from(passes)
    .where(and(eq(passes.customerId, input.customerId), eq(passes.status, "live")))
    .limit(1);
  if (live?.endsAt) {
    const [threads] = await tx
      .select({ count: count() })
      .from(dealerThreads)
      .where(
        and(
          eq(dealerThreads.customerId, input.customerId),
          eq(dealerThreads.counterparty, "dealer"),
        ),
      );
    return {
      on_sale: input.onSale,
      status: "live",
      live_until: passEndDate(live.endsAt, input.timezone, input.settings),
      dealers_written_to: threads?.count ?? 0,
      next_step: PASS_NEXT_STEP,
      ...(live.endAskedReason ? { waiting_for_buyer: WAITING[live.endAskedReason] } : {}),
    };
  }
  const [ended] = rows;
  if (ended?.endReason && ended.endReason !== "checkout_expired") {
    return {
      on_sale: input.onSale,
      status: "ended",
      ended_because: ENDED_BECAUSE[ended.endReason],
    };
  }
  return { on_sale: input.onSale, status: "none" };
}
