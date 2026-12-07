// The Buying Pass's free quarter (docs/billing.md, "The free quarter with a Buying Pass").
//
// Cameron, 2026-12-06: "We can just make it like a redeem. She gets a quarter owner plan free (not
// the 49.99 one), and can redeem anytime within 6 months of getting the pass". So every pass
// carries one credit from the moment it goes live, whether or not a car is bought: one quarter of
// the owner plan for fewer cars, never the larger one. The buyer redeems it, by a press on the
// account page or through the redeem_free_quarter tool, any time before it lapses,
// PASS_CREDIT_MONTHS after the pass was bought. The model proposes; code checks and writes.
//
// What redeeming does depends on what the buyer pays now, read from customers.plan:
// - Free: a plan_grants row of the owner plan for fewer cars, PASS_CREDIT_DAYS long, from now or
//   from the end of a grant already running. Nothing is asked of the payment provider.
// - Any paid plan: a credit of the smaller plan's quarterly price on the provider's customer
//   balance, which Stripe takes off the next invoice it finalises for the customer
//   ("Customer invoice balance" on docs.stripe.com, read 2026-12-06: "The invoice balance
//   automatically applies to the next invoice finalized for the customer"). On the quarterly price
//   of the smaller plan that is the next quarter free; on any other it is that much off. Chosen
//   over moving the subscription's next charge with a trial end: one request that changes nothing
//   about the subscription (its status, its cycle, what the account page reads) and serves every
//   paid plan alike, the larger one included. A buyer whose plan is set to end is refused, since
//   the credit would wait for a payment that is not coming.
//
// A balance credit is one request under one key for the credit. Its outcome, when not known, is
// found by reading the customer's balance transactions for the credit's id in their metadata; only
// when that read shows none is the same request sent again under the same key, which is how
// Stripe's own pages say to finish a request whose answer was lost. Nothing here tries a number of
// times.
//
// A pass refunded in full, or disputed, makes its credit unusable while it is unredeemed. That is
// read from the pass each time (`unusable`), never written, so every path that refunds a pass,
// today's and later ones, voids the credit without a line of its own. A quarter already granted,
// or a balance credit already made, stays.

import { and, asc, desc, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { passCredits, passes, planGrants } from "../db/schema/pass.js";
import { billingAccounts, customers } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { type PaymentsAdapter, PaymentsRefused } from "./payments.js";

/** The settings of the free quarter (PASS_CREDIT_DAYS, PASS_CREDIT_MONTHS, PASS_CREDIT_REMINDER_DAYS). */
export interface PassCreditSettings {
  /** How long the quarter granted on a free account runs, in days. */
  days: number;
  /** How many months after the pass is bought it can be redeemed. */
  months: number;
  /** How many days before it lapses the reminder is due. */
  reminderDays: number;
}

/** The settings' defaults. */
export const DEFAULT_PASS_CREDITS: PassCreditSettings = Object.freeze({
  days: 90,
  months: 6,
  reminderDays: 14,
});

let creditSettings: PassCreditSettings = DEFAULT_PASS_CREDITS;

/**
 * Sets the free quarter's settings from now on, or puts back the defaults. The app wires the
 * settings when it is built, as it wires the closing notes (src/billing/pass-store.ts): the pass's
 * code records a credit where a pass goes live, and that code is not handed the settings.
 */
export function usePassCredits(settings: PassCreditSettings | undefined): void {
  creditSettings = settings ? Object.freeze({ ...settings }) : DEFAULT_PASS_CREDITS;
}

/** The free quarter's settings in force. */
export function passCreditSettings(): PassCreditSettings {
  return creditSettings;
}

/**
 * Records the credit a pass carries, in the owner-role transaction that makes the pass live, from
 * the database's own now(): one for each pass (the unique index pass_credits_pass), so a second
 * call for the same pass writes nothing.
 */
export async function recordPassCredit(
  tx: Tx,
  input: { customerId: string; passId: string },
): Promise<void> {
  await tx
    .insert(passCredits)
    .values({
      customerId: input.customerId,
      passId: input.passId,
      grantedAt: sql`now()`,
      lapsesAt: sql`now() + make_interval(months => ${creditSettings.months}::int)`,
    })
    .onConflictDoNothing({ target: passCredits.passId });
}

/**
 * True for a credit whose pass was refunded in full (a refund's case is recorded only for a
 * refund in full: docs/pass.md, rule 12) or ended refunded or disputed. Read from columns the run
 * role may read, so it holds in a run's scope as well as for the owner.
 */
const unusable = sql`exists (select 1 from ${passes} where ${passes.id} = ${passCredits.passId}
  and ${passes.customerId} = ${passCredits.customerId}
  and (${passes.refundCase} is not null or ${passes.endReason} in ('refunded', 'disputed')))`;

/**
 * The buyer's credit as the account page and the tool see it:
 * - "open": one that can be redeemed now, the one that lapses first when there are several;
 * - "pending": a balance credit was asked for and its outcome is not yet recorded;
 * - "none": nothing to redeem.
 */
export type BuyerCredit =
  | { kind: "none" }
  | { kind: "open"; id: string; passId: string; lapsesAt: Date }
  | { kind: "pending"; id: string; passId: string; lapsesAt: Date };

/**
 * The buyer's credit now, read with the database's clock (clock_timestamp(), as the pass and the
 * grants are read). A pending one comes first, so a press settles it before anything else.
 */
export async function readBuyerCredit(tx: Tx, customerId: string): Promise<BuyerCredit> {
  const [row] = await tx
    .select({
      id: passCredits.id,
      passId: passCredits.passId,
      lapsesAt: passCredits.lapsesAt,
      startedAt: passCredits.redeemStartedAt,
    })
    .from(passCredits)
    .where(
      and(
        eq(passCredits.customerId, customerId),
        isNull(passCredits.redeemedAt),
        or(
          isNotNull(passCredits.redeemStartedAt),
          and(gt(passCredits.lapsesAt, sql`clock_timestamp()`), sql`not ${unusable}`),
        ),
      ),
    )
    .orderBy(sql`${passCredits.redeemStartedAt} is null`, asc(passCredits.lapsesAt))
    .limit(1);
  if (!row) {
    return { kind: "none" };
  }
  return {
    kind: row.startedAt ? "pending" : "open",
    id: row.id,
    passId: row.passId,
    lapsesAt: row.lapsesAt,
  };
}

/**
 * The open credit of one pass, for the sentence a pass's end text offers it in; undefined when it
 * has none to redeem (redeemed, being redeemed, lapsed, or its pass refunded or disputed).
 */
export async function openCreditOf(
  tx: Tx,
  input: { customerId: string; passId: string },
): Promise<{ lapsesAt: Date } | undefined> {
  const [row] = await tx
    .select({ lapsesAt: passCredits.lapsesAt })
    .from(passCredits)
    .where(
      and(
        eq(passCredits.customerId, input.customerId),
        eq(passCredits.passId, input.passId),
        isNull(passCredits.redeemedAt),
        isNull(passCredits.redeemStartedAt),
        gt(passCredits.lapsesAt, sql`clock_timestamp()`),
        sql`not ${unusable}`,
      ),
    )
    .limit(1);
  return row;
}

/** One credit whose reminder is due. */
export interface CreditDue {
  id: string;
  customerId: string;
  passId: string;
  lapsesAt: Date;
}

/**
 * The credits whose reminder is due now (PASS_CREDIT_REMINDER_DAYS before they lapse), oldest
 * lapse first: not redeemed, not being redeemed, not lapsed, not reminded, and their pass neither
 * refunded nor disputed. Piece C sends the reminder by email and marks each one with
 * `markCreditReminded`. Read as the owner, across buyers.
 */
export function creditsDueReminder(db: Db, input: { limit: number }): Promise<CreditDue[]> {
  const days = creditSettings.reminderDays;
  return systemRun(db, (tx) =>
    tx
      .select({
        id: passCredits.id,
        customerId: passCredits.customerId,
        passId: passCredits.passId,
        lapsesAt: passCredits.lapsesAt,
      })
      .from(passCredits)
      .where(
        and(
          isNull(passCredits.redeemedAt),
          isNull(passCredits.redeemStartedAt),
          isNull(passCredits.remindedAt),
          gt(passCredits.lapsesAt, sql`now()`),
          lte(passCredits.lapsesAt, sql`now() + make_interval(days => ${days}::int)`),
          sql`not ${unusable}`,
        ),
      )
      .orderBy(asc(passCredits.lapsesAt))
      .limit(input.limit),
  );
}

/**
 * Marks one credit's reminder as recorded, once: true when this call marked it, false when it was
 * already marked or there is no such credit. Called in the same transaction that records the
 * reminder, so a reminder is recorded once.
 */
export async function markCreditReminded(tx: Tx, creditId: string): Promise<boolean> {
  const marked = await tx
    .update(passCredits)
    .set({ remindedAt: sql`now()` })
    .where(and(eq(passCredits.id, creditId), isNull(passCredits.remindedAt)))
    .returning({ id: passCredits.id });
  return marked.length > 0;
}

/**
 * How a redeem ended:
 * - "granted": a quarter of the owner plan for fewer cars runs from `startsAt` to `endsAt`;
 * - "credited": `cents` were put on the provider's balance, taken off the next payment;
 * - "none": there is no credit to redeem;
 * - "plan_ending": the buyer pays and their plan is set to end, so a balance credit would wait for
 *   a payment that is not coming: nothing was done;
 * - "not_reached": the buyer pays and the provider is not connected, holds no customer for them,
 *   or refused the credit: nothing was done;
 * - "not_confirmed": the credit was asked for and its outcome is not known; the next redeem finds
 *   it out by reading the provider first.
 */
export type CreditRedeemed =
  | { kind: "granted"; startsAt: Date; endsAt: Date }
  | { kind: "credited"; cents: number }
  | { kind: "none" }
  | { kind: "plan_ending" }
  | { kind: "not_reached" }
  | { kind: "not_confirmed" };

export interface CreditDeps {
  db: Db;
  /** The payment provider; left out when payments are off. */
  payments?: PaymentsAdapter | undefined;
  /** What a balance credit is worth, in cents: the smaller plan's quarterly price. */
  cents: number;
}

/** What the first step decided, under the buyer's lock. */
type Step =
  | { kind: "done"; result: CreditRedeemed }
  | { kind: "ask"; creditId: string; providerCustomerId: string }
  | { kind: "settle"; creditId: string; providerCustomerId: string };

/** The key of a credit's one balance request: the same for every send of it. */
export function creditKey(creditId: string): string {
  return `pass-credit-${creditId}`;
}

/** Redeems the buyer's credit, as the module's header says. The customer id is the caller's own. */
export async function redeemPassCredit(
  deps: CreditDeps,
  customerId: string,
): Promise<CreditRedeemed> {
  const step = await systemRun(deps.db, (tx) => firstStep(tx, deps, customerId));
  if (step.kind === "done") {
    return step.result;
  }
  const payments = deps.payments;
  if (!payments) {
    // firstStep never asks without payments; this only satisfies the types.
    return { kind: "not_reached" };
  }
  if (step.kind === "settle") {
    let found: { id: string } | null;
    try {
      found = await payments.findBalanceCredit({
        providerCustomerId: step.providerCustomerId,
        creditId: step.creditId,
      });
    } catch {
      return { kind: "not_confirmed" };
    }
    if (found) {
      return finish(deps, customerId, step.creditId, found.id);
    }
  }
  try {
    const made = await payments.creditBalance({
      providerCustomerId: step.providerCustomerId,
      idempotencyKey: creditKey(step.creditId),
      creditId: step.creditId,
      amountCents: deps.cents,
    });
    return finish(deps, customerId, step.creditId, made.id);
  } catch (error) {
    if (error instanceof PaymentsRefused) {
      // Refused with a reason, and nothing was credited: the credit is open again.
      await systemRun(deps.db, (tx) =>
        tx
          .update(passCredits)
          .set({ redeemStartedAt: null })
          .where(and(eq(passCredits.id, step.creditId), isNull(passCredits.redeemedAt))),
      );
      return { kind: "not_reached" };
    }
    return { kind: "not_confirmed" };
  }
}

async function firstStep(tx: Tx, deps: CreditDeps, customerId: string): Promise<Step> {
  await lockCustomer(tx, customerId);
  const credit = await readBuyerCredit(tx, customerId);
  if (credit.kind === "none") {
    return { kind: "done", result: { kind: "none" } };
  }
  const [buyer] = await tx
    .select({ plan: customers.plan })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!buyer) {
    return { kind: "done", result: { kind: "none" } };
  }
  const payments = deps.payments;
  const [binding] = payments
    ? await tx
        .select({
          providerCustomerId: billingAccounts.providerCustomerId,
          endsAtPeriodEnd: billingAccounts.endsAtPeriodEnd,
        })
        .from(billingAccounts)
        .where(
          and(
            eq(billingAccounts.customerId, customerId),
            eq(billingAccounts.provider, payments.name),
          ),
        )
        .limit(1)
    : [];
  if (credit.kind === "pending") {
    if (!binding?.providerCustomerId) {
      return { kind: "done", result: { kind: "not_confirmed" } };
    }
    return {
      kind: "settle",
      creditId: credit.id,
      providerCustomerId: binding.providerCustomerId,
    };
  }
  if (buyer.plan === "free") {
    return { kind: "done", result: await grantQuarter(tx, customerId, credit) };
  }
  if (!binding?.providerCustomerId) {
    return { kind: "done", result: { kind: "not_reached" } };
  }
  if (binding.endsAtPeriodEnd) {
    return { kind: "done", result: { kind: "plan_ending" } };
  }
  await tx
    .update(passCredits)
    .set({ redeemStartedAt: sql`now()` })
    .where(and(eq(passCredits.id, credit.id), isNull(passCredits.redeemedAt)));
  return { kind: "ask", creditId: credit.id, providerCustomerId: binding.providerCustomerId };
}

/**
 * Grants the quarter on a free account: from now, or from the end of the last grant still to run,
 * so a second credit adds its quarter after the first instead of overlapping it.
 */
async function grantQuarter(
  tx: Tx,
  customerId: string,
  credit: { id: string; passId: string },
): Promise<CreditRedeemed> {
  const [from] = await tx
    .select({
      start: sql<Date>`greatest(now(), coalesce(max(${planGrants.endsAt}), now()))`.mapWith(
        planGrants.endsAt,
      ),
    })
    .from(planGrants)
    .where(eq(planGrants.customerId, customerId));
  const start = from?.start ?? new Date();
  const [grant] = await tx
    .insert(planGrants)
    .values({
      customerId,
      plan: "owner_small",
      startsAt: start,
      endsAt: sql`${start.toISOString()}::timestamptz + make_interval(days => ${creditSettings.days}::int)`,
      sourcePassId: credit.passId,
    })
    .onConflictDoNothing({ target: planGrants.sourcePassId })
    .returning({ startsAt: planGrants.startsAt, endsAt: planGrants.endsAt });
  await tx
    .update(passCredits)
    .set({ redeemedAt: sql`now()`, redeemedAs: "grant" })
    .where(and(eq(passCredits.id, credit.id), isNull(passCredits.redeemedAt)));
  if (grant) {
    return { kind: "granted", startsAt: grant.startsAt, endsAt: grant.endsAt };
  }
  // A grant of this pass already exists, which only an earlier redeem of this credit writes.
  const [earlier] = await tx
    .select({ startsAt: planGrants.startsAt, endsAt: planGrants.endsAt })
    .from(planGrants)
    .where(eq(planGrants.sourcePassId, credit.passId))
    .orderBy(desc(planGrants.endsAt))
    .limit(1);
  return earlier
    ? { kind: "granted", startsAt: earlier.startsAt, endsAt: earlier.endsAt }
    : { kind: "none" };
}

async function finish(
  deps: CreditDeps,
  customerId: string,
  creditId: string,
  providerRef: string,
): Promise<CreditRedeemed> {
  await systemRun(deps.db, async (tx) => {
    await lockCustomer(tx, customerId);
    await tx
      .update(passCredits)
      .set({ redeemedAt: sql`now()`, redeemedAs: "balance", providerRef })
      .where(and(eq(passCredits.id, creditId), isNull(passCredits.redeemedAt)));
  });
  return { kind: "credited", cents: deps.cents };
}

/** The latest balance credit redeemed, for the account page's line. */
export async function lastBalanceCredit(
  tx: Tx,
  customerId: string,
): Promise<{ redeemedAt: Date } | undefined> {
  const [row] = await tx
    .select({ redeemedAt: passCredits.redeemedAt })
    .from(passCredits)
    .where(and(eq(passCredits.customerId, customerId), eq(passCredits.redeemedAs, "balance")))
    .orderBy(desc(passCredits.redeemedAt))
    .limit(1);
  return row?.redeemedAt ? { redeemedAt: row.redeemedAt } : undefined;
}
