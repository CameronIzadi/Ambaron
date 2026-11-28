// The one file in src/billing/ that uses the owner role (docs/billing.md, rules 1 and 9). The
// run role cannot write customers.plan, nor read or write billing_accounts, so changing a
// buyer's plan and reading their provider ids happen here and nowhere else. Every query names
// the customer itself: row security does not apply to the owner.

import { and, asc, eq, isNotNull, lte, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer, lockKey } from "../db/queries.js";
import { billingAccounts, customers, type Plan } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { PlanSettings } from "./entitlements.js";
import { PaymentsError, type PresentState } from "./payments.js";
import type { BillingBuyer, ProviderChange } from "./types.js";
import { backToFreeText, nowPlusText } from "./wording.js";

/**
 * The key of the text that tells the buyer of one change of plan: the plan they were on and
 * when they came to it. Every real change starts from a different pair, and whichever path
 * applies it (an event, or a later pass that asks the provider again) gives the same key, so
 * one change can be texted once and never twice.
 */
export function planTextKey(customerId: string, from: Plan, since: Date | null): string {
  return idempotencyKey("plan-changed", customerId, from, since ? since.getTime() : "never");
}

/** What applying the provider's answer did. */
export interface PlanApplied {
  /** False when nothing was written: the binding was not the one asked about, or it was overtaken. */
  applied: boolean;
  /** The text that tells the buyer, when the plan changed. */
  text: ActionRow | undefined;
}

/**
 * Applies what the provider says of a buyer now (docs/billing.md, rule 12), as the owner role,
 * in one transaction: the provider ids, the plan, the end of any pending ask again, and the
 * text that tells the buyer, all or none. A text is written only when the plan really
 * changed, so two answers that both say "plus" send one, and an event and a later pass that
 * apply the same change send one between them (`planTextKey`).
 */
export async function applyPlanChange(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    /** The provider and its customer the answer is about: the buyer's binding must be these. */
    provider: string;
    providerCustomerId: string;
    /** What the provider said of that customer just now, asked outside this transaction. */
    present: PresentState;
    /**
     * Set by the pass that asks again: the time it claimed the ask at. The answer is applied
     * only while that claim stands, so an event that answered, or failed, meanwhile wins.
     */
    reconcileClaim?: Date | undefined;
    /** Said in the log when the answer is refused: our event's id, or nothing for the pass. */
    eventId?: string | undefined;
    /** The buyer's thread, found in their own scope. */
    conversationId: string;
    /** What the plans allow, for the text that tells the buyer. */
    settings: PlanSettings;
    now: Date;
  },
): Promise<PlanApplied> {
  const { customerId, present, now } = input;
  const refused = (why: string): PlanApplied => {
    console.warn(
      `billing: a plan answer was refused: ${why}${input.eventId ? ` (event ${input.eventId})` : ` (customer ${customerId})`}`,
    );
    return { applied: false, text: undefined };
  };
  return systemRun(db, async (tx): Promise<PlanApplied> => {
    // The binding is written under this lock too, so it cannot change while it is read here.
    await lockCustomer(tx, customerId);
    const [customer] = await tx
      .select({ plan: customers.plan, planChangedAt: customers.planChangedAt })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    if (!customer) {
      return { applied: false, text: undefined };
    }
    const [account] = await tx
      .select()
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, customerId))
      .limit(1);
    // The route matched the event to its buyer from the stored binding. Asked again here,
    // under the lock: an event raised by other means, or one stored before a binding was
    // replaced, must not change a buyer whose binding is not the event's.
    if (
      !account?.providerCustomerId ||
      account.provider !== input.provider ||
      account.providerCustomerId !== input.providerCustomerId
    ) {
      return refused("its provider customer is not the one bound to the buyer");
    }
    if (
      input.reconcileClaim &&
      account.reconcileDueAt?.getTime() !== input.reconcileClaim.getTime()
    ) {
      // An event asked the provider since this pass claimed the ask: its answer stands, or
      // it set a new time to ask again.
      return { applied: false, text: undefined };
    }
    const ids = {
      // What the provider says now, whatever any event said: deliveries come in no promised
      // order and are retried for days, so an event is only a prompt to ask.
      providerSubscriptionId: present.providerSubscriptionId ?? account.providerSubscriptionId,
      status: present.status,
      reconcileDueAt: null,
      updatedAt: now,
    };
    // A subscription is its customer's, so another buyer's row with it means the rows are
    // already wrong: refused in words, not left to the unique index to fail on every retry.
    if (
      ids.providerSubscriptionId &&
      (await subscriptionHeldByAnother(
        tx,
        customerId,
        account.provider,
        ids.providerSubscriptionId,
      ))
    ) {
      return refused("its subscription is on record for another buyer");
    }
    await tx.update(billingAccounts).set(ids).where(eq(billingAccounts.customerId, customerId));
    if (customer.plan === present.plan) {
      return { applied: true, text: undefined };
    }
    // Always later than the change before, by a millisecond if the clock has not moved, so
    // that the plan and the time it changed, which key the text, never repeat.
    const since = customer.planChangedAt;
    const changedAt =
      since && since.getTime() >= now.getTime() ? new Date(since.getTime() + 1) : now;
    await tx
      .update(customers)
      .set({ plan: present.plan, planChangedAt: changedAt })
      .where(eq(customers.id, customerId));
    const { action } = await outbox.record(tx, {
      customerId,
      kind: "message.send",
      idempotencyKey: planTextKey(customerId, customer.plan, customer.planChangedAt),
      payload: {
        conversationId: input.conversationId,
        body:
          present.plan === "plus" ? nowPlusText(input.settings) : backToFreeText(input.settings),
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text about a change of plan"),
    });
    return { applied: true, text: action };
  });
}

/**
 * Marks a buyer's plan to be asked for again at `at` (docs/billing.md, rule 12), when the
 * provider could not be asked while an event was handled. Only for the binding the event was
 * about. An earlier time already set is kept, so a second failure never puts the ask off.
 */
export async function markReconcileDue(
  db: Db,
  input: { customerId: string; provider: string; providerCustomerId: string; at: Date },
): Promise<void> {
  const at = sql`${input.at.toISOString()}::timestamptz`;
  await systemRun(db, (tx) =>
    tx
      .update(billingAccounts)
      .set({
        reconcileDueAt: sql`least(coalesce(${billingAccounts.reconcileDueAt}, ${at}), ${at})`,
      })
      .where(
        and(
          eq(billingAccounts.customerId, input.customerId),
          eq(billingAccounts.provider, input.provider),
          eq(billingAccounts.providerCustomerId, input.providerCustomerId),
        ),
      ),
  );
}

/** A buyer whose plan is due to be asked for again. */
export interface ReconcileDue {
  customerId: string;
  providerCustomerId: string;
  /** The time it was due at, which the claim compares against. */
  dueAt: Date;
}

/** Up to `limit` buyers of this provider whose plan is due to be asked for again, the longest due first. */
export async function reconcileDue(
  db: Db,
  input: { provider: string; now: Date; limit: number },
): Promise<ReconcileDue[]> {
  const rows = await systemRun(db, (tx) =>
    tx
      .select({
        customerId: billingAccounts.customerId,
        providerCustomerId: billingAccounts.providerCustomerId,
        dueAt: billingAccounts.reconcileDueAt,
      })
      .from(billingAccounts)
      .where(
        and(
          eq(billingAccounts.provider, input.provider),
          isNotNull(billingAccounts.providerCustomerId),
          lte(billingAccounts.reconcileDueAt, input.now),
        ),
      )
      .orderBy(asc(billingAccounts.reconcileDueAt))
      .limit(input.limit),
  );
  return rows.flatMap((row) =>
    row.providerCustomerId && row.dueAt
      ? [
          {
            customerId: row.customerId,
            providerCustomerId: row.providerCustomerId,
            dueAt: row.dueAt,
          },
        ]
      : [],
  );
}

/**
 * Claims one ask again before the provider is asked, by moving its time out to `until`, so two
 * passes cannot both ask, and a failed ask is already put off. Returns the claim, or undefined
 * when the time is no longer the one read (an event answered or failed meanwhile).
 */
export async function claimReconcile(
  db: Db,
  input: { customerId: string; dueAt: Date; until: Date },
): Promise<Date | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .update(billingAccounts)
      .set({ reconcileDueAt: input.until })
      .where(
        and(
          eq(billingAccounts.customerId, input.customerId),
          eq(billingAccounts.reconcileDueAt, input.dueAt),
        ),
      )
      .returning({ dueAt: billingAccounts.reconcileDueAt }),
  );
  return row?.dueAt ?? undefined;
}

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
 * Which buyer a verified delivery is about (docs/billing.md, rule 8), asked before its event
 * is raised, so that the event the router stores names that buyer. The stored binding of its
 * provider customer decides it, and nothing else: a delivery for a provider customer bound to
 * nobody is about nobody, whatever its client reference or metadata say.
 */
export async function buyerForChange(db: Db, change: ProviderChange): Promise<BillingBuyer> {
  const providerCustomerId = change.providerCustomerId;
  if (!providerCustomerId) {
    return { kind: "unknown", reason: "an event that names no provider customer" };
  }
  return systemRun(db, async (tx): Promise<BillingBuyer> => {
    const [holder, second] = await holdersOf(tx, change.provider, providerCustomerId);
    if (second) {
      return { kind: "refused", reason: "its provider customer is on record for two buyers" };
    }
    if (!holder) {
      return {
        kind: "unknown",
        reason: "an event for a provider customer that no buyer of ours is bound to",
      };
    }
    return { kind: "buyer", event: { ...change, customerId: holder.customerId } };
  });
}

/**
 * Stores the provider customer the provider made for this buyer as the buyer's binding, the
 * one place a binding is written (docs/billing.md, rule 8), and returns the binding in force.
 * The provider was asked outside any transaction; if another ask stored one for this buyer
 * meanwhile, that one is kept and returned, and the spare at the provider is left unused. A
 * binding of another provider's, whose ids mean nothing to this one, is replaced.
 */
export async function bindProviderCustomer(
  db: Db,
  input: { customerId: string; provider: string; providerCustomerId: string; now: Date },
): Promise<string> {
  const { customerId, provider, providerCustomerId } = input;
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    // Two buyers handed one provider customer would hold different buyers' locks, so they
    // take turns on it as well. Always taken after the buyer's, so two cannot wait on each other.
    await lockKey(tx, providerCustomerKey(provider, providerCustomerId));
    const [own] = await tx
      .select({ provider: billingAccounts.provider, id: billingAccounts.providerCustomerId })
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, customerId))
      .limit(1);
    if (own?.id && own.provider === provider) {
      return own.id;
    }
    const holders = await holdersOf(tx, provider, providerCustomerId);
    if (holders.some((holder) => holder.customerId !== customerId)) {
      // The provider gave us a customer that is already another buyer's. Refused in fixed
      // words rather than left to the unique index, and no checkout is made.
      throw new PaymentsError("the provider's customer is on record for another buyer");
    }
    const binding = {
      provider,
      providerCustomerId,
      providerSubscriptionId: null,
      status: "none",
      reconcileDueAt: null,
      updatedAt: input.now,
    };
    await tx
      .insert(billingAccounts)
      .values({ customerId, ...binding })
      .onConflictDoUpdate({ target: billingAccounts.customerId, set: binding });
    return providerCustomerId;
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
