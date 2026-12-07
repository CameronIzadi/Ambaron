// The one file in src/alerts/ that uses the owner role (docs/alerts.md, rules 11 and 13). The run
// role has no right to write customers.unasked_off_at or a conversation's health, so turning
// unasked texts off and on, and recording the texting provider's word on a chat, happen here and
// nowhere else. One tool reaches this file, turn_off_texts, and only through the switch made below
// (unaskedTextsSwitch), which can turn the buyer's unasked texts off and has no way to turn them on
// or to ask the provider to override its block: no tool is handed the database or systemRun. The
// customer is the scope's or the stored conversation's, never anything read from the buyer's words.
// Every query names the customer itself: row security does not apply to the owner.

import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { conversations, customers, type ProviderHealth, searches } from "../db/schema.js";
import { type Claim, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { storedPacing } from "../timers/pacing.js";
import type { UnaskedTextsSwitch } from "./types.js";
import { ALERTS_OFF_TEXT, ALERTS_ON_TEXT, CANCEL_PLAN_LINE } from "./wording.js";

/** What became of one reading of a chat's health. */
export type ChatHealthRecorded = "recorded" | "older" | "no conversation";

/**
 * Records the texting provider's word on a chat's health (docs/alerts.md, "Pacing"), under the
 * buyer's lock. The conversation is found by the provider's chat id, as a verified webhook names
 * it, or by the buyer's own thread a sent text was for; a chat id that is no conversation's, or
 * one that more than one buyer's conversations hold, writes nothing. A reading whose time is older
 * than the stored one writes nothing either, so a late delivery never overwrites a newer status;
 * one of the same time is written again, which changes nothing.
 *
 * A reading of at_risk or critical written while no stretch of pacing is in force starts one:
 * paced_since is set to our clock (`now`). Nothing else ends or starts a stretch here: a reading
 * of healthy leaves one in force as it is, and only the buyer's own text ends it (storedPacing).
 *
 * Nothing of a webhook's body reaches this but the chat's id, the status and its time.
 */
export async function recordChatHealth(
  db: Db,
  input: {
    where: { chatId: string } | { customerId: string; conversationId: string };
    status: ProviderHealth;
    updatedAt: Date;
    now: Date;
  },
): Promise<ChatHealthRecorded> {
  return systemRun(db, async (tx) => {
    const where = input.where;
    const found = await tx
      .select({ id: conversations.id, customerId: conversations.customerId })
      .from(conversations)
      .where(
        "chatId" in where
          ? eq(conversations.providerChatId, where.chatId)
          : and(
              eq(conversations.id, where.conversationId),
              eq(conversations.customerId, where.customerId),
            ),
      );
    const owner = found[0]?.customerId;
    if (!owner || found.some((row) => row.customerId !== owner)) {
      return "no conversation";
    }
    await lockCustomer(tx, owner);
    // Read under the lock: a reading or a text of the buyer's handled a moment ago is seen.
    const stretch = await storedPacing(tx, owner);
    const starts = (input.status === "at_risk" || input.status === "critical") && !stretch.inForce;
    const written = await tx
      .update(conversations)
      .set({
        providerHealth: input.status,
        providerHealthAt: input.updatedAt,
        ...(starts ? { pacedSince: input.now } : {}),
      })
      .where(
        and(
          eq(conversations.customerId, owner),
          inArray(
            conversations.id,
            found.map((row) => row.id),
          ),
          or(
            isNull(conversations.providerHealthAt),
            lte(conversations.providerHealthAt, input.updatedAt),
          ),
        ),
      )
      .returning({ id: conversations.id });
    return written.length > 0 ? "recorded" : "older";
  });
}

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
 * provider's block for one opt-out (a stop in ordinary words makes no block there at all).
 * Returns the text to send, if there is one.
 *
 * One event's key is written by one caller only: an event the opt-out gate handled never
 * reaches a model, so turn_off_texts never finds the gate's text under its key, nor the gate the
 * tool's.
 */
export async function setUnaskedTexts(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    eventId: string;
    conversationId: string;
    on: boolean;
    /**
     * Whether the confirmation that turns texts off asks the texting provider to let it through
     * the provider's block (`confirmsOptOut`). Required, so that no caller gets it by default:
     * true only from the opt-out gate, whose whole-message words include every keyword after which
     * the provider blocks the number; false from turn_off_texts, whose message reached the model
     * and so was none of those keywords, and made no block. Ignored when turning texts on.
     */
    overrideProviderBlock: boolean;
    now: Date;
    /**
     * The run's hold on the event, when the gate runs under one (the runner's scope). Renewed
     * in this owner-role transaction before anything is read, so a run that was replaced writes
     * nothing (AGENTS.md, rule 7): a stale STOP could otherwise turn alerts off after a later START.
     */
    claim?: Claim | undefined;
  },
): Promise<ActionRow | undefined> {
  return systemRun(db, async (tx) => {
    // The buyer's lock before the event's row, the one order with the deletion's door, which
    // holds the buyer's lock while it ends the buyer's events (docs/deletion.md, "The door").
    await lockCustomer(tx, input.customerId);
    if (input.claim) {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
    }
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
          : // A buyer on a paid plan who texted "cancel" may have meant the plan.
            buyer.plan !== "free"
            ? `${ALERTS_OFF_TEXT} ${CANCEL_PLAN_LINE}`
            : ALERTS_OFF_TEXT,
        // The texting provider may block a number that sent an opt-out word, so this text
        // may fail. A failure raises no second text.
        notice: true,
        // Only the gate's confirmation that turns them off: the provider blocks the number
        // after an opt-out keyword, and this asks it to let this one text through. After
        // "start" the provider's block has already lifted, so that confirmation asks nothing,
        // and a stop the model read made no block, so turn_off_texts's asks nothing either.
        ...(!input.on && input.overrideProviderBlock ? { confirmsOptOut: true } : {}),
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text that confirms the buyer's opt-out word"),
    });
    return action;
  });
}

/**
 * The narrow seam through which turn_off_texts reaches the owner's write (ToolContext.unaskedTexts),
 * as the Buying Pass's tools reach the pass through ctx.passes. Its one method turns the buyer's
 * unasked texts off, with the same write and the same confirmation under the same key as the
 * opt-out gate's `stop`, and never asks the provider to override its block. There is no way to
 * turn texts on through it: only the buyer's own START does.
 */
export function unaskedTextsSwitch(db: Db, outbox: Outbox): UnaskedTextsSwitch {
  return {
    async turnOff(input) {
      const text = await setUnaskedTexts(db, outbox, {
        ...input,
        on: false,
        overrideProviderBlock: false,
      });
      return text ? { turned: "off", text } : { turned: "already_off" };
    },
  };
}
