// The one file in src/billing/ that uses the owner role (docs/billing.md, rules 1 and 9). The
// run role cannot write customers.plan, nor read or write billing_accounts, so changing a
// buyer's plan and reading their provider ids happen here and nowhere else. Every query names
// the customer itself: row security does not apply to the owner.

import { and, asc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer, lockKey } from "../db/queries.js";
import { passCredits } from "../db/schema/pass.js";
import { billingAccounts, customers, type Plan, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { isClosing, notClosing } from "../deletion/closing.js";
import type { PlanSettings } from "./entitlements.js";
import { PaymentsError, type PresentState } from "./payments.js";
import { type PlanTerm, readPlanTerm } from "./prices.js";
import { readStanding } from "./standing.js";
import { readStoredStatus, type StoredStatus } from "./status.js";
import type { BillingBuyer, ProviderChange } from "./types.js";
import { backToFreeText, nowPaidText, type SearchesAtFree } from "./wording.js";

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
  /**
   * False when nothing was written: the binding was not the one asked about, or a later ask
   * has started since this one did.
   */
  applied: boolean;
  /** The text that tells the buyer, when the plan changed. */
  text: ActionRow | undefined;
}

/** The binding an ask is about: the buyer, and the provider customer they are bound to. */
export interface LookupTarget {
  customerId: string;
  provider: string;
  providerCustomerId: string;
}

/** Only the row of this buyer, and only while it is still bound to this provider customer. */
function boundRow(target: LookupTarget) {
  return and(
    eq(billingAccounts.customerId, target.customerId),
    eq(billingAccounts.provider, target.provider),
    eq(billingAccounts.providerCustomerId, target.providerCustomerId),
  );
}

/** `reconcile_due_at` set to `at`, or kept when it is already set earlier. */
function dueBy(at: Date) {
  const time = sql`${at.toISOString()}::timestamptz`;
  return sql`least(coalesce(${billingAccounts.reconcileDueAt}, ${time}), ${time})`;
}

/**
 * Starts one ask of the provider for a buyer's plan (docs/billing.md, rule 12), as the owner
 * role under the buyer's lock, before the provider is asked: moves `lookup_seq` on by one and
 * makes sure an ask again is owed by `due` at the latest. Returns the new number, which the
 * answer must still find to be applied, or undefined when the buyer is not bound to this
 * provider customer. From here, unless this ask's answer is applied, housekeeping asks again.
 */
export async function startLookup(
  db: Db,
  input: LookupTarget & { due: Date },
): Promise<number | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(billingAccounts)
      .set({
        lookupSeq: sql`${billingAccounts.lookupSeq} + 1`,
        reconcileDueAt: dueBy(input.due),
      })
      .where(boundRow(input))
      .returning({ lookupSeq: billingAccounts.lookupSeq });
    return row?.lookupSeq;
  });
}

/**
 * Starts the ask of the housekeeping pass for a buyer whose ask again is due: as
 * `startLookup`, but only while it is still due at `now`, and with the time moved out to
 * `until` rather than kept, so two passes cannot both ask and a failed ask is already put
 * off. Returns the new number, or undefined when it is no longer due (an ask meanwhile
 * answered) or the binding has changed.
 */
export async function claimLookup(
  db: Db,
  input: LookupTarget & { now: Date; until: Date },
): Promise<number | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(billingAccounts)
      .set({ lookupSeq: sql`${billingAccounts.lookupSeq} + 1`, reconcileDueAt: input.until })
      .where(and(boundRow(input), lte(billingAccounts.reconcileDueAt, input.now)))
      .returning({ lookupSeq: billingAccounts.lookupSeq });
    return row?.lookupSeq;
  });
}

/**
 * Applies what the provider says of a buyer now (docs/billing.md, rule 12), as the owner role,
 * in one transaction: the provider ids, the plan, the end of any pending ask again, and the
 * text that tells the buyer, all or none. Only the answer of the latest ask started is
 * applied: when `lookup_seq` has moved on since this ask started, the answer is dropped and
 * nothing is cleared, since the later ask applies its own or leaves its own obligation. A
 * text is written only when the plan really changed, so two answers that both name one plan
 * send one, and an event and a later pass that apply the same change send one between them
 * (`planTextKey`).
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
     * The number `startLookup` or `claimLookup` gave this ask before the provider was asked.
     * The answer is applied only while the stored number is still this one.
     */
    lookupSeq: number;
    /** Said in the log when the answer is refused: our event's id, or nothing for the pass. */
    eventId?: string | undefined;
    /** The buyer's thread, found in their own scope. */
    conversationId: string;
    /** What the plans allow, for the text that tells the buyer. */
    settings: PlanSettings;
    /**
     * Whether alerts can reach the buyer by email, asked in this transaction (BillingDeps.alertsByMail).
     * Left out, the text that the plan ended promises no email.
     */
    alertsByMail?: ((tx: Tx, customerId: string) => Promise<boolean>) | undefined;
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
      .select({
        plan: customers.plan,
        planChangedAt: customers.planChangedAt,
        closingAt: customers.closingAt,
      })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    // A buyer whose deletion has closed the door: nothing is changed or texted (docs/deletion.md).
    if (!customer || customer.closingAt) {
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
    if (account.lookupSeq !== input.lookupSeq) {
      // A later ask has started since this one did, so this answer may be older than the
      // provider's state now. The later ask applies its own answer or, if it fails, leaves
      // the ask again it set; clearing that here would leave nothing to ask again.
      console.info(
        `billing: a plan answer was dropped because a later ask has started${input.eventId ? ` (event ${input.eventId})` : ` (customer ${customerId})`}`,
      );
      return { applied: false, text: undefined };
    }
    const ids = {
      // What the provider says now, whatever any event said: deliveries come in no promised
      // order and are retried for days, so an event is only a prompt to ask.
      providerSubscriptionId: present.providerSubscriptionId ?? account.providerSubscriptionId,
      status: present.status,
      // Of the same subscription as the status, and from the same answer, so the account page
      // never shows the end of one subscription beside the state of another.
      endsAtPeriodEnd: present.endsAtPeriodEnd,
      periodEndsAt: present.periodEndsAt,
      // The term of the plan's price, from the same answer: null while it gives no plan.
      planTerm: present.plan === "free" ? null : (present.term ?? null),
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
          present.plan === "free"
            ? backToFreeText(
                input.settings,
                await searchesAtFree(tx, customerId, {
                  settings: input.settings,
                  // Stripe stopped retrying a failed payment, or paused the subscription: it is
                  // still open and may go on, so it has not ended.
                  ended: present.status !== "unpaid" && present.status !== "paused",
                  alertsByMail: input.alertsByMail,
                }),
              )
            : nowPaidText(present.plan),
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text about a change of plan"),
    });
    return { applied: true, text: action };
  });
}

/**
 * The stored rows the text that a plan ended is written from, read under the lock that changes the
 * plan and after the plan is written: what still lets the buyer text (a running grant, a live
 * Buying Pass), the way their alerts go now as channelOf decides it (src/alerts/channel.ts), and
 * their active and paused searches, with how many of the oldest active ones inside Free's limit
 * the check will run and tell them about (src/searches/check.ts counts the limit oldest first, and
 * holds a search whose emails were stopped, or every search of a buyer who stopped all email or
 * said STOP).
 */
async function searchesAtFree(
  tx: Tx,
  customerId: string,
  input: {
    settings: PlanSettings;
    ended: boolean;
    alertsByMail: ((tx: Tx, customerId: string) => Promise<boolean>) | undefined;
  },
): Promise<SearchesAtFree> {
  const standing = await readStanding(tx, customerId);
  const stillTexts =
    standing?.grant.kind === "live"
      ? ("grant" as const)
      : standing?.pass.kind === "live"
        ? ("pass" as const)
        : undefined;
  const [buyer] = await tx
    .select({ mailOffAt: customers.mailOffAt, unaskedOffAt: customers.unaskedOffAt })
    .from(customers)
    .where(eq(customers.id, customerId));
  const alertsBy: SearchesAtFree["alertsBy"] =
    stillTexts === "pass"
      ? buyer?.unaskedOffAt
        ? "none"
        : "text"
      : input.alertsByMail && !buyer?.mailOffAt && (await input.alertsByMail(tx, customerId))
        ? "mail"
        : "none";
  const rows = await tx
    .select({ status: searches.status, mailOffAt: searches.mailOffAt })
    .from(searches)
    .where(
      and(
        eq(searches.customerId, customerId),
        or(eq(searches.status, "active"), eq(searches.status, "paused")),
      ),
    )
    .orderBy(asc(searches.createdAt), asc(searches.id));
  const active = rows.filter((row) => row.status === "active");
  const inLimit = active.slice(0, input.settings.SEARCHES_MAX_FREE);
  const running =
    alertsBy === "none"
      ? 0
      : alertsBy === "mail"
        ? inLimit.filter((row) => row.mailOffAt === null).length
        : inLimit.length;
  return {
    active: active.length,
    paused: rows.length - active.length,
    running,
    alertsBy,
    stillTexts,
    ended: input.ended,
  };
}

/** A buyer whose plan is due to be asked for again. */
export interface ReconcileDue {
  customerId: string;
  providerCustomerId: string;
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
      })
      .from(billingAccounts)
      .where(
        and(
          eq(billingAccounts.provider, input.provider),
          isNotNull(billingAccounts.providerCustomerId),
          lte(billingAccounts.reconcileDueAt, input.now),
          // The provider is asked nothing about a buyer being deleted (docs/deletion.md).
          notClosing(billingAccounts.customerId),
        ),
      )
      .orderBy(asc(billingAccounts.reconcileDueAt))
      .limit(input.limit),
  );
  return rows.flatMap((row) =>
    row.providerCustomerId
      ? [{ customerId: row.customerId, providerCustomerId: row.providerCustomerId }]
      : [],
  );
}

/** Why no provider customer was bound: the buyer's deletion has closed the door. Fixed words. */
export const BINDING_REFUSED_CLOSING =
  "the buyer's account is being deleted, so no provider customer is bound to it";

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
 *
 * In the same step, under the buyer's lock, the buyer is owed an ask of the provider by
 * `owedBy` at the latest, and `lookup_seq` moves on (docs/billing.md, rule 12). So a delivery
 * that is acknowledged and then never handled (its event dropped after three failures) still
 * leaves housekeeping an ask to make; and an ask that started before this delivery arrived,
 * whose answer may be older than what the delivery is about, is not applied.
 */
export async function buyerForChange(
  db: Db,
  change: ProviderChange,
  owedBy: Date,
): Promise<BillingBuyer> {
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
    await lockCustomer(tx, holder.customerId);
    // A buyer being deleted is answered as nobody, and nothing of the delivery is stored
    // (docs/deletion.md). The door takes the same lock.
    if (await isClosing(tx, holder.customerId)) {
      return {
        kind: "unknown",
        reason: "an event for a provider customer that no buyer of ours is bound to",
      };
    }
    // Asked again under the lock, in the update itself: a binding replaced since the read
    // above is not this delivery's buyer.
    const [owed] = await tx
      .update(billingAccounts)
      .set({ lookupSeq: sql`${billingAccounts.lookupSeq} + 1`, reconcileDueAt: dueBy(owedBy) })
      .where(
        boundRow({ customerId: holder.customerId, provider: change.provider, providerCustomerId }),
      )
      .returning({ customerId: billingAccounts.customerId });
    if (!owed) {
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
    // A buyer being deleted gets no binding after the door (docs/deletion.md): the deletion's
    // provider step may already have found none, and the rows would then take the binding and leave
    // the provider's customer. The door takes the same lock.
    if (await isClosing(tx, customerId)) {
      throw new PaymentsError(BINDING_REFUSED_CLOSING);
    }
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
      // A binding of another provider's that is replaced takes none of its facts along, and
      // none of its checkouts or card set-ups: their ids mean nothing to the new provider.
      endsAtPeriodEnd: false,
      periodEndsAt: null,
      planTerm: null,
      planCheckoutId: null,
      planCheckoutExpiresAt: null,
      planCheckoutPrice: null,
      cardSetupId: null,
      cardSetupAppliedAt: null,
      changePendingUntil: null,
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

/**
 * Which buyer a provider customer is bound to, for a delivery about a card set-up
 * (docs/billing.md, "The webhook"), or undefined when nobody is, or when two are (which the
 * binding never writes). Unlike `buyerForChange`, it marks no ask owed and leaves `lookup_seq`
 * as it is: a card set-up says nothing of the plan, and moving the number on would drop the
 * answer of an ask in flight for nothing.
 */
export async function buyerOfProviderCustomer(
  db: Db,
  input: { provider: string; providerCustomerId: string },
): Promise<string | undefined> {
  const [holder, second] = await systemRun(db, (tx) =>
    holdersOf(tx, input.provider, input.providerCustomerId),
  );
  return holder && !second ? holder.customerId : undefined;
}

/** What the account page shows of a buyer's billing, as stored (src/billing/plan-management.ts). */
export interface StoredPlanBilling {
  hasProviderCustomer: boolean;
  status: StoredStatus;
  endsAtPeriodEnd: boolean;
  periodEndsAt: Date | undefined;
  /** The term of the plan's price when last asked: null when none gives a plan. */
  term: PlanTerm | null;
  /** An ask of the provider is owed (`reconcile_due_at` is set), so what is stored may be behind. */
  checking: boolean;
}

/**
 * The buyer's billing row as the account page shows it, as the owner role, since the run role
 * cannot read the table. A row of another provider's, or none, is shown as no provider customer
 * and nothing else: its ids and its facts mean nothing to the provider in use.
 */
export async function storedPlanBilling(
  db: Db,
  input: { customerId: string; provider: string },
): Promise<StoredPlanBilling> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        provider: billingAccounts.provider,
        providerCustomerId: billingAccounts.providerCustomerId,
        status: billingAccounts.status,
        endsAtPeriodEnd: billingAccounts.endsAtPeriodEnd,
        periodEndsAt: billingAccounts.periodEndsAt,
        planTerm: billingAccounts.planTerm,
        reconcileDueAt: billingAccounts.reconcileDueAt,
      })
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, input.customerId))
      .limit(1),
  );
  if (!row?.providerCustomerId || row.provider !== input.provider) {
    return {
      hasProviderCustomer: false,
      status: "none",
      endsAtPeriodEnd: false,
      periodEndsAt: undefined,
      term: null,
      checking: false,
    };
  }
  // Only an applied answer writes the column, so it holds one of the states the code knows. A word
  // that is not one (a development database written by older code) is its own named case, read by
  // `storedStatusMeaning` as nothing the provider said, and logged.
  const status = readStoredStatus(row.status);
  if (status === "unrecognised") {
    console.warn(
      `billing: a stored subscription state is not one this code knows, so it is read as unrecognised until the provider is asked (customer ${input.customerId})`,
    );
  }
  return {
    hasProviderCustomer: true,
    status,
    endsAtPeriodEnd: row.endsAtPeriodEnd,
    periodEndsAt: row.periodEndsAt ?? undefined,
    // The column's CHECK holds it to the two words or null.
    term: readPlanTerm(row.planTerm) ?? null,
    checking: row.reconcileDueAt !== null,
  };
}

/**
 * Marks an ask of the provider owed by `due` at the latest, without moving `lookup_seq` on:
 * for a request to the provider whose outcome is unknown, after the read that followed it showed
 * no change and so cleared the obligation. The request may still land, and housekeeping must
 * ask again; an ask in flight is not dropped for it.
 */
export async function markAskOwed(db: Db, input: LookupTarget & { due: Date }): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    await tx
      .update(billingAccounts)
      .set({ reconcileDueAt: dueBy(input.due) })
      .where(boundRow(input));
  });
}

/**
 * Claims the right to send one change of a plan to the provider for this buyer (a cancel or a
 * keep), under the buyer's lock: only while no other claim stands (`change_pending_until` is
 * null or has passed) and the binding is the one asked about. True when this claim was taken;
 * it holds until `until`, or until `releasePlanChange`. So two changes never cross.
 */
export async function claimPlanChange(
  db: Db,
  input: LookupTarget & { now: Date; until: Date },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(billingAccounts)
      .set({ changePendingUntil: input.until })
      .where(
        and(
          boundRow(input),
          or(
            isNull(billingAccounts.changePendingUntil),
            lte(billingAccounts.changePendingUntil, input.now),
          ),
        ),
      )
      .returning({ customerId: billingAccounts.customerId });
    return row !== undefined;
  });
}

/** Ends this claim, and no other: a claim that ran out and was taken by another press stands. */
export async function releasePlanChange(
  db: Db,
  input: { customerId: string; until: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    await tx
      .update(billingAccounts)
      .set({ changePendingUntil: null })
      .where(
        and(
          eq(billingAccounts.customerId, input.customerId),
          eq(billingAccounts.changePendingUntil, input.until),
        ),
      );
  });
}

/**
 * The checkout for a plan last made for this buyer, as stored, with the provider's price it was
 * made for, read under the buyer's lock; or undefined when the buyer is not bound to this provider
 * customer.
 */
export async function storedPlanCheckout(
  db: Db,
  target: LookupTarget,
): Promise<{ id: string | null; expiresAt: Date | null; priceId: string | null } | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, target.customerId);
    const [row] = await tx
      .select({
        id: billingAccounts.planCheckoutId,
        expiresAt: billingAccounts.planCheckoutExpiresAt,
        priceId: billingAccounts.planCheckoutPrice,
      })
      .from(billingAccounts)
      .where(boundRow(target))
      .limit(1);
    return row;
  });
}

/**
 * Stores a new checkout for a plan as the buyer's one payable checkout, under the buyer's lock,
 * only while the stored one is still `replaced` (null for none): a compare-and-set, so a press
 * that read an older state never overwrites a newer checkout. True when this checkout is the one
 * stored afterwards: stored here, or stored already by a press that asked the provider with the
 * same key and was given the same checkout.
 *
 * With `creditId`, the checkout carries that Buying Pass credit's coupon, and the credit is set
 * aside for it in the same transaction, only while it is unredeemed, has no balance attempt open
 * and is set aside for no other checkout (the trigger of drizzle/0075_pass_credit_checkout.sql
 * also holds it unlapsed and its pass usable). When it cannot be, nothing is stored: a checkout
 * whose coupon could be used beside a credit redeemed some other way is never handed out.
 */
export async function storePlanCheckout(
  db: Db,
  input: LookupTarget & {
    replaced: string | null;
    id: string;
    expiresAt: Date;
    priceId: string;
    creditId?: string | undefined;
  },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(billingAccounts)
      .set({
        planCheckoutId: input.id,
        planCheckoutExpiresAt: input.expiresAt,
        planCheckoutPrice: input.priceId,
      })
      .where(
        and(
          boundRow(input),
          input.replaced === null
            ? isNull(billingAccounts.planCheckoutId)
            : eq(billingAccounts.planCheckoutId, input.replaced),
        ),
      )
      .returning({ id: billingAccounts.planCheckoutId });
    if (row) {
      if (input.creditId !== undefined) {
        const [held] = await tx
          .update(passCredits)
          .set({ checkoutSessionId: input.id })
          .where(
            and(
              eq(passCredits.id, input.creditId),
              eq(passCredits.customerId, input.customerId),
              isNull(passCredits.redeemedAt),
              isNull(passCredits.redeemStartedAt),
              isNull(passCredits.checkoutSessionId),
            ),
          )
          .returning({ id: passCredits.id });
        if (!held) {
          // Rolls the stored checkout back with it.
          throw new Error("the Buying Pass credit could not be set aside for the checkout");
        }
      }
      return true;
    }
    const [stored] = await tx
      .select({ id: billingAccounts.planCheckoutId })
      .from(billingAccounts)
      .where(boundRow(input))
      .limit(1);
    if (stored?.id !== input.id) {
      return false;
    }
    if (input.creditId === undefined) {
      return true;
    }
    // Stored already by a press given the same checkout: its credit was set aside with it.
    const [held] = await tx
      .select({ id: passCredits.id })
      .from(passCredits)
      .where(and(eq(passCredits.id, input.creditId), eq(passCredits.checkoutSessionId, input.id)))
      .limit(1);
    return held !== undefined;
  });
}

/**
 * Stores the card set-up the card page just made as the only one that can be applied for this
 * buyer, with nothing applied yet, under the buyer's lock and only while the binding is the one
 * asked about. False when it is not.
 */
export async function storeCardSetup(
  db: Db,
  input: LookupTarget & { setupId: string },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(billingAccounts)
      .set({ cardSetupId: input.setupId, cardSetupAppliedAt: null })
      .where(boundRow(input))
      .returning({ customerId: billingAccounts.customerId });
    return row !== undefined;
  });
}

/**
 * The card set-up the card page last made for this buyer and when its card was given to the
 * subscription, or undefined when the buyer is not bound to this provider customer.
 */
export async function storedCardSetup(
  db: Db,
  target: LookupTarget,
): Promise<{ setupId: string | null; appliedAt: Date | null } | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        setupId: billingAccounts.cardSetupId,
        appliedAt: billingAccounts.cardSetupAppliedAt,
      })
      .from(billingAccounts)
      .where(boundRow(target))
      .limit(1),
  );
  return row;
}

/**
 * Records that this set-up's card is the one the subscription charges, under the buyer's lock,
 * only while it is still the set-up the card page last made. False when a newer one replaced it.
 */
export async function markCardApplied(
  db: Db,
  input: LookupTarget & { setupId: string; at: Date },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(billingAccounts)
      .set({ cardSetupAppliedAt: input.at })
      .where(and(boundRow(input), eq(billingAccounts.cardSetupId, input.setupId)))
      .returning({ customerId: billingAccounts.customerId });
    return row !== undefined;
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
