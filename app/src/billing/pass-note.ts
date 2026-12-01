// What a buyer's own run is told about the Buying Pass, under "buyer_pass" in the note code
// writes (docs/pass.md, "What the model is told"): whether the pass is on sale, whether the buyer
// has one live and until which day, how many dealers have been written to, and, while none has,
// what happens next. Read in the run's own scope, from rows a run may read. Facts code holds,
// never a model's word.
//
// Built of what this build knows: no reason a pass ended and no question waiting for the buyer,
// which the pass's end and refunds add (its fuller version of this file replaces this one, with
// these names kept).

import { and, countDistinct, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerThreads, passes } from "../db/schema/pass.js";
import { actions } from "../db/schema.js";
import { readBuyerPass } from "./pass-store.js";
import { type PassSettings, passEndDate } from "./pass-wording.js";

/** What happens next for a buyer whose pass is live and no dealer has been written to. */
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
      /**
       * How many distinct dealers of the live pass have an email sending, sent or of unknown
       * outcome: the fact that says outreach has begun. Never a count of threads.
       */
      dealers_written_to: number;
      /** Given only while dealers_written_to is 0. */
      next_step?: string;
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
  const written = await dealersWrittenTo(tx, input.customerId);
  return {
    on_sale: input.onSale,
    status: "live",
    live_until: passEndDate(pass.endsAt, input.timezone, input.settings),
    dealers_written_to: written,
    ...(written === 0 ? { next_step: PASS_NEXT_STEP } : {}),
  };
}

/**
 * The distinct dealers of the buyer's live pass that an email to has gone out to, or may have:
 * an email.send action of one of the pass's dealer threads, sending, sent or unknown. An email
 * approved and not yet claimed, or one that failed, is not counted.
 */
async function dealersWrittenTo(tx: Tx, customerId: string): Promise<number> {
  const [row] = await tx
    .select({ dealers: countDistinct(dealerThreads.dealerId) })
    .from(actions)
    .innerJoin(dealerThreads, sql`${dealerThreads.id}::text = ${actions.payload} ->> 'threadId'`)
    .innerJoin(passes, eq(passes.id, dealerThreads.passId))
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "email.send"),
        inArray(actions.status, ["sending", "sent", "unknown"]),
        eq(dealerThreads.customerId, customerId),
        eq(dealerThreads.counterparty, "dealer"),
        eq(passes.customerId, customerId),
        eq(passes.status, "live"),
      ),
    );
  return Number(row?.dealers ?? 0);
}
