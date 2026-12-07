// The phone's YES for an account that has a customer of its own (docs/account.md, "The phone's
// YES"). Every account on the website has its customer from the moment it is made, and a number
// that texts a code for the first time is made a customer of its own as well (src/events/router.ts),
// a provisional one: until the YES, nothing of the number is on the account's customer, so a NO, or
// no answer at all, leaves the account exactly as it was. At the YES the number's provisional
// customer is folded into the account's: its phone, its thread, its stored texts and events and
// their fixed answers move over, and the provisional customer is removed.
//
// Only a provisional customer is folded: one that holds nothing but what a number's first texts
// make (FOLDABLE), is on Free and is not closing. A number that is another account's, with searches
// or cars or a plan of its own, is never folded into anyone's: that phone is "taken"
// (src/account/google-connect.ts answers it with a fixed line).
//
// Everything here runs in the caller's owner transaction, under the caller's locks (the cap's, the
// Google accounts', the number's customer, the account's customer, and the number's arrival lock, so
// that no text of the number is being stored under the provisional customer while it is folded).
// Nothing here reaches google_accounts; the caller does.

import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  actions,
  conversations,
  customerCards,
  customerIdentities,
  customers,
  events,
  messages,
  signinLinks,
  webSessions,
} from "../db/schema.js";
import { tablesHolding } from "./account-customer.js";

/**
 * What a number's first texts make, and all a provisional customer may hold: its phone, its card,
 * its thread and the texts in it, the events that carried them, code's fixed answers, and a
 * sign-in link or session it asked for by text.
 */
const FOLDABLE = new Set([
  "customer_identities",
  "customer_cards",
  "conversations",
  "messages",
  "events",
  "actions",
  "signin_links",
  "web_sessions",
]);

/**
 * Whether a number's customer is provisional and may be folded into an account's: on Free, not
 * closing, and holding nothing beyond FOLDABLE (no search, car, plan, pass, run, website account).
 */
export async function isFoldable(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ plan: customers.plan, closingAt: customers.closingAt })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!row || row.closingAt !== null || row.plan !== "free") {
    return false;
  }
  for (const table of await tablesHolding(tx, customerId)) {
    if (!FOLDABLE.has(table)) {
      return false;
    }
  }
  return true;
}

/**
 * Folds the provisional customer `from` into the account's customer `into`, in the caller's
 * transaction, once isFoldable(from) has said yes under the caller's locks. Returns where each of
 * `from`'s threads went: the account's thread on the same channel, made now when it had none.
 *
 * A message names its thread together with its customer (messages_conversation_id_same_customer),
 * and that key is checked at once, so a thread is not moved: the account gets a thread of its own on
 * the channel, carrying the provider's chat id and health, the texts are moved into it, and the
 * number's thread is removed once empty. A stored text to send names its thread inside its payload,
 * so that is rewritten in the same step.
 */
export async function foldPhoneCustomer(
  tx: Tx,
  input: { from: string; into: string },
): Promise<Map<string, string>> {
  const { from, into } = input;
  const moved = new Map<string, string>();
  const threads = await tx.select().from(conversations).where(eq(conversations.customerId, from));
  for (const thread of threads) {
    const kept = {
      providerChatId: thread.providerChatId,
      providerHealth: thread.providerHealth,
      providerHealthAt: thread.providerHealthAt,
      pacedSince: thread.pacedSince,
    };
    const [existing] = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.customerId, into), eq(conversations.channel, thread.channel)))
      .limit(1);
    let target: string;
    if (existing) {
      // The number's thread is the one the provider knows this phone by.
      await tx.update(conversations).set(kept).where(eq(conversations.id, existing.id));
      target = existing.id;
    } else {
      const [made] = await tx
        .insert(conversations)
        .values({ customerId: into, channel: thread.channel, createdAt: thread.createdAt, ...kept })
        .returning({ id: conversations.id });
      if (!made) {
        throw new Error("could not make the account's thread");
      }
      target = made.id;
    }
    await tx
      .update(messages)
      .set({ customerId: into, conversationId: target })
      .where(eq(messages.conversationId, thread.id));
    await tx
      .update(actions)
      .set({
        customerId: into,
        payload: sql`jsonb_set(${actions.payload}, '{conversationId}', to_jsonb(${target}::text))`,
      })
      .where(
        and(
          eq(actions.customerId, from),
          sql`${actions.payload} ->> 'conversationId' = ${thread.id}::text`,
        ),
      );
    moved.set(thread.id, target);
  }
  await tx.update(actions).set({ customerId: into }).where(eq(actions.customerId, from));
  await tx.update(events).set({ customerId: into }).where(eq(events.customerId, from));
  await tx
    .update(customerIdentities)
    .set({ customerId: into })
    .where(eq(customerIdentities.customerId, from));
  // The card: what the number's texts put on it, under what the account already holds, which wins.
  const [card] = await tx
    .select({ data: customerCards.data })
    .from(customerCards)
    .where(eq(customerCards.customerId, from))
    .limit(1);
  if (card) {
    await tx
      .insert(customerCards)
      .values({ customerId: into, data: card.data })
      .onConflictDoUpdate({
        target: customerCards.customerId,
        set: { data: sql`${JSON.stringify(card.data)}::jsonb || ${customerCards.data}` },
      });
    await tx.delete(customerCards).where(eq(customerCards.customerId, from));
  }
  // A STOP or a "don't use my conversations" said from the number holds for the account.
  const [switches] = await tx
    .select({ unaskedOffAt: customers.unaskedOffAt, improvementOffAt: customers.improvementOffAt })
    .from(customers)
    .where(eq(customers.id, from))
    .limit(1);
  if (switches) {
    await tx
      .update(customers)
      .set({
        unaskedOffAt: sql`coalesce(${customers.unaskedOffAt}, ${switches.unaskedOffAt})`,
        improvementOffAt: sql`coalesce(${customers.improvementOffAt}, ${switches.improvementOffAt})`,
      })
      .where(eq(customers.id, into));
  }
  // A sign-in the number asked for by text opened the provisional customer, which is going.
  await tx.delete(signinLinks).where(eq(signinLinks.customerId, from));
  await tx.delete(webSessions).where(eq(webSessions.customerId, from));
  await tx.delete(conversations).where(eq(conversations.customerId, from));
  await tx.delete(customers).where(eq(customers.id, from));
  return moved;
}
