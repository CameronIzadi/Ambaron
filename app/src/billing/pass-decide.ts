// One decision an event about a buyer's ask for the Buying Pass (docs/pass.md, "One decision an
// event"). start_buying_pass decides once for the event, under one key whatever the ordinal of the
// call: the ask, the text that says what was decided, and (for an offer) the offered pass are
// written by owner code in one transaction, under the buyer's lock and with the event's claim
// renewed, so a crash on either side leaves all of them or none. A second call or a retry finds
// the text by its key and reports what it says. The offer's own transaction is storeOffer's
// (src/billing/pass-store.ts), given the reach to count again and the ask to write beside it by
// Passes.offer; every other outcome's is recordPassDecision here.

import type { ActionRow, Outbox } from "../actions/outbox.js";
import type { MessagePayload } from "../actions/payloads.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import type { PassAskOutcome } from "../db/schema/pass.js";
import { type Claim, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { eventArrival, recordPassAskIn, type StoredReach } from "./pass-asks.js";

/** What code decided about one ask, as the text that says it carries (MessagePayload). */
export type PassDecision = NonNullable<MessagePayload["passDecision"]>;

/** The decision's outcome as the ask is recorded under it. */
export const OUTCOME_OF: Readonly<Record<PassDecision, PassAskOutcome>> = {
  offer: "offered",
  too_few_dealers: "too_few_dealers",
  not_in_state: "not_in_state",
  not_on_sale: "not_on_sale",
};

/**
 * The key of the event's one decision about the pass: the key of its text and of its ask. The
 * same for every call of start_buying_pass in the event, so none can make a second decision.
 */
export function passDecisionKey(eventId: string): string {
  return idempotencyKey("event", eventId, "start_buying_pass", "decision");
}

/** The ask, as it is recorded with a decision. */
export interface DecisionAsk {
  /** The search whose cars were counted, or the buyer's latest when none was. */
  searchId: string;
  /** The ZIP code the pass is sold by (passZipOf). */
  zip: string;
  at: Date;
  reach?: StoredReach | undefined;
}

/**
 * Records a decision that is not an offer (too few dealers, not in the state, not on sale): the
 * ask and, with `text`, the text that says so, in one owner transaction. The buyer's lock is taken
 * first and the event's claim renewed after it (ClaimLost when another run has the event), the one
 * order with the deletion's door (docs/deletion.md, "The door"). When
 * the event's decision is already recorded, nothing is written and its text is handed back.
 * Without `text` (no more texts may go in the run) only the ask is recorded.
 */
export async function recordPassDecision(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    claim: Claim | undefined;
    eventId: string;
    runId: string;
    conversationId: string;
    decision: Exclude<PassDecision, "offer">;
    ask: DecisionAsk;
    text?: { body: string } | undefined;
  },
): Promise<{ action?: ActionRow | undefined; earlier: boolean }> {
  const key = passDecisionKey(input.eventId);
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    if (input.claim) {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
    }
    const earlier = await outbox.findByKey(tx, key);
    if (earlier) {
      return { action: earlier, earlier: true };
    }
    await recordPassAskIn(tx, {
      customerId: input.customerId,
      searchId: input.ask.searchId,
      zip: input.ask.zip,
      outcome: OUTCOME_OF[input.decision],
      key,
      arrival: await eventArrival(tx, input.eventId),
      at: input.ask.at,
      reach: input.ask.reach,
    });
    if (!input.text) {
      return { earlier: false };
    }
    const { action } = await outbox.record(tx, {
      customerId: input.customerId,
      runId: input.runId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId: input.conversationId,
        body: input.text.body,
        passDecision: input.decision,
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text that answers an ask for a Buying Pass"),
    });
    return { action, earlier: false };
  });
}
