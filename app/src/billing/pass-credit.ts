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
// - Any paid plan on a subscription that is `active` or `trialing`: a credit of the smaller plan's
//   quarterly price on the provider's customer balance, which Stripe takes off the next invoice it
//   finalises for the customer, the buyer's next bill
//   ("Customer invoice balance" on docs.stripe.com, read 2026-12-06: "The invoice balance
//   automatically applies to the next invoice finalized for the customer"). On the quarterly price
//   of the smaller plan that is the next quarter free; on any other it is that much off. Chosen
//   over moving the subscription's next charge with a trial end: one request that changes nothing
//   about the subscription (its status, its cycle, what the account page reads) and serves every
//   paid plan alike, the larger one included. A buyer whose plan is set to end is refused, since
//   the credit would wait for a payment that is not coming. A buyer whose payment failed
//   (`past_due` or `unpaid`) is refused, free or paying, and told to change their card first: on
//   an invoice Stripe is already retrying, a new balance would miss the bill they were told it
//   comes off.
//
// A balance credit is one request, recorded as an attempt before it is sent (`balance_attempts`,
// `redeem_started_at`) and sent under that attempt's own key. Its outcome, when not known, is found
// only by reading the customer's balance transactions for the credit's id in their metadata
// (AGENTS.md, rule 3: an unknown outcome is never sent again). A read that finds it records it. A
// read that finds nothing once BALANCE_SETTLE_MINUTES have passed since the attempt started (far
// past the request's own ten seconds) closes the attempt as one that made nothing, and the credit
// is open again only while it is still unlapsed and its pass neither refunded nor disputed; a later
// press is a new attempt under a new key. Until then the credit is "being checked", and
// housekeeping reads for it (`settlePassCredits`). Nothing here tries a number of times.
//
// A buyer on Free may instead take the credit as its value off the first bill of a plan checkout
// (output/research/credit-toward-family.md): the checkout carries a one-time coupon made for this
// credit alone (`ensureCreditCoupon`), and the credit is set aside for it (`checkout_session_id`)
// when the checkout is stored. It is used only when a read of that checkout shows it complete
// with the coupon; a read that shows it expired clears it, and the credit is open again while it
// is still usable. That read is made where the checkout is read anyway (a press for a checkout),
// at the checkout's return, after the provider's delivery, by housekeeping once the checkout has
// run out (`settleCheckoutCredits`), and first by a redeem, which expires an open one before it
// grants anything. Nothing here sends a request again to learn what happened.
//
// A pass refunded in full, or disputed (before or after it ended), makes its credit unusable while it is unredeemed. That is
// read from the pass each time (`unusable`), never written, so every path that refunds a pass,
// today's and later ones, voids the credit without a line of its own. A quarter already granted,
// or a balance credit already made, stays.

import { and, asc, desc, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { passCredits, passes, planGrants } from "../db/schema/pass.js";
import { billingAccounts, customers } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import {
  type CheckoutPresent,
  creditCouponId,
  type PaymentsAdapter,
  PaymentsRefused,
} from "./payments.js";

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
 * refund in full: docs/pass.md, rule 12), ended refunded or disputed, or was disputed at any time:
 * a dispute opened after a pass ended keeps the pass's end reason and only sets `disputed_at`
 * (src/billing/pass-store.ts). The one check of eligibility, for a redeem, the end texts' offer and
 * the reminders. Read from columns the run role may read (`disputed_at` since migration 0073), so it
 * holds in a run's scope as well as for the owner.
 */
const unusable = sql`exists (select 1 from ${passes} where ${passes.id} = ${passCredits.passId}
  and ${passes.customerId} = ${passCredits.customerId}
  and (${passes.refundCase} is not null or ${passes.endReason} in ('refunded', 'disputed')
    or ${passes.disputedAt} is not null))`;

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
 * - "card_first": the buyer's subscription is `past_due` or `unpaid`, so a payment failed: nothing
 *   was done, and the buyer changes their card first;
 * - "not_reached": the buyer pays and the provider is not connected, holds no customer for them,
 *   or refused the credit, or a read showed that an earlier attempt made nothing: nothing was
 *   done, and the credit is open again while it is still usable;
 * - "not_confirmed": the credit was asked for and its outcome is not known; it is "being checked",
 *   and the next redeem or housekeeping finds it out by reading the provider, never by asking
 *   again.
 */
export type CreditRedeemed =
  | { kind: "granted"; startsAt: Date; endsAt: Date }
  | { kind: "credited"; cents: number }
  | { kind: "none" }
  | { kind: "plan_ending" }
  | { kind: "card_first" }
  | { kind: "not_reached" }
  | { kind: "not_confirmed" };

export interface CreditDeps {
  db: Db;
  /** The payment provider; left out when payments are off. */
  payments?: PaymentsAdapter | undefined;
  /** What a balance credit is worth, in cents: the smaller plan's quarterly price. */
  cents: number;
}

/**
 * How long after an attempt at a balance credit started a read of the provider that finds nothing
 * is taken to mean the attempt made nothing. Far past the request's own time limit (TIMEOUT_MS in
 * src/billing/stripe.ts, ten seconds), so no request of the attempt can still be on its way.
 */
export const BALANCE_SETTLE_MINUTES = 10;

/**
 * The stored states of a subscription whose payment failed: Stripe is retrying it (`past_due`) or
 * has stopped and may still be owed (`unpaid`). The buyer changes their card first.
 */
const CARD_FIRST: ReadonlySet<string> = new Set(["past_due", "unpaid"]);

/** The stored states on which a balance credit is made: a subscription in good standing. */
const BALANCE_STATES: ReadonlySet<string> = new Set(["active", "trialing"]);

/** What the first step decided, under the buyer's lock. */
type Step =
  | { kind: "done"; result: CreditRedeemed }
  /** The credit is set aside for a plan checkout: that checkout is settled first, by reading it. */
  | { kind: "checkout"; creditId: string; sessionId: string; providerCustomerId: string }
  | { kind: "ask"; creditId: string; providerCustomerId: string; attempt: number }
  | {
      kind: "settle";
      creditId: string;
      providerCustomerId: string;
      attempt: number;
      /** BALANCE_SETTLE_MINUTES have passed since the attempt started, by the database's clock. */
      settled: boolean;
    };

/**
 * The key of one attempt at a credit's balance request: the first attempt's is `pass-credit-<id>`,
 * and a later one's carries its number, so an attempt never meets the answer Stripe saved for an
 * earlier one.
 */
export function creditKey(creditId: string, attempt = 1): string {
  return attempt <= 1 ? `pass-credit-${creditId}` : `pass-credit-${creditId}-${attempt}`;
}

/**
 * Redeems the buyer's credit, as the module's header says. The customer id is the caller's own.
 * `eventId` is given by the redeem_free_quarter tool: the credit it takes is marked with it, and a
 * second try of the same event finds that credit and answers from it, taking no other.
 */
export async function redeemPassCredit(
  deps: CreditDeps,
  customerId: string,
  eventId?: string,
): Promise<CreditRedeemed> {
  let step = await systemRun(deps.db, (tx) => firstStep(tx, deps, customerId, "redeem", eventId));
  const payments = deps.payments;
  if (step.kind === "checkout" && payments) {
    // The credit is set aside for a plan checkout: that checkout is settled first, and the redeem
    // goes on only once it is known to be over without the credit. Then the step is decided
    // afresh; a credit is set aside for one checkout at a time, so the second step holds none.
    const freed = await freeFromCheckout(deps, payments, customerId, step);
    if (freed !== "freed") {
      return freed;
    }
    step = await systemRun(deps.db, (tx) => firstStep(tx, deps, customerId, "redeem", eventId));
  }
  if (step.kind === "done") {
    return step.result;
  }
  if (!payments || step.kind === "checkout") {
    // firstStep never asks or settles without payments, and a second checkout step is a checkout
    // set aside meanwhile by another press: nothing is done, and the next press settles it.
    return { kind: payments ? "not_confirmed" : "not_reached" };
  }
  if (step.kind === "settle") {
    return settle(deps, payments, customerId, step);
  }
  try {
    const made = await payments.creditBalance({
      providerCustomerId: step.providerCustomerId,
      idempotencyKey: creditKey(step.creditId, step.attempt),
      creditId: step.creditId,
      amountCents: deps.cents,
    });
    return finish(deps, customerId, step.creditId, made.id);
  } catch (error) {
    if (error instanceof PaymentsRefused) {
      // Refused with a reason, and nothing was credited: the attempt is closed and the credit is
      // open again.
      await closeAttempt(deps.db, customerId, step.creditId, step.attempt);
      return { kind: "not_reached" };
    }
    return { kind: "not_confirmed" };
  }
}

/**
 * Settles an open attempt by reading the provider, and only by reading: found, it is recorded;
 * not found once the attempt is old enough, it is closed as one that made nothing; otherwise it
 * stays open, "being checked", and the read is noted for housekeeping's order.
 */
async function settle(
  deps: CreditDeps,
  payments: PaymentsAdapter,
  customerId: string,
  step: Extract<Step, { kind: "settle" }>,
): Promise<CreditRedeemed> {
  let found: { id: string } | null;
  try {
    found = await payments.findBalanceCredit({
      providerCustomerId: step.providerCustomerId,
      creditId: step.creditId,
    });
  } catch {
    await noteChecked(deps.db, step.creditId);
    return { kind: "not_confirmed" };
  }
  if (found) {
    return finish(deps, customerId, step.creditId, found.id);
  }
  if (!step.settled) {
    await noteChecked(deps.db, step.creditId);
    return { kind: "not_confirmed" };
  }
  await closeAttempt(deps.db, customerId, step.creditId, step.attempt);
  return { kind: "not_reached" };
}

/** Closes one attempt as one that made nothing, while it is still the open one. */
async function closeAttempt(
  db: Db,
  customerId: string,
  creditId: string,
  attempt: number,
): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    await tx
      .update(passCredits)
      .set({ redeemStartedAt: null, balanceCheckedAt: sql`now()` })
      .where(
        and(
          eq(passCredits.id, creditId),
          isNull(passCredits.redeemedAt),
          eq(passCredits.balanceAttempts, attempt),
        ),
      );
  });
}

async function noteChecked(db: Db, creditId: string): Promise<void> {
  await systemRun(db, (tx) =>
    tx
      .update(passCredits)
      .set({ balanceCheckedAt: sql`now()` })
      .where(and(eq(passCredits.id, creditId), isNull(passCredits.redeemedAt))),
  );
}

/**
 * Housekeeping's part (docs/billing.md, "The free quarter with a Buying Pass"): the credits whose
 * attempt is open, the least recently read first, each settled by reading the provider as a press
 * would settle it, and never asked for again. Returns how many were read.
 */
export async function settlePassCredits(
  deps: CreditDeps,
  input: { limit: number },
): Promise<number> {
  if (!deps.payments) {
    return 0;
  }
  const open = await systemRun(deps.db, (tx) =>
    tx
      .select({ customerId: passCredits.customerId })
      .from(passCredits)
      .where(and(isNotNull(passCredits.redeemStartedAt), isNull(passCredits.redeemedAt)))
      .orderBy(sql`coalesce(${passCredits.balanceCheckedAt}, ${passCredits.redeemStartedAt})`)
      .limit(input.limit),
  );
  let read = 0;
  for (const row of open) {
    const step = await systemRun(deps.db, (tx) => firstStep(tx, deps, row.customerId, "settle"));
    if (step.kind === "settle") {
      await settle(deps, deps.payments, row.customerId, step);
      read += 1;
    }
  }
  return read;
}

/**
 * Under the buyer's lock, what to do: settle an open attempt first, by reading; otherwise, for a
 * press ("redeem") and never for housekeeping ("settle"), grant the quarter or start a new attempt.
 */
async function firstStep(
  tx: Tx,
  deps: CreditDeps,
  customerId: string,
  mode: "redeem" | "settle" = "redeem",
  eventId?: string,
): Promise<Step> {
  await lockCustomer(tx, customerId);
  const payments = deps.payments;
  const [binding] = payments
    ? await tx
        .select({
          providerCustomerId: billingAccounts.providerCustomerId,
          endsAtPeriodEnd: billingAccounts.endsAtPeriodEnd,
          status: billingAccounts.status,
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
  if (eventId !== undefined && mode === "redeem") {
    const taken = await takenByEvent(tx, deps, customerId, eventId, binding?.providerCustomerId);
    if (taken) {
      return taken;
    }
  }
  if (mode === "redeem") {
    // A credit set aside for a plan checkout is settled from that checkout before anything else.
    const held = await heldCredit(tx, customerId);
    if (held) {
      return binding?.providerCustomerId
        ? {
            kind: "checkout",
            creditId: held.id,
            sessionId: held.sessionId,
            providerCustomerId: binding.providerCustomerId,
          }
        : { kind: "done", result: { kind: "not_confirmed" } };
    }
  }
  const credit = await readBuyerCredit(tx, customerId);
  if (credit.kind === "none" || (mode === "settle" && credit.kind !== "pending")) {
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
  if (credit.kind === "pending") {
    return settleStep(tx, credit.id, binding?.providerCustomerId);
  }
  // A subscription whose payment failed (Stripe retrying it, or stopped retrying and may still be
  // owed): nothing is started until the card is changed, on a free account too, since an unpaid
  // subscription is read as Free (docs/billing.md, "What each subscription state means").
  if (binding && CARD_FIRST.has(binding.status)) {
    return { kind: "done", result: { kind: "card_first" } };
  }
  if (buyer.plan === "free") {
    return { kind: "done", result: await grantQuarter(tx, customerId, credit, eventId) };
  }
  if (!binding?.providerCustomerId) {
    return { kind: "done", result: { kind: "not_reached" } };
  }
  if (binding.endsAtPeriodEnd) {
    return { kind: "done", result: { kind: "plan_ending" } };
  }
  // A balance credit only on a subscription in good standing: Stripe takes the balance off the
  // next invoice it finalises, so on any other state it would wait or miss the bill the buyer was
  // told it comes off.
  if (!BALANCE_STATES.has(binding.status)) {
    return { kind: "done", result: { kind: "not_reached" } };
  }
  // The attempt is recorded before its request is sent, and its number names its key.
  const [started] = await tx
    .update(passCredits)
    .set({
      redeemStartedAt: sql`now()`,
      balanceAttempts: sql`${passCredits.balanceAttempts} + 1`,
      balanceCheckedAt: null,
      // A press on the page names no event and leaves the column as it is.
      ...(eventId === undefined ? {} : { redeemEventId: eventId }),
    })
    .where(
      and(
        eq(passCredits.id, credit.id),
        isNull(passCredits.redeemedAt),
        isNull(passCredits.redeemStartedAt),
      ),
    )
    .returning({ attempt: passCredits.balanceAttempts });
  if (!started) {
    return { kind: "done", result: { kind: "not_confirmed" } };
  }
  return {
    kind: "ask",
    creditId: credit.id,
    providerCustomerId: binding.providerCustomerId,
    attempt: started.attempt,
  };
}

/** The step that settles one credit's open attempt, by reading only. */
async function settleStep(
  tx: Tx,
  creditId: string,
  providerCustomerId: string | null | undefined,
): Promise<Step> {
  const [attempt] = await tx
    .select({
      number: passCredits.balanceAttempts,
      settled: sql<boolean>`${passCredits.redeemStartedAt} <= now() - make_interval(mins => ${BALANCE_SETTLE_MINUTES}::int)`,
    })
    .from(passCredits)
    .where(eq(passCredits.id, creditId))
    .limit(1);
  if (!providerCustomerId || !attempt) {
    return { kind: "done", result: { kind: "not_confirmed" } };
  }
  return {
    kind: "settle",
    creditId,
    providerCustomerId,
    attempt: attempt.number,
    settled: attempt.settled === true,
  };
}

/**
 * The credit an earlier try of this event took (finding M4 of the review of 2026-12-07: a retry of
 * a run whose tool had redeemed took the next credit), answered from as that try ended: its grant,
 * its balance credit, its open attempt settled by reading, or, when its attempt was refused or
 * closed, "not_reached" with nothing taken. Undefined when this event took none.
 */
async function takenByEvent(
  tx: Tx,
  deps: CreditDeps,
  customerId: string,
  eventId: string,
  providerCustomerId: string | null | undefined,
): Promise<Step | undefined> {
  const [taken] = await tx
    .select({
      id: passCredits.id,
      passId: passCredits.passId,
      redeemedAs: passCredits.redeemedAs,
      startedAt: passCredits.redeemStartedAt,
    })
    .from(passCredits)
    .where(and(eq(passCredits.customerId, customerId), eq(passCredits.redeemEventId, eventId)))
    .limit(1);
  if (!taken) {
    return undefined;
  }
  if (taken.redeemedAs === "grant") {
    return { kind: "done", result: await earlierGrant(tx, taken.passId) };
  }
  if (taken.redeemedAs === "balance") {
    return { kind: "done", result: { kind: "credited", cents: deps.cents } };
  }
  if (taken.redeemedAs === "checkout") {
    // Used since at a plan's checkout, after this event's attempt closed: nothing left to redeem.
    return { kind: "done", result: { kind: "none" } };
  }
  if (taken.startedAt) {
    return settleStep(tx, taken.id, providerCustomerId);
  }
  return { kind: "done", result: { kind: "not_reached" } };
}

/** The grant a credit of this pass made, as a redeem answers it. */
async function earlierGrant(tx: Tx, passId: string): Promise<CreditRedeemed> {
  const [earlier] = await tx
    .select({ startsAt: planGrants.startsAt, endsAt: planGrants.endsAt })
    .from(planGrants)
    .where(eq(planGrants.sourcePassId, passId))
    .orderBy(desc(planGrants.endsAt))
    .limit(1);
  return earlier
    ? { kind: "granted", startsAt: earlier.startsAt, endsAt: earlier.endsAt }
    : { kind: "none" };
}

/**
 * Grants the quarter on a free account: from now, or from the end of the last grant still to run,
 * so a second credit adds its quarter after the first instead of overlapping it.
 */
async function grantQuarter(
  tx: Tx,
  customerId: string,
  credit: { id: string; passId: string },
  eventId?: string,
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
    .set({
      redeemedAt: sql`now()`,
      redeemedAs: "grant",
      ...(eventId === undefined ? {} : { redeemEventId: eventId }),
    })
    .where(and(eq(passCredits.id, credit.id), isNull(passCredits.redeemedAt)));
  if (grant) {
    return { kind: "granted", startsAt: grant.startsAt, endsAt: grant.endsAt };
  }
  // A grant of this pass already exists, which only an earlier redeem of this credit writes.
  return earlierGrant(tx, credit.passId);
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

// The credit taken at a plan's checkout (the module's header; docs/billing.md, "The free quarter
// with a Buying Pass").

/**
 * How far off a credit's lapse must be for it to be put on a checkout: Stripe's least end for a
 * checkout is 30 minutes after it is made ("Create a Checkout Session", `expires_at`), and a
 * checkout carrying the credit ends at the lapse when that is within the day. The extra minute is
 * ours, from no source.
 */
export const CHECKOUT_CREDIT_MIN_MINUTES = 31;

/**
 * The credit set aside for a plan checkout, whatever its lapse, so that it is always settled; or
 * undefined. Read as the owner: the run role cannot read `checkout_session_id`.
 */
export async function heldCredit(
  tx: Tx,
  customerId: string,
): Promise<{ id: string; sessionId: string } | undefined> {
  const [row] = await tx
    .select({ id: passCredits.id, sessionId: passCredits.checkoutSessionId })
    .from(passCredits)
    .where(
      and(
        eq(passCredits.customerId, customerId),
        isNull(passCredits.redeemedAt),
        isNotNull(passCredits.checkoutSessionId),
      ),
    )
    .orderBy(asc(passCredits.lapsesAt))
    .limit(1);
  return row?.sessionId ? { id: row.id, sessionId: row.sessionId } : undefined;
}

/**
 * The credit a plan checkout made now would carry, read as the owner: unredeemed, with no balance
 * attempt open, its pass neither refunded nor disputed, and lapsing at least
 * CHECKOUT_CREDIT_MIN_MINUTES from now by the database's clock. The one a checkout already holds
 * comes first, then the one that lapses first. `endsWithin` is its lapse when that is within
 * Stripe's longest life of a checkout, a day, so the checkout ends with it.
 */
export async function creditForCheckout(
  tx: Tx,
  customerId: string,
): Promise<
  { id: string; lapsesAt: Date; heldBy: string | null; endsWithin: Date | undefined } | undefined
> {
  const [row] = await tx
    .select({
      id: passCredits.id,
      lapsesAt: passCredits.lapsesAt,
      heldBy: passCredits.checkoutSessionId,
      withinDay: sql<boolean>`${passCredits.lapsesAt} <= clock_timestamp() + interval '24 hours'`,
    })
    .from(passCredits)
    .where(
      and(
        eq(passCredits.customerId, customerId),
        isNull(passCredits.redeemedAt),
        isNull(passCredits.redeemStartedAt),
        gt(
          passCredits.lapsesAt,
          sql`clock_timestamp() + make_interval(mins => ${CHECKOUT_CREDIT_MIN_MINUTES}::int)`,
        ),
        sql`not ${unusable}`,
      ),
    )
    .orderBy(sql`${passCredits.checkoutSessionId} is null`, asc(passCredits.lapsesAt))
    .limit(1);
  if (!row) {
    return undefined;
  }
  return {
    id: row.id,
    lapsesAt: row.lapsesAt,
    heldBy: row.heldBy,
    endsWithin: row.withinDay === true ? row.lapsesAt : undefined,
  };
}

/** `heldCredit`, read as the owner in a transaction of its own, for the billing service. */
export function heldCreditOf(db: Db, customerId: string): ReturnType<typeof heldCredit> {
  return systemRun(db, (tx) => heldCredit(tx, customerId));
}

/** `creditForCheckout`, read as the owner in a transaction of its own, for the billing service. */
export function creditForCheckoutOf(
  db: Db,
  customerId: string,
): ReturnType<typeof creditForCheckout> {
  return systemRun(db, (tx) => creditForCheckout(tx, customerId));
}

/** What one read of a plan checkout did to the credit set aside for it. */
export type CheckoutSettled = "used" | "cleared" | "open" | "none";

/**
 * Applies one read of a plan checkout to the credit set aside for it, under the buyer's lock, as
 * the owner. Complete, with the credit's coupon among its discounts: the credit is used, redeemed
 * as "checkout" with the checkout as its provider's id. Complete without it (only when the coupon
 * could no longer be applied), or expired: the credit is no longer set aside, and is open again
 * while it is still usable. Open: nothing changes. "none" when no credit is set aside for it.
 *
 * The design read on 2026-12-07 asks also that the discount equal the coupon's amount. A coupon
 * named on a completed checkout has been applied, and Stripe counts it redeemed, so the credit is
 * used whatever the figure says, and a figure that differs is logged in fixed words: clearing it
 * would let the same credit be taken twice.
 */
export async function settleCheckoutRead(
  db: Db,
  input: { customerId: string; sessionId: string; state: CheckoutPresent; cents: number },
): Promise<CheckoutSettled> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [held] = await tx
      .select({ id: passCredits.id })
      .from(passCredits)
      .where(
        and(
          eq(passCredits.customerId, input.customerId),
          eq(passCredits.checkoutSessionId, input.sessionId),
          isNull(passCredits.redeemedAt),
        ),
      )
      .limit(1);
    if (!held) {
      return "none";
    }
    const byId = and(eq(passCredits.id, held.id), isNull(passCredits.redeemedAt));
    const { state } = input;
    if (state.status === "open") {
      await tx.update(passCredits).set({ balanceCheckedAt: sql`now()` }).where(byId);
      return "open";
    }
    if (state.status === "complete" && state.coupons.includes(creditCouponId(held.id))) {
      if (state.discountCents !== input.cents) {
        console.warn(
          `billing: a checkout used a Buying Pass credit's coupon and its discount is not the credit's amount (customer ${input.customerId})`,
        );
      }
      await tx
        .update(passCredits)
        .set({ redeemedAt: sql`now()`, redeemedAs: "checkout", providerRef: input.sessionId })
        .where(byId);
      return "used";
    }
    await tx
      .update(passCredits)
      .set({ checkoutSessionId: null, balanceCheckedAt: sql`now()` })
      .where(byId);
    return "cleared";
  });
}

/**
 * For a redeem: settles the checkout a credit is set aside for, by reading it. Complete with the
 * coupon, the credit was used there and the redeem answers "none". Expired, or complete without
 * it, the credit is freed and the redeem goes on. Open, it is expired at the provider first, and
 * only the provider's answer that it is expired frees the credit: a refused or failed expiry, or a
 * read that fails, answers "not_confirmed" and changes nothing, since the buyer may be paying.
 */
async function freeFromCheckout(
  deps: CreditDeps,
  payments: PaymentsAdapter,
  customerId: string,
  step: Extract<Step, { kind: "checkout" }>,
): Promise<CreditRedeemed | "freed"> {
  const ids = { providerCustomerId: step.providerCustomerId, sessionId: step.sessionId };
  let state: CheckoutPresent;
  try {
    state = await payments.readCheckout(ids);
    if (state.status === "open") {
      await payments.expirePlanCheckout(ids);
      state = { status: "expired", creditId: state.creditId };
    }
  } catch {
    console.warn(
      `billing: a Buying Pass credit set aside for a checkout could not be freed, so nothing was redeemed (customer ${customerId})`,
    );
    return { kind: "not_confirmed" };
  }
  const settled = await settleCheckoutRead(deps.db, {
    customerId,
    sessionId: step.sessionId,
    state,
    cents: deps.cents,
  });
  return settled === "used" ? { kind: "none" } : "freed";
}

/**
 * Settles the credit a buyer has set aside for a plan checkout, if any, by one read of that
 * checkout: at the checkout's return and after the provider's delivery about the buyer. Answers
 * what the read did, or undefined when there was nothing to read or it could not be read (the
 * next prompt, or housekeeping, reads it again).
 */
export async function settleHeldCredit(
  deps: CreditDeps,
  customerId: string,
): Promise<CheckoutSettled | undefined> {
  const payments = deps.payments;
  if (!payments) {
    return undefined;
  }
  const found = await systemRun(deps.db, async (tx) => {
    const held = await heldCredit(tx, customerId);
    if (!held) {
      return undefined;
    }
    const [binding] = await tx
      .select({ providerCustomerId: billingAccounts.providerCustomerId })
      .from(billingAccounts)
      .where(
        and(
          eq(billingAccounts.customerId, customerId),
          eq(billingAccounts.provider, payments.name),
        ),
      )
      .limit(1);
    return binding?.providerCustomerId ? { ...held, cus: binding.providerCustomerId } : undefined;
  });
  if (!found) {
    return undefined;
  }
  let state: CheckoutPresent;
  try {
    state = await payments.readCheckout({
      providerCustomerId: found.cus,
      sessionId: found.sessionId,
    });
  } catch {
    await noteChecked(deps.db, found.id);
    return undefined;
  }
  return settleCheckoutRead(deps.db, {
    customerId,
    sessionId: found.sessionId,
    state,
    cents: deps.cents,
  });
}

/**
 * Housekeeping's part for credits set aside for a checkout: those whose checkout is no longer the
 * buyer's stored one, or whose stored end has passed by more than `graceMinutes`
 * (CHECKOUT_CLOCK_GRACE_MINUTES in src/billing/service.ts), the least recently read first, each
 * settled by one read. Returns how many were read.
 */
export async function settleCheckoutCredits(
  deps: CreditDeps,
  input: { limit: number; graceMinutes: number },
): Promise<number> {
  const payments = deps.payments;
  if (!payments) {
    return 0;
  }
  const due = await systemRun(deps.db, (tx) =>
    tx
      .select({ customerId: passCredits.customerId })
      .from(passCredits)
      .innerJoin(
        billingAccounts,
        and(
          eq(billingAccounts.customerId, passCredits.customerId),
          eq(billingAccounts.provider, payments.name),
        ),
      )
      .where(
        and(
          isNotNull(passCredits.checkoutSessionId),
          isNull(passCredits.redeemedAt),
          or(
            sql`${billingAccounts.planCheckoutId} is distinct from ${passCredits.checkoutSessionId}`,
            sql`${billingAccounts.planCheckoutExpiresAt} + make_interval(mins => ${input.graceMinutes}::int) < now()`,
          ),
        ),
      )
      .orderBy(sql`coalesce(${passCredits.balanceCheckedAt}, ${passCredits.grantedAt})`)
      .limit(input.limit),
  );
  let read = 0;
  for (const row of due) {
    if ((await settleHeldCredit(deps, row.customerId)) !== undefined) {
      read += 1;
    }
  }
  return read;
}

/**
 * When a credit of the buyer's last came off the first bill of a plan checkout, for the Plan
 * view's line; undefined when none did. Read from the columns the run role may read.
 */
export async function lastCheckoutCredit(
  tx: Tx,
  customerId: string,
): Promise<{ redeemedAt: Date } | undefined> {
  const [row] = await tx
    .select({ redeemedAt: passCredits.redeemedAt })
    .from(passCredits)
    .where(and(eq(passCredits.customerId, customerId), eq(passCredits.redeemedAs, "checkout")))
    .orderBy(desc(passCredits.redeemedAt))
    .limit(1);
  return row?.redeemedAt ? { redeemedAt: row.redeemedAt } : undefined;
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
