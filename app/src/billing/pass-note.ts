// What a buyer's own run is told about the Buying Pass, under "buyer_pass" in the note code
// writes (docs/pass.md, "What the model is told"): whether the pass is on sale, whether the buyer
// has one live and until which day, how many dealers have been written to, and what happens next.
// Read in the run's own scope, from rows a run may read. Facts code holds, never a model's word.
//
// Built of what this build knows: no reason a pass ended and no question waiting for the buyer,
// which the pass's end and refunds add (its fuller version of this file replaces this one, with
// these names kept).

import { and, count, eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerThreads } from "../db/schema/pass.js";
import { readBuyerPass } from "./pass-store.js";
import { type PassSettings, passEndDate } from "./pass-wording.js";

/** What happens next for a buyer whose pass is live, as the model is told it. */
export const PASS_NEXT_STEP =
  "No dealer is emailed until the buyer approves the first email, which code texts them first.";

/** The buyer's pass as the note gives it. */
export type PassForModel =
  | { on_sale: boolean; status: "none" | "ended" }
  | {
      on_sale: boolean;
      status: "live";
      /** The pass's last day on the buyer's clock, as the texts write it. */
      live_until: string;
      /** How many of the buyer's threads are with a dealer. */
      dealers_written_to: number;
      next_step: string;
    };

/**
 * The buyer's pass for the note. A pass whose row still says live after its end, which no
 * outreach is allowed for (readBuyerPass's clock), is given as ended.
 */
export async function passForModel(
  tx: Tx,
  input: { customerId: string; onSale: boolean; settings: PassSettings; timezone: string },
): Promise<PassForModel> {
  const pass = await readBuyerPass(tx, input.customerId);
  if (pass.kind === "none") {
    return { on_sale: input.onSale, status: "none" };
  }
  if (pass.kind === "ended" || pass.asOf.getTime() >= pass.endsAt.getTime()) {
    return { on_sale: input.onSale, status: "ended" };
  }
  const [threads] = await tx
    .select({ dealers: count() })
    .from(dealerThreads)
    .where(
      and(eq(dealerThreads.customerId, input.customerId), eq(dealerThreads.counterparty, "dealer")),
    );
  return {
    on_sale: input.onSale,
    status: "live",
    live_until: passEndDate(pass.endsAt, input.timezone, input.settings),
    dealers_written_to: Number(threads?.dealers ?? 0),
    next_step: PASS_NEXT_STEP,
  };
}
