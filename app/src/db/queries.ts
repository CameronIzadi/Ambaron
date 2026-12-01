import { and, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Tx } from "./client.js";
import {
  approvals,
  type Channel,
  conversations,
  customerIdentities,
  customers,
  messages,
} from "./schema.js";

/** Ends every unused approval link for an action, so it can no longer be approved. */
export async function endApprovals(tx: Tx, actionId: string, now: Date): Promise<void> {
  await tx
    .update(approvals)
    .set({ expiresAt: now })
    .where(
      and(eq(approvals.actionId, actionId), isNull(approvals.usedAt), gt(approvals.expiresAt, now)),
    );
}

/**
 * Makes transactions that decide something for one customer take turns. The lock is held
 * until the transaction ends. Two requests that arrive together then see each other's
 * result, instead of both finding nothing and both going ahead. Taking it first, before
 * any row is touched, also keeps a tap on an approval link and a newer request that
 * replaces it from locking each other out.
 */
export async function lockCustomer(tx: Tx, customerId: string): Promise<void> {
  await lockKey(tx, customerId);
}

/**
 * Makes one buyer's events take their arrival numbers and become visible in the same order.
 * The router takes it before an event is inserted, and it is held until that event's
 * transaction commits. Without it, two deliveries in overlapping transactions are numbered in
 * the order they insert while the higher number can commit first, and a run that looks in
 * between takes the later event for the buyer's oldest (rule 7).
 *
 * It is a key of its own and not the buyer's ordinary lock: that one is held by runs, tools
 * and approval taps, and the router must never wait on a transaction that could itself be
 * waiting on the router. Only the router takes this key, and after it the router's
 * transaction writes only its own new event row (the foreign key on that row reads the
 * customer's row with a share lock, which no ordinary update of that row refuses).
 */
export async function lockArrival(tx: Tx, customerId: string): Promise<void> {
  // One spelling for one buyer: the database reads an id in either case of letter as the
  // same buyer, and a key spelled two ways would be two locks.
  await lockKey(tx, `arrival:${customerId.toLowerCase()}`);
}

/** The same kind of lock on any name, held until the transaction ends. */
export async function lockKey(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** The buyer's verified phone number, or undefined if the buyer has none on file. Call inside the buyer's scope. */
export async function customerPhone(tx: Tx): Promise<string | undefined> {
  const [row] = await tx
    .select({ value: customerIdentities.value })
    .from(customerIdentities)
    .where(and(eq(customerIdentities.kind, "phone"), isNotNull(customerIdentities.verifiedAt)))
    .limit(1);
  return row?.value;
}

/**
 * Whether the buyer's thread holds a text of Ambaron's that is stored as sent. A text with photos
 * or a web address is never the first one: Linq's guidance is that a first message holds
 * neither, and its API refuses a link in the first message of a new chat.
 */
export async function threadHasOurText(tx: Tx, conversationId: string): Promise<boolean> {
  const [earlier] = await tx
    .select({ seq: messages.seq })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "out")))
    .limit(1);
  return earlier !== undefined;
}

/**
 * The thread between Ambaron and the customer on one channel. Created on first use.
 * With no channel given, the thread the buyer used most recently, or iMessage for a new customer.
 *
 * Every lookup names the customer, though in a run's scope row security already holds it to
 * them: owner-role code calls this too (the Buying Pass's notices, the outbox's notices, a
 * run's give-up), and row security does not apply to the owner, so without the customer in the
 * query it would find whichever buyer texted last.
 */
export async function ensureCustomerConversation(
  tx: Tx,
  customerId: string,
  channel?: Channel,
): Promise<string> {
  if (!channel) {
    const [latest] = await tx
      .select({ conversationId: messages.conversationId })
      .from(messages)
      .where(and(eq(messages.customerId, customerId), eq(messages.direction, "in")))
      .orderBy(desc(messages.seq))
      .limit(1);
    if (latest) {
      return latest.conversationId;
    }
  }
  const wanted: Channel = channel ?? "imessage";
  const [existing] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.customerId, customerId), eq(conversations.channel, wanted)))
    .limit(1);
  if (existing) {
    return existing.id;
  }
  const [created] = await tx
    .insert(conversations)
    .values({ customerId, channel: wanted })
    .onConflictDoNothing({ target: [conversations.customerId, conversations.channel] })
    .returning({ id: conversations.id });
  if (created) {
    return created.id;
  }
  const [raced] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.customerId, customerId), eq(conversations.channel, wanted)))
    .limit(1);
  if (!raced) {
    throw new Error("could not create the customer conversation");
  }
  return raced.id;
}

/**
 * Turns the use of one customer's conversations to improve Ambaron off or on. While it is
 * off, no run_steps rows are written for the buyer's runs. The buyer's messages are still stored: they
 * are their conversation and what Ambaron remembers.
 *
 * Call it in a transaction of the owner role, from the settings page the buyer signs in to. The
 * run role has no right to write this column, so nothing a model does can change it.
 * Returns false when there is no such customer.
 */
export async function setImprovementUse(
  tx: Tx,
  customerId: string,
  on: boolean,
  now: Date,
): Promise<boolean> {
  const [buyer] = await tx
    .select({ offAt: customers.improvementOffAt })
    .from(customers)
    .where(eq(customers.id, customerId))
    .for("update");
  if (!buyer) {
    return false;
  }
  // Asked twice to switch it off, the first time stays on record.
  const offAt = on ? null : (buyer.offAt ?? now);
  await tx.update(customers).set({ improvementOffAt: offAt }).where(eq(customers.id, customerId));
  return true;
}
