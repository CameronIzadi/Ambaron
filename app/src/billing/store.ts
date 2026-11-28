// The one file in src/billing/ that uses the owner role (docs/billing.md, rules 1 and 9). The
// run role cannot write customers.plan, nor read or write billing_accounts, so changing a
// buyer's plan and reading their provider ids happen here and nowhere else. Every query names
// the customer itself: row security does not apply to the owner.

import { and, eq } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer, lockKey } from "../db/queries.js";
import { billingAccounts, customers, type Plan } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { BillingChanged } from "../events/types.js";
import type { PlanSettings } from "./entitlements.js";
import type { PresentState } from "./payments.js";
import type { BillingBuyer, BillingClaim } from "./types.js";
import { backToFreeText, nowPlusText } from "./wording.js";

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
    /**
     * What the provider said of the event's customer just now, asked outside this
     * transaction. When it is given it is applied, and the event's own word is not; when it
     * is not (the provider could not be asked), the event's word is applied under guards.
     */
    present?: PresentState | undefined;
    /** The buyer's thread, found in their own scope. */
    conversationId: string;
    /** What the plans allow, for the text that tells the buyer. */
    settings: PlanSettings;
    now: Date;
  },
): Promise<ActionRow | undefined> {
  const { customerId, change, present, now } = input;
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    const providerCustomerId = change.providerCustomerId;
    if (providerCustomerId) {
      // Two buyers' events that both claim one unbound provider customer hold different
      // buyers' locks, so they take turns on the provider customer as well. Always taken
      // after the buyer's, so two events cannot wait on each other.
      await lockKey(tx, providerCustomerKey(change.provider, providerCustomerId));
    }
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
    // The route matched the event to its buyer from the stored rows; asked again here, under
    // the locks, because another event may have bound either of them since.
    const refused = await bindingRefused(tx, customerId, change);
    if (refused) {
      console.warn(`billing: a plan event was refused: ${refused} (event ${input.eventId})`);
      return undefined;
    }
    const [account] = await tx
      .select()
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, customerId))
      .limit(1);
    const target = present
      ? {
          // What the provider says now, whatever the event itself claimed: deliveries come in
          // no promised order and are retried for days, so the event is only a prompt to ask.
          plan: present.plan,
          providerSubscriptionId:
            present.providerSubscriptionId ?? account?.providerSubscriptionId ?? null,
          status: present.status,
        }
      : fromEventItself(change, account);
    if (!target) {
      return undefined;
    }
    const ids = {
      provider: change.provider,
      providerCustomerId: change.providerCustomerId ?? account?.providerCustomerId ?? null,
      providerSubscriptionId: target.providerSubscriptionId,
      status: target.status,
      updatedAt: now,
    };
    // A subscription is its customer's, so another buyer's row with it means the rows are
    // already wrong: refused in words, not left to the unique index to fail on every retry.
    if (
      ids.providerSubscriptionId &&
      (await subscriptionHeldByAnother(tx, customerId, ids.provider, ids.providerSubscriptionId))
    ) {
      console.warn(
        `billing: a plan event was refused: its subscription is on record for another buyer (event ${input.eventId})`,
      );
      return undefined;
    }
    await tx
      .insert(billingAccounts)
      .values({ customerId, ...ids })
      .onConflictDoUpdate({ target: billingAccounts.customerId, set: ids });
    if (customer.plan === target.plan) {
      return undefined;
    }
    await tx
      .update(customers)
      .set({ plan: target.plan, planChangedAt: now })
      .where(eq(customers.id, customerId));
    const { action } = await outbox.record(tx, {
      customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId: input.conversationId,
        body: target.plan === "plus" ? nowPlusText(input.settings) : backToFreeText(input.settings),
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text about a change of plan"),
    });
    return action;
  });
}

/**
 * The plan the event's own word gives, when the provider could not be asked what it says now,
 * or undefined when that word is stale by what is on record. These guards were all there was
 * before the provider was asked; they catch the plain cases and not every order of arrival.
 */
function fromEventItself(
  change: BillingChanged,
  account: typeof billingAccounts.$inferSelect | undefined,
): { plan: Plan; providerSubscriptionId: string | null; status: string } | undefined {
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
  return {
    plan: change.plan,
    providerSubscriptionId:
      change.providerSubscriptionId ?? account?.providerSubscriptionId ?? null,
    status: change.status,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The name of the lock on one provider customer, so that binding it takes turns. */
function providerCustomerKey(provider: string, providerCustomerId: string): string {
  return `billing-provider-customer:${provider}:${providerCustomerId}`;
}

/** The buyers a provider customer is on record for. More than one is never written here. */
async function holdersOf(tx: Tx, provider: string, providerCustomerId: string) {
  return tx
    .select({ customerId: billingAccounts.customerId })
    .from(billingAccounts)
    .where(
      and(
        eq(billingAccounts.provider, provider),
        eq(billingAccounts.providerCustomerId, providerCustomerId),
      ),
    )
    .limit(2);
}

async function subscriptionHeldByAnother(
  tx: Tx,
  customerId: string,
  provider: string,
  providerSubscriptionId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ customerId: billingAccounts.customerId })
    .from(billingAccounts)
    .where(
      and(
        eq(billingAccounts.provider, provider),
        eq(billingAccounts.providerSubscriptionId, providerSubscriptionId),
      ),
    )
    .limit(2);
  return rows.some((row) => row.customerId !== customerId);
}

/**
 * Why this buyer may not take this event's provider customer, or undefined when they may: a
 * provider customer belongs to at most one buyer and a buyer has at most one (docs/billing.md,
 * rule 8). Call under the buyer's lock and the provider customer's.
 */
async function bindingRefused(
  tx: Tx,
  customerId: string,
  change: BillingChanged,
): Promise<string | undefined> {
  if (!change.providerCustomerId) {
    return "it names no provider customer";
  }
  const holders = await holdersOf(tx, change.provider, change.providerCustomerId);
  if (holders.some((holder) => holder.customerId !== customerId)) {
    return "its provider customer is bound to another buyer";
  }
  const [own] = await tx
    .select({ provider: billingAccounts.provider, id: billingAccounts.providerCustomerId })
    .from(billingAccounts)
    .where(eq(billingAccounts.customerId, customerId))
    .limit(1);
  if (own?.id && (own.provider !== change.provider || own.id !== change.providerCustomerId)) {
    return "the buyer is bound to another provider customer";
  }
  return undefined;
}

/**
 * Which buyer a verified delivery is about (docs/billing.md, rule 8), asked before its event
 * is raised, so that the event the router stores names that buyer. The stored row for the
 * provider's customer decides it; the id of ours the delivery carries only binds an unbound
 * provider customer to a buyer who has none, and is refused when it names anyone else.
 */
export async function buyerForClaim(db: Db, claim: BillingClaim): Promise<BillingBuyer> {
  const { claimedCustomer, ...change } = claim;
  const providerCustomerId = change.providerCustomerId;
  if (!providerCustomerId) {
    return { kind: "unknown", reason: "an event that names no provider customer" };
  }
  return systemRun(db, async (tx): Promise<BillingBuyer> => {
    const holders = await holdersOf(tx, change.provider, providerCustomerId);
    const [holder, second] = holders;
    if (second) {
      return { kind: "refused", reason: "its provider customer is on record for two buyers" };
    }
    if (holder) {
      if (claimedCustomer !== undefined && claimedCustomer !== holder.customerId) {
        return {
          kind: "refused",
          reason: "it names another buyer than the one its provider customer is bound to",
        };
      }
      return { kind: "buyer", event: { ...change, customerId: holder.customerId } };
    }
    if (!claimedCustomer || !UUID.test(claimedCustomer)) {
      return { kind: "unknown", reason: "an event that names no customer of ours" };
    }
    const [own] = await tx
      .select({ provider: billingAccounts.provider, id: billingAccounts.providerCustomerId })
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, claimedCustomer))
      .limit(1);
    if (own?.id) {
      return {
        kind: "refused",
        reason: "the buyer it names is bound to another provider customer",
      };
    }
    // A buyer we do not have is the router's to drop, as for any event of our own code.
    return { kind: "buyer", event: { ...change, customerId: claimedCustomer } };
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
