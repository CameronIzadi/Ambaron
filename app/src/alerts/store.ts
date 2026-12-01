// The one file in src/alerts/ that uses the owner role (docs/alerts.md, rule 11). The run role
// has no right to write customers.unasked_off_at, so turning unasked texts off and on happens
// here and nowhere else, and never from a tool. The customer is the scope's, never anything
// read from the buyer's words. Every query names the customer itself: row security does not
// apply to the owner.

import { and, eq } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { customers, searches } from "../db/schema.js";
import { type Claim, renewClaim, systemRun } from "../db/scope.js";
import { ALERTS_OFF_TEXT, ALERTS_ON_TEXT, CANCEL_PLUS_LINE } from "./wording.js";

/** The key of the one confirmation an opt-out word's event may send. */
export function optOutTextKey(eventId: string): string {
  return idempotencyKey("opt-out", eventId);
}

/**
 * Turns the buyer's unasked texts off or on and writes down the one fixed text that says so,
 * in one transaction under their lock. Asked again for the same event, it finds that text by
 * its key and changes nothing more. An opt-out word from a buyer whose unasked texts are
 * already off writes nothing and records no text: our own switch is already off and the buyer
 * was told so once, and a second confirmation would be a second request to override the
 * provider's block for one opt-out (a stop in ordinary words makes no block there at all). Returns the text to send, if there is one.
 */
export async function setUnaskedTexts(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    eventId: string;
    conversationId: string;
    on: boolean;
    now: Date;
    /**
     * The run's hold on the event, when the gate runs under one (the runner's scope). Renewed
     * first in this owner-role transaction, so a run that was replaced writes nothing
     * (AGENTS.md, rule 7): a stale STOP could otherwise turn alerts off after a later START.
     */
    claim?: Claim | undefined;
  },
): Promise<ActionRow | undefined> {
  return systemRun(db, async (tx) => {
    if (input.claim) {
      await renewClaim(tx, input.claim);
    }
    await lockCustomer(tx, input.customerId);
    const key = optOutTextKey(input.eventId);
    const done = await outbox.findByKey(tx, key);
    if (done) {
      return done;
    }
    const [buyer] = await tx
      .select({ offAt: customers.unaskedOffAt, plan: customers.plan })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);
    if (!buyer) {
      return undefined;
    }
    // Looked at only after the event's own text: a retry of the first opt-out still finds and
    // sends its confirmation, while a later opt-out word is answered in silence.
    if (!input.on && buyer.offAt) {
      return undefined;
    }
    await tx
      .update(customers)
      .set({ unaskedOffAt: input.on ? null : (buyer.offAt ?? input.now) })
      .where(eq(customers.id, input.customerId));
    if (input.on && buyer.offAt) {
      // No check ran while alerts were off, so a search's time may have passed long ago, and
      // from that time its first check after START would be found late and dropped. START is
      // recorded as a resume, here, in the same transaction, and the check counts lateness from
      // it (docs/searches.md, rule 9). The check time itself is left as it is: a time still
      // ahead runs when it comes, and one that has passed is due at the next pass.
      await tx
        .update(searches)
        .set({ resumedAt: input.now })
        .where(and(eq(searches.customerId, input.customerId), eq(searches.status, "active")));
    }
    const { action } = await outbox.record(tx, {
      customerId: input.customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId: input.conversationId,
        body: input.on
          ? ALERTS_ON_TEXT
          : // A Plus buyer who texted "cancel" may have meant the plan.
            buyer.plan === "plus"
            ? `${ALERTS_OFF_TEXT} ${CANCEL_PLUS_LINE}`
            : ALERTS_OFF_TEXT,
        // The texting provider may block a number that sent an opt-out word, so this text
        // may fail. A failure raises no second text.
        notice: true,
        // Only the confirmation that turns them off: the provider blocks the number after an
        // opt-out keyword, and this asks it to let this one text through. After "start" the
        // provider's block has already lifted, so that confirmation asks nothing.
        ...(input.on ? {} : { confirmsOptOut: true }),
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text that confirms the buyer's opt-out word"),
    });
    return action;
  });
}
