// The one file in src/billing/ that uses the owner role (docs/billing.md, rules 1 and 9). The
// run role cannot write customers.plan, nor read or write billing_accounts, so changing a
// buyer's plan and reading their provider ids happen here and nowhere else. Every query names
// the customer itself: row security does not apply to the owner.

import { eq } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { billingAccounts, customers } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { BillingChanged } from "../events/types.js";
import { BACK_TO_FREE_TEXT, NOW_PLUS_TEXT } from "./wording.js";

/** Subscription states the provider never leaves. A late word that one is active again is stale. */
const ENDED_STATES = new Set(["canceled", "incomplete_expired"]);

/** The key of the text that tells the buyer of the change one event made. */
export function planTextKey(eventId: string): string {
  return idempotencyKey("billing-changed", eventId);
}

/**
 * Applies one billing.changed event, as the owner role, in one transaction: the provider ids,
 * the plan and the text that tells the buyer, all or none. Returns that text when there is one
 * to send. A second run of the same event finds its text and changes nothing more; a text is
 * written only when the plan really changed, so two deliveries that both say "plus" send one.
 */
export async function applyPlanChange(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    eventId: string;
    change: BillingChanged;
    /** The buyer's thread, found in their own scope. */
    conversationId: string;
    now: Date;
  },
): Promise<ActionRow | undefined> {
  const { customerId, change, now } = input;
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    const key = planTextKey(input.eventId);
    const done = await outbox.findByKey(tx, key);
    if (done) {
      // An earlier run of this event changed the plan and wrote the text. Only the send is left.
      return done;
    }
    const [customer] = await tx
      .select({ plan: customers.plan })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    if (!customer) {
      return undefined;
    }
    const [account] = await tx
      .select()
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, customerId))
      .limit(1);
    if (account?.providerSubscriptionId && change.providerSubscriptionId) {
      const sameSubscription = account.providerSubscriptionId === change.providerSubscriptionId;
      // The end of a subscription that is not the one on record says nothing about the one
      // the buyer has now.
      if (change.plan === "free" && !sameSubscription) {
        return undefined;
      }
      // Deliveries can arrive out of order. One that says an ended subscription is active
      // was sent before it ended.
      if (change.plan === "plus" && sameSubscription && ENDED_STATES.has(account.status)) {
        return undefined;
      }
    }
    const ids = {
      provider: change.provider,
      providerCustomerId: change.providerCustomerId ?? account?.providerCustomerId ?? null,
      providerSubscriptionId:
        change.providerSubscriptionId ?? account?.providerSubscriptionId ?? null,
      status: change.status,
      updatedAt: now,
    };
    await tx
      .insert(billingAccounts)
      .values({ customerId, ...ids })
      .onConflictDoUpdate({ target: billingAccounts.customerId, set: ids });
    if (customer.plan === change.plan) {
      return undefined;
    }
    await tx
      .update(customers)
      .set({ plan: change.plan, planChangedAt: now })
      .where(eq(customers.id, customerId));
    const { action } = await outbox.record(tx, {
      customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId: input.conversationId,
        body: change.plan === "plus" ? NOW_PLUS_TEXT : BACK_TO_FREE_TEXT,
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text about a change of plan"),
    });
    return action;
  });
}

/** The provider's id for the buyer as a customer of theirs, when one is on record. */
export async function providerCustomerOf(
  db: Db,
  customerId: string,
): Promise<{ provider: string; providerCustomerId: string } | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        provider: billingAccounts.provider,
        providerCustomerId: billingAccounts.providerCustomerId,
      })
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, customerId))
      .limit(1),
  );
  return row?.providerCustomerId
    ? { provider: row.provider, providerCustomerId: row.providerCustomerId }
    : undefined;
}
