// Everything of a repair job that touches the database (docs/repair-job.md). Every write is the
// owner role's, in one transaction under the customer's lock, and every change of state that the
// customer hears of records its one email through the outbox in that same transaction, keyed from
// the job and the change, so it is never written twice. A job moves only forward (drizzle/0093).

import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { mailAddressOf } from "../account/service.js";
import type { Outbox } from "../actions/outbox.js";
import type { RepairJobMailEvent } from "../actions/payloads.js";
import { allowMessageToCustomer, allowRepairJobRefund } from "../agent/policy.js";
import type { PassPresent, ProviderRefundRecord } from "../billing/payments.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  REFUNDED_ENDS,
  type RepairJobEnd,
  type RepairJobOutcomeKind,
  type RepairJobRefundState,
  type RepairJobShop,
  repairJobOutcomes,
  repairJobs,
} from "../db/schema/repair.js";
import { actions } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { tellOwner } from "../owner/tell.js";
import type { JobFacts } from "./facts.js";
import { repairJobMailLead } from "./wording.js";

export type JobRow = typeof repairJobs.$inferSelect;
export type OutcomeRow = typeof repairJobOutcomes.$inferSelect;

/**
 * When an offered job is asked about again if nothing has been heard of it: a day and an hour,
 * after the 24 hours Stripe gives a checkout before it expires, as the pass's offer is.
 */
export const OFFER_ASK_AGAIN_MINUTES = 25 * 60;
/** How long after a refund's request its outcome is read, when the request's answer was lost. */
export const REFUND_READ_AFTER_MINUTES = 10;
/** How long Stripe keeps an idempotency key: a replay under it is the same refund only inside it. */
export const REFUND_KEY_HOURS = 24;
/** How long after a pending refund it is read again. */
export const REFUND_PENDING_HOURS = 6;
/** A refund Stripe made this long before our request still counts as made by it (clock skew). */
export const REFUND_CREATED_SKEW_MS = 60_000;

/** The key a job's checkout is made under at Stripe: from the job, so a second ask is the same. */
export function jobCheckoutKey(jobId: string): string {
  return idempotencyKey("repair-job-checkout", jobId);
}

/** The key a job's refund is requested under at Stripe: from the job, for the first and the replay. */
export function jobRefundProviderKey(jobId: string): string {
  return idempotencyKey("repair-job-refund", jobId);
}

/** The key of the action of one send of a job's refund: the first, and the one replay. */
export function jobRefundActionKey(jobId: string, replay: boolean): string {
  return replay ? `repair-job-refund-replay:${jobId}` : `repair-job-refund:${jobId}`;
}

/** The key of a job's email about one change: once for a job and a change. */
export function jobMailKey(jobId: string, event: RepairJobMailEvent): string {
  return `repair-job-mail:${jobId}:${event}`;
}

/** `reconcile_due_at` set to `at`, or kept when it is already set earlier. */
function dueBy(at: Date) {
  const time = sql`${at.toISOString()}::timestamptz`;
  return sql`least(coalesce(${repairJobs.reconcileDueAt}, ${time}), ${time})`;
}

function minutesFrom(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * 60_000);
}

/** The customer's job by its id, or undefined when it is not theirs. */
export async function jobOf(
  db: Db,
  customerId: string,
  jobId: string,
): Promise<JobRow | undefined> {
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(repairJobs)
      .where(and(eq(repairJobs.id, jobId), eq(repairJobs.customerId, customerId)))
      .limit(1);
    return row;
  });
}

/** A job's call outcomes, oldest first. */
export async function outcomesOf(db: Db, jobId: string): Promise<OutcomeRow[]> {
  return systemRun(db, (tx) =>
    tx
      .select()
      .from(repairJobOutcomes)
      .where(eq(repairJobOutcomes.jobId, jobId))
      .orderBy(asc(repairJobOutcomes.recordedAt)),
  );
}

/** The customer's one offered job, when they have one. */
export async function offeredJobOf(db: Db, customerId: string): Promise<JobRow | undefined> {
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(repairJobs)
      .where(and(eq(repairJobs.customerId, customerId), eq(repairJobs.status, "offered")))
      .limit(1);
    return row;
  });
}

/**
 * The customer's job from this check that has paid and not ended, when there is one: a second
 * offer of the same estimate answers it, so the job's fee is never charged twice.
 */
export async function liveJobForCheck(
  db: Db,
  customerId: string,
  checkId: string,
): Promise<JobRow | undefined> {
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(repairJobs)
      .where(
        and(
          eq(repairJobs.customerId, customerId),
          eq(repairJobs.checkId, checkId),
          inArray(repairJobs.status, ["paid", "working"]),
        ),
      )
      .limit(1);
    return row;
  });
}

/**
 * Stores an offered job with its checkout, in one step: the row is written only with the id of a
 * checkout the provider made and the billing code checked. Undefined when the customer already has
 * an offered job, or a job from this check that has not ended (the database's two indexes), so
 * the caller expires the new checkout.
 */
export async function storeOffer(
  db: Db,
  input: {
    jobId: string;
    customerId: string;
    checkId: string;
    facts: JobFacts;
    zip: string;
    mileage: number | null;
    priceCents: number;
    provider: string;
    sessionId: string;
    now: Date;
  },
): Promise<JobRow | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .insert(repairJobs)
      .values({
        id: input.jobId,
        customerId: input.customerId,
        checkId: input.checkId,
        vehicleYear: input.facts.vehicleYear,
        vehicleMake: input.facts.vehicleMake,
        vehicleModel: input.facts.vehicleModel,
        jobLines: input.facts.jobLines,
        estimateTotalCents: input.facts.estimateTotalCents,
        state: input.facts.state,
        zip: input.zip,
        mileage: input.mileage,
        priceCents: input.priceCents,
        provider: input.provider,
        providerSessionId: input.sessionId,
        offeredAt: input.now,
        reconcileDueAt: minutesFrom(input.now, OFFER_ASK_AGAIN_MINUTES),
        updatedAt: input.now,
      })
      .onConflictDoNothing()
      .returning();
    return row;
  });
}

/**
 * Starts one ask of the provider about a job, before the provider is asked: moves `lookup_seq` on
 * and makes sure an ask is owed by `due` at the latest. The answer is applied only while the
 * number it returns is still the job's (rule 12's latest ask).
 */
export async function startJobLookup(
  db: Db,
  input: { jobId: string; customerId: string; due: Date },
): Promise<number | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(repairJobs)
      .set({ lookupSeq: sql`${repairJobs.lookupSeq} + 1`, reconcileDueAt: dueBy(input.due) })
      .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)))
      .returning({ lookupSeq: repairJobs.lookupSeq });
    return row?.lookupSeq;
  });
}

/**
 * Housekeeping's start of an ask: as startJobLookup, but only while the ask is still due at `now`,
 * with the time moved out to `until`, so two passes cannot both ask and a failed ask is put off.
 */
export async function claimJobLookup(
  db: Db,
  input: { jobId: string; customerId: string; now: Date; until: Date },
): Promise<number | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(repairJobs)
      .set({ lookupSeq: sql`${repairJobs.lookupSeq} + 1`, reconcileDueAt: input.until })
      .where(
        and(
          eq(repairJobs.id, input.jobId),
          eq(repairJobs.customerId, input.customerId),
          lte(repairJobs.reconcileDueAt, input.now),
        ),
      )
      .returning({ lookupSeq: repairJobs.lookupSeq });
    return row?.lookupSeq;
  });
}

/** Jobs of any customer whose ask is due, the longest due first. */
export async function jobsDue(
  db: Db,
  input: { now: Date; limit: number },
): Promise<{ id: string; customerId: string }[]> {
  return systemRun(db, (tx) =>
    tx
      .select({ id: repairJobs.id, customerId: repairJobs.customerId })
      .from(repairJobs)
      .where(lte(repairJobs.reconcileDueAt, input.now))
      .orderBy(asc(repairJobs.reconcileDueAt))
      .limit(input.limit),
  );
}

/**
 * The job a verified delivery is a prompt for, found by the provider and the checkout's or the
 * payment's id alone, and owed an ask by `owedBy` in the same step, its `lookup_seq` moved on so
 * an ask begun before the delivery is not applied. Undefined when no job names that id.
 */
export async function jobForPrompt(
  db: Db,
  input: { provider: string; sessionId?: string; paymentId?: string; owedBy: Date },
): Promise<{ id: string; customerId: string } | undefined> {
  const by =
    input.sessionId !== undefined
      ? eq(repairJobs.providerSessionId, input.sessionId)
      : input.paymentId !== undefined
        ? eq(repairJobs.providerPaymentId, input.paymentId)
        : undefined;
  if (!by) {
    return undefined;
  }
  return systemRun(db, async (tx) => {
    const [found] = await tx
      .select({ id: repairJobs.id, customerId: repairJobs.customerId })
      .from(repairJobs)
      .where(and(eq(repairJobs.provider, input.provider), by))
      .limit(1);
    if (!found) {
      return undefined;
    }
    await lockCustomer(tx, found.customerId);
    await tx
      .update(repairJobs)
      .set({ lookupSeq: sql`${repairJobs.lookupSeq} + 1`, reconcileDueAt: dueBy(input.owedBy) })
      .where(eq(repairJobs.id, found.id));
    return found;
  });
}

/** The actions a change recorded, to dispatch once its transaction has committed. */
export interface Recorded {
  actionIds: string[];
}

/** Records a job's one email about `event`, when the customer has an address to email. */
async function recordMail(
  tx: Tx,
  outbox: Outbox,
  job: JobRow,
  event: RepairJobMailEvent,
  recorded: Recorded,
): Promise<void> {
  if ((await mailAddressOf(tx, job.customerId)) === undefined) {
    return;
  }
  const { action, created } = await outbox.record(tx, {
    customerId: job.customerId,
    kind: "mail.send",
    idempotencyKey: jobMailKey(job.id, event),
    payload: {
      kind: "repair_job",
      lead: repairJobMailLead(event, job),
      repairJob: { id: job.id, event },
    },
    status: "approved",
    grant: allowMessageToCustomer(`the email that tells the customer their repair job is ${event}`),
  });
  if (created) {
    recorded.actionIds.push(action.id);
  }
}

/**
 * Whether a refund of this job is on its way: recorded or being sent. A send whose outcome is not
 * known is finished, as the pass counts it: Stripe's refunds decide what it came to, and the one
 * replay under the same key is safe (drizzle/0096 narrowed the database's index to match).
 */
async function refundInFlight(tx: Tx, jobId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "refund.repair_job"),
        sql`${actions.payload} ->> 'jobId' = ${jobId}`,
        inArray(actions.status, ["approved", "sending"]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Records the send of a job's refund, with its own grant, from the stored job alone. */
async function recordRefund(
  tx: Tx,
  outbox: Outbox,
  job: JobRow,
  replay: boolean,
  recorded: Recorded,
): Promise<void> {
  const endReason = job.endReason;
  const grant = allowRepairJobRefund({
    endReason:
      endReason === "no_saving" || endReason === "cancelled" || endReason === "not_started"
        ? endReason
        : undefined,
    refundOwed: job.refundState === "owed" || (replay && job.refundState === "requested"),
    refundInFlight: await refundInFlight(tx, job.id),
  });
  if (!grant) {
    return;
  }
  const { action, created } = await outbox.record(tx, {
    customerId: job.customerId,
    kind: "refund.repair_job",
    idempotencyKey: jobRefundActionKey(job.id, replay),
    payload: { jobId: job.id },
    status: "approved",
    grant,
  });
  if (created) {
    recorded.actionIds.push(action.id);
  }
}

/**
 * Ends a job, in the caller's transaction under the customer's lock: its end, its email, and for an
 * end that refunds, the refund's state, amount and send. Nothing is done for a job already ended.
 */
async function endJob(
  tx: Tx,
  outbox: Outbox,
  job: JobRow,
  end: RepairJobEnd,
  now: Date,
  recorded: Recorded,
  result?: { bestQuoteCents: number; bestShopId: string; savingCents: number },
): Promise<JobRow | undefined> {
  const refunds = REFUNDED_ENDS.includes(end) && job.amountPaidCents !== null;
  const [ended] = await tx
    .update(repairJobs)
    .set({
      status: "ended",
      endReason: end,
      endedAt: now,
      updatedAt: now,
      ...(result ?? {}),
      ...(refunds ? { refundState: "owed" as const, refundAmountCents: job.amountPaidCents } : {}),
    })
    .where(and(eq(repairJobs.id, job.id), sql`${repairJobs.status} <> 'ended'`))
    .returning();
  if (!ended) {
    return undefined;
  }
  if (end !== "checkout_expired" && end !== "disputed") {
    await recordMail(tx, outbox, ended, end, recorded);
  }
  if (refunds) {
    await recordRefund(tx, outbox, ended, false, recorded);
  }
  return ended;
}

/** A refund's state, read or found, written with the owner's fault when code cannot settle it. */
async function markRefund(
  tx: Tx,
  job: JobRow,
  to: { state: RepairJobRefundState; reason?: string; detail?: string | null; askAt?: Date | null },
  extra: Partial<typeof repairJobs.$inferInsert>,
  now: Date,
): Promise<void> {
  await tx
    .update(repairJobs)
    .set({
      refundState: to.state,
      refundReason: to.state === "needs_owner" ? (to.reason ?? "unknown") : null,
      ...(to.detail !== undefined ? { refundDetail: to.detail } : {}),
      ...(to.askAt !== undefined ? { reconcileDueAt: to.askAt } : {}),
      ...extra,
      updatedAt: now,
    })
    .where(eq(repairJobs.id, job.id));
  if (to.state === "needs_owner" && job.refundState !== "needs_owner") {
    await tellOwner(tx, { fault: "repair_job_refund_needs_owner", about: job.id });
  }
}

/** A code from Stripe kept for the owner: lower-case letters and underscores, or null. */
function codeOf(value: string | null | undefined): string | null {
  return value && /^[a-z_]{1,60}$/.test(value) ? value : null;
}

/**
 * Our refund among a payment's refunds: by the id stored when Stripe answered our request, else
 * the one whose metadata names this job, of the whole amount, made no earlier than our request
 * (less the skew). Undefined when none is ours; "ambiguous" when more than one could be.
 */
export function ourJobRefund(
  job: Pick<JobRow, "id" | "providerRefundId" | "refundAmountCents" | "refundRequestedAt">,
  refunds: readonly ProviderRefundRecord[],
): ProviderRefundRecord | "ambiguous" | undefined {
  if (job.providerRefundId) {
    return refunds.find((refund) => refund.id === job.providerRefundId);
  }
  const since = job.refundRequestedAt
    ? job.refundRequestedAt.getTime() - REFUND_CREATED_SKEW_MS
    : Number.POSITIVE_INFINITY;
  const ours = refunds.filter(
    (refund) =>
      refund.repairJobId === job.id &&
      refund.amountCents === job.refundAmountCents &&
      refund.createdAt.getTime() >= since,
  );
  if (ours.length > 1) {
    return "ambiguous";
  }
  return ours[0];
}

/**
 * Applies what the provider says of a job's payment now, under the customer's lock, only while
 * `lookup_seq` is still `seq` (rule 12's latest ask). `refunds` is the payment's refunds read with
 * the answer, or undefined when there is no payment or they could not be read.
 *
 * - An offered job: paid makes it paid (its days start), expired ends it unpaid, open or
 *   processing asks again later. A payment first seen already disputed or refunded in full ends
 *   the job for that cause at once, with no "paid" email and no work started.
 * - A paid job's payment disputed ends it as disputed (the owner told), or, for a job whose
 *   refund is not settled, hands the refund to the owner: Stripe refunds nothing while a dispute
 *   is open.
 * - A payment refunded in full ends a job that has not ended as refunded at the provider, and
 *   settles a refund of ours that is not settled.
 * - A refund of ours is settled by Stripe's status for it.
 */
export async function applyJobAnswer(
  db: Db,
  outbox: Outbox,
  input: {
    jobId: string;
    customerId: string;
    seq: number;
    present: PassPresent;
    refunds: readonly ProviderRefundRecord[] | undefined;
    now: Date;
    days: number;
    marginMinutes: number;
  },
): Promise<{ applied: boolean; recorded: Recorded; job?: JobRow }> {
  const recorded: Recorded = { actionIds: [] };
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [job] = await tx
      .select()
      .from(repairJobs)
      .where(
        and(
          eq(repairJobs.id, input.jobId),
          eq(repairJobs.customerId, input.customerId),
          eq(repairJobs.lookupSeq, input.seq),
        ),
      )
      .limit(1);
    if (!job) {
      return { applied: false, recorded };
    }
    const { present, now } = input;
    const clear = { reconcileDueAt: null, updatedAt: now };
    if (job.status === "offered") {
      if (present.kind === "open" || present.kind === "processing") {
        await tx
          .update(repairJobs)
          .set({ reconcileDueAt: minutesFrom(now, OFFER_ASK_AGAIN_MINUTES), updatedAt: now })
          .where(eq(repairJobs.id, job.id));
        return { applied: true, recorded, job };
      }
      if (present.kind === "expired") {
        await tx.update(repairJobs).set(clear).where(eq(repairJobs.id, job.id));
        const ended = await endJob(tx, outbox, job, "checkout_expired", now, recorded);
        return { applied: true, recorded, job: ended };
      }
      if (present.providerPaymentId === null || present.amountPaidCents <= 0) {
        // A job's checkout takes no promotion code: a paid answer with nothing charged is not one
        // of ours to fulfil. Left for the owner by the fault of a refund that cannot be settled.
        await tx.update(repairJobs).set(clear).where(eq(repairJobs.id, job.id));
        return { applied: true, recorded, job };
      }
      const [paid] = await tx
        .update(repairJobs)
        .set({
          status: "paid",
          paidAt: now,
          providerPaymentId: present.providerPaymentId,
          amountPaidCents: present.amountPaidCents,
          endsBy: new Date(now.getTime() + input.days * 24 * 60 * 60_000),
          ...clear,
        })
        .where(eq(repairJobs.id, job.id))
        .returning();
      if (!paid) {
        return { applied: false, recorded };
      }
      // A payment already disputed or refunded in full when it is first seen paid starts no work:
      // the job ends for that cause in this same step, with no "paid" email, so no shop search is
      // paid for and no call is listed for a payment that is not there.
      if (present.disputed) {
        const ended = await endJob(tx, outbox, paid, "disputed", now, recorded);
        await tellOwner(tx, { fault: "repair_job_disputed", about: job.id });
        return { applied: true, recorded, job: ended ?? paid };
      }
      if (present.capturedCents > 0 && present.refundedCents >= present.capturedCents) {
        const ended = await endJob(tx, outbox, paid, "refunded_at_provider", now, recorded);
        return { applied: true, recorded, job: ended ?? paid };
      }
      await recordMail(tx, outbox, paid, "paid", recorded);
      // A payment refunded in part at once is followed by the next ask, at once.
      if (present.refundedCents > 0) {
        await tx.update(repairJobs).set({ reconcileDueAt: now }).where(eq(repairJobs.id, job.id));
      }
      return { applied: true, recorded, job: paid };
    }
    if (present.kind !== "paid") {
      // A paid job's checkout cannot become anything else; nothing to apply.
      await tx.update(repairJobs).set(clear).where(eq(repairJobs.id, job.id));
      return { applied: true, recorded, job };
    }
    let current: JobRow = job;
    await tx.update(repairJobs).set(clear).where(eq(repairJobs.id, job.id));
    const unsettled = current.refundState === "owed" || current.refundState === "requested";
    if (present.disputed) {
      if (current.status !== "ended") {
        current = (await endJob(tx, outbox, current, "disputed", now, recorded)) ?? current;
        await tellOwner(tx, { fault: "repair_job_disputed", about: job.id });
        return { applied: true, recorded, job: current };
      }
      if (unsettled) {
        await markRefund(tx, current, { state: "needs_owner", reason: "disputed" }, {}, now);
        await tellOwner(tx, { fault: "repair_job_disputed", about: job.id });
      }
      return { applied: true, recorded, job: current };
    }
    const wholeRefunded =
      present.capturedCents > 0 && present.refundedCents >= present.capturedCents;
    if (current.status !== "ended") {
      if (wholeRefunded) {
        current =
          (await endJob(tx, outbox, current, "refunded_at_provider", now, recorded)) ?? current;
      }
      return { applied: true, recorded, job: current };
    }
    if (!unsettled) {
      return { applied: true, recorded, job: current };
    }
    await settleRefund(tx, outbox, current, input, wholeRefunded, recorded);
    return { applied: true, recorded, job: current };
  });
}

/**
 * Settles a job's refund that is owed or requested from the payment's refunds as just read
 * (docs/repair-job.md, "The refund"). A refund code cannot settle goes to the owner, once.
 */
async function settleRefund(
  tx: Tx,
  outbox: Outbox,
  job: JobRow,
  input: { refunds: readonly ProviderRefundRecord[] | undefined; now: Date; marginMinutes: number },
  wholeRefunded: boolean,
  recorded: Recorded,
): Promise<void> {
  const { now } = input;
  const refunds = input.refunds;
  if (refunds === undefined) {
    // Not read: asked again soon, never decided on nothing.
    await markRefund(
      tx,
      job,
      { state: job.refundState ?? "owed", askAt: minutesFrom(now, REFUND_READ_AFTER_MINUTES) },
      {},
      now,
    );
    return;
  }
  const ours = ourJobRefund(job, refunds);
  if (ours === "ambiguous") {
    await markRefund(tx, job, { state: "needs_owner", reason: "ambiguous_refunds" }, {}, now);
    return;
  }
  if (ours) {
    const settled = { providerRefundId: ours.id };
    switch (ours.status) {
      case "succeeded":
        await markRefund(tx, job, { state: "gone_through" }, settled, now);
        return;
      case "pending":
        await markRefund(
          tx,
          job,
          {
            state: ours.pendingReason === "insufficient_funds" ? "needs_owner" : "requested",
            reason: "balance_short",
            askAt: new Date(now.getTime() + REFUND_PENDING_HOURS * 60 * 60_000),
          },
          settled,
          now,
        );
        return;
      case "requires_action":
        await markRefund(
          tx,
          job,
          { state: "needs_owner", reason: "requires_action" },
          settled,
          now,
        );
        return;
      case "failed":
        await markRefund(
          tx,
          job,
          { state: "needs_owner", reason: "refund_failed", detail: codeOf(ours.failureReason) },
          settled,
          now,
        );
        return;
      case "canceled":
        // Only a person cancels a refund, in the dashboard: the owner's own act, followed.
        await markRefund(tx, job, { state: "stopped" }, settled, now);
        return;
    }
  }
  if (wholeRefunded) {
    // Refunded in full by someone else meanwhile: nothing more is owed.
    await markRefund(tx, job, { state: "gone_through" }, {}, now);
    return;
  }
  if (refunds.length > 0) {
    await markRefund(tx, job, { state: "needs_owner", reason: "found_other_refunds" }, {}, now);
    return;
  }
  const sends = await refundSends(tx, job.id);
  if (job.refundState === "owed") {
    // Not yet asked at Stripe. Its first send is recorded when there is none; while one is on its
    // way nothing is done; a first send that ended without reaching Stripe gets the one replay,
    // and a replay that ended so goes to the owner. Never more than two sends.
    if (sends.first === undefined) {
      await recordRefund(tx, outbox, job, false, recorded);
    } else if (sends.first === "finished" && sends.replay === undefined) {
      await recordRefund(tx, outbox, job, true, recorded);
    } else if (sends.first === "finished" && sends.replay === "finished") {
      await markRefund(tx, job, { state: "needs_owner", reason: "not_sent" }, {}, now);
    }
    return;
  }
  if (sends.first === "in_flight" || sends.replay === "in_flight") {
    // A send is still on its way: its own outcome comes first.
    await markRefund(
      tx,
      job,
      { state: "requested", askAt: minutesFrom(now, REFUND_READ_AFTER_MINUTES) },
      {},
      now,
    );
    return;
  }
  // Asked, and Stripe holds no refund of it: our request may never have arrived. One replay under
  // the same key, from a read made at least REFUND_READ_AFTER_MINUTES after the request and while
  // the key still holds; past that, the owner.
  const askedAt = (job.refundReplayedAt ?? job.refundRequestedAt)?.getTime() ?? now.getTime();
  const keyEnds =
    (job.refundRequestedAt?.getTime() ?? now.getTime()) +
    REFUND_KEY_HOURS * 60 * 60_000 -
    input.marginMinutes * 60_000;
  if (now.getTime() - askedAt < REFUND_READ_AFTER_MINUTES * 60_000) {
    await markRefund(
      tx,
      job,
      { state: "requested", askAt: new Date(askedAt + REFUND_READ_AFTER_MINUTES * 60_000) },
      {},
      now,
    );
    return;
  }
  if (job.refundReplayedAt === null && sends.replay === undefined && now.getTime() < keyEnds) {
    await recordRefund(tx, outbox, job, true, recorded);
    return;
  }
  await markRefund(
    tx,
    job,
    {
      state: "needs_owner",
      reason: job.refundReplayedAt ? "unknown_after_replay" : "unknown_after_a_day",
    },
    {},
    now,
  );
}

/**
 * Where the two sends of a job's refund stand: none, on their way, or finished. A send whose
 * outcome is not known is finished, as the pass's (pass-refund-store.ts): what it came to is read
 * from Stripe's refunds, so a lost request reaches the replay or the owner and is never asked
 * about for good.
 */
async function refundSends(
  tx: Tx,
  jobId: string,
): Promise<{ first?: "in_flight" | "finished"; replay?: "in_flight" | "finished" }> {
  const rows = await tx
    .select({ key: actions.idempotencyKey, status: actions.status })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "refund.repair_job"),
        inArray(actions.idempotencyKey, [
          jobRefundActionKey(jobId, false),
          jobRefundActionKey(jobId, true),
        ]),
      ),
    );
  const stateOf = (key: string) => {
    const row = rows.find((found) => found.key === key);
    if (!row) {
      return undefined;
    }
    return row.status === "approved" || row.status === "sending"
      ? ("in_flight" as const)
      : ("finished" as const);
  };
  const first = stateOf(jobRefundActionKey(jobId, false));
  const replay = stateOf(jobRefundActionKey(jobId, true));
  return { ...(first ? { first } : {}), ...(replay ? { replay } : {}) };
}

/** What the refunder may send now, as read under the customer's lock just before the request. */
export type RefundDoor =
  | { open: true; providerPaymentId: string; amountCents: number; replay: boolean }
  | { open: false; why: string };

/**
 * The door of a job's refund, as the owner under the customer's lock, immediately before the one
 * request: the job's refund is still owed (or, for the one replay, requested and not yet
 * replayed), the action is still `sending` under this worker's claim, and it is marked requested
 * (or replayed) in the same step, so no second worker passes.
 */
export async function refundDoor(
  db: Db,
  input: { jobId: string; customerId: string; actionId: string; claimedAt: Date; now: Date },
): Promise<RefundDoor> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [claim] = await tx
      .select({ key: actions.idempotencyKey })
      .from(actions)
      .where(
        and(
          eq(actions.id, input.actionId),
          eq(actions.status, "sending"),
          eq(actions.updatedAt, input.claimedAt),
        ),
      )
      .limit(1);
    if (!claim) {
      return { open: false, why: "the send is no longer this worker's" };
    }
    const replay = claim.key === jobRefundActionKey(input.jobId, true);
    const [job] = await tx
      .select()
      .from(repairJobs)
      .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)))
      .limit(1);
    if (!job || job.providerPaymentId === null || job.refundAmountCents === null) {
      return { open: false, why: "the job has no refund to send" };
    }
    const wanted = replay
      ? job.refundState === "owed" ||
        (job.refundState === "requested" && job.refundReplayedAt === null)
      : job.refundState === "owed";
    if (!wanted) {
      return { open: false, why: "the job's refund is not owed now" };
    }
    // The read of the outcome is owed from here, so a process that stops before the request's
    // answer is stored still has the job asked about again.
    await tx
      .update(repairJobs)
      .set({
        refundState: "requested",
        refundRequestedAt: job.refundRequestedAt ?? input.now,
        ...(replay ? { refundReplayedAt: input.now } : {}),
        reconcileDueAt: dueBy(minutesFrom(input.now, REFUND_READ_AFTER_MINUTES)),
        updatedAt: input.now,
      })
      .where(eq(repairJobs.id, job.id));
    return {
      open: true,
      providerPaymentId: job.providerPaymentId,
      amountCents: job.refundAmountCents,
      replay,
    };
  });
}

/** After the request: Stripe's refund id kept, and the outcome read after `askAt`. */
export async function recordRefundMade(
  db: Db,
  input: { jobId: string; customerId: string; refundId: string; askAt: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    await tx
      .update(repairJobs)
      .set({ providerRefundId: input.refundId, reconcileDueAt: dueBy(input.askAt) })
      .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)));
  });
}

/** An ask of the provider owed about a job by `askAt`. */
export async function recordJobAsk(
  db: Db,
  input: { jobId: string; customerId: string; askAt: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    await tx
      .update(repairJobs)
      .set({ reconcileDueAt: dueBy(input.askAt) })
      .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)));
  });
}

/** Stripe refused the request with a reason: the owner's, with Stripe's code kept. */
export async function recordRefundRefused(
  db: Db,
  input: { jobId: string; customerId: string; detail: string | null; now: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [job] = await tx
      .select()
      .from(repairJobs)
      .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)))
      .limit(1);
    if (job && (job.refundState === "requested" || job.refundState === "owed")) {
      await markRefund(
        tx,
        job,
        { state: "needs_owner", reason: "refused", detail: codeOf(input.detail) },
        {},
        input.now,
      );
    }
  });
}

/** The job's facts for the shops side. */
export function factsForWork(job: JobRow) {
  return {
    jobId: job.id,
    customerId: job.customerId,
    vehicleYear: job.vehicleYear,
    vehicleMake: job.vehicleMake,
    vehicleModel: job.vehicleModel,
    jobLines: job.jobLines,
    zip: job.zip,
    mileage: job.mileage,
    endsBy: job.endsBy ?? job.offeredAt,
  };
}

/**
 * Claims the one ask of the shops side for a paid job: true only for the first caller, which then
 * calls RepairJobWork.start once.
 */
export async function claimShopsAsk(db: Db, job: JobRow, now: Date): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, job.customerId);
    const [row] = await tx
      .update(repairJobs)
      .set({ shopsAskedAt: now, updatedAt: now })
      .where(
        and(
          eq(repairJobs.id, job.id),
          eq(repairJobs.status, "paid"),
          isNull(repairJobs.shopsAskedAt),
        ),
      )
      .returning({ id: repairJobs.id });
    return row !== undefined;
  });
}

/** Paid jobs whose one ask of the shops side has not been made: a process stopped in between. */
export async function jobsWaitingForShops(
  db: Db,
  input: { limit: number },
): Promise<{ id: string; customerId: string }[]> {
  return systemRun(db, (tx) =>
    tx
      .select({ id: repairJobs.id, customerId: repairJobs.customerId })
      .from(repairJobs)
      .where(and(eq(repairJobs.status, "paid"), isNull(repairJobs.shopsAskedAt)))
      .orderBy(asc(repairJobs.paidAt))
      .limit(input.limit),
  );
}

/**
 * Working jobs whose calls are not done, approved before `approvedBefore`, oldest first: those
 * whose approved calls housekeeping hands to the shops side again (RepairJobWork.place).
 */
export async function jobsWorkingWithCalls(
  db: Db,
  input: { approvedBefore: Date; limit: number },
): Promise<{ id: string; customerId: string }[]> {
  return systemRun(db, (tx) =>
    tx
      .select({ id: repairJobs.id, customerId: repairJobs.customerId })
      .from(repairJobs)
      .where(
        and(
          eq(repairJobs.status, "working"),
          isNull(repairJobs.callsDoneAt),
          lte(repairJobs.approvedAt, input.approvedBefore),
        ),
      )
      .orderBy(asc(repairJobs.approvedAt))
      .limit(input.limit),
  );
}

/** Stores the shops found for a job, or ends it as not started when none could be. */
export async function recordShops(
  db: Db,
  outbox: Outbox,
  input: { job: JobRow; shops: RepairJobShop[] | undefined; now: Date },
): Promise<Recorded> {
  const recorded: Recorded = { actionIds: [] };
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.job.customerId);
    const [job] = await tx
      .select()
      .from(repairJobs)
      .where(eq(repairJobs.id, input.job.id))
      .limit(1);
    if (job?.status !== "paid" || job.shops !== null) {
      return;
    }
    if (!input.shops || input.shops.length === 0) {
      await endJob(tx, outbox, job, "not_started", input.now, recorded);
      return;
    }
    await tx
      .update(repairJobs)
      .set({ shops: input.shops, updatedAt: input.now })
      .where(eq(repairJobs.id, job.id));
  });
  return recorded;
}

/** Marks a paid job working once the shops side has taken the approval. */
export async function markApproved(db: Db, job: JobRow, now: Date): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, job.customerId);
    const [row] = await tx
      .update(repairJobs)
      .set({ status: "working", approvedAt: now, updatedAt: now })
      .where(
        and(eq(repairJobs.id, job.id), eq(repairJobs.status, "paid"), isNotNull(repairJobs.shops)),
      )
      .returning({ id: repairJobs.id });
    return row !== undefined;
  });
}

/** Ends a paid job the customer cancelled before approving the calls, with its refund. */
export async function cancelJob(
  db: Db,
  outbox: Outbox,
  input: { customerId: string; jobId: string; now: Date },
): Promise<{ cancelled: boolean; recorded: Recorded }> {
  const recorded: Recorded = { actionIds: [] };
  const cancelled = await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [job] = await tx
      .select()
      .from(repairJobs)
      .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)))
      .limit(1);
    if (job?.status !== "paid") {
      return false;
    }
    return (await endJob(tx, outbox, job, "cancelled", input.now, recorded)) !== undefined;
  });
  return { cancelled, recorded };
}

/**
 * What recordJobOutcome did with one call's outcome. "not_its_call": the call is not one the shops
 * side stored for this job and this shop, so nothing is stored.
 */
export type OutcomeRecorded =
  | "recorded"
  | "already"
  | "no_such_job"
  | "not_its_call"
  | "not_working"
  | "too_late";

/** Stores one call's outcome for a working job, once for its call id, before the job's days end. */
export async function storeOutcome(
  db: Db,
  input: {
    jobId: string;
    shopId: string;
    callId: string;
    kind: RepairJobOutcomeKind;
    amountCents: number | null;
    summary: string | null;
    transcriptId: string | null;
    now: Date;
  },
): Promise<OutcomeRecorded> {
  return systemRun(db, async (tx) => {
    const [found] = await tx
      .select({ customerId: repairJobs.customerId })
      .from(repairJobs)
      .where(eq(repairJobs.id, input.jobId))
      .limit(1);
    if (!found) {
      return "no_such_job";
    }
    await lockCustomer(tx, found.customerId);
    const [job] = await tx.select().from(repairJobs).where(eq(repairJobs.id, input.jobId)).limit(1);
    if (job?.status !== "working") {
      return "not_working";
    }
    if (job.endsBy !== null && job.endsBy.getTime() <= input.now.getTime()) {
      return "too_late";
    }
    const [row] = await tx
      .insert(repairJobOutcomes)
      .values({
        customerId: job.customerId,
        jobId: job.id,
        shopId: input.shopId,
        callId: input.callId,
        kind: input.kind,
        amountCents: input.amountCents,
        summary: input.summary,
        transcriptId: input.transcriptId,
        recordedAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ id: repairJobOutcomes.id });
    return row ? "recorded" : "already";
  });
}

/** Marks a working job's calls done, so the next settle ends it. */
export async function markCallsDone(db: Db, jobId: string, now: Date): Promise<boolean> {
  return systemRun(db, async (tx) => {
    const [found] = await tx
      .select({ customerId: repairJobs.customerId })
      .from(repairJobs)
      .where(eq(repairJobs.id, jobId))
      .limit(1);
    if (!found) {
      return false;
    }
    await lockCustomer(tx, found.customerId);
    const [row] = await tx
      .update(repairJobs)
      .set({ callsDoneAt: now, updatedAt: now })
      .where(
        and(
          eq(repairJobs.id, jobId),
          eq(repairJobs.status, "working"),
          isNull(repairJobs.callsDoneAt),
        ),
      )
      .returning({ id: repairJobs.id });
    return row !== undefined;
  });
}

/** The best quote of a job's outcomes among its own shops: the lowest amount quoted. */
export function bestQuote(
  job: Pick<JobRow, "shops">,
  outcomes: readonly Pick<OutcomeRow, "kind" | "amountCents" | "shopId">[],
): { amountCents: number; shopId: string } | undefined {
  const shops = new Set((job.shops ?? []).map((shop) => shop.shopId));
  let best: { amountCents: number; shopId: string } | undefined;
  for (const outcome of outcomes) {
    if (
      outcome.kind === "quoted" &&
      outcome.amountCents !== null &&
      shops.has(outcome.shopId) &&
      (best === undefined || outcome.amountCents < best.amountCents)
    ) {
      best = { amountCents: outcome.amountCents, shopId: outcome.shopId };
    }
  }
  return best;
}

/** Jobs that may be ready to end: working with calls done, or paid or working past their days. */
export async function jobsToSettle(
  db: Db,
  input: { now: Date; limit: number },
): Promise<{ id: string; customerId: string }[]> {
  return systemRun(db, (tx) =>
    tx
      .select({ id: repairJobs.id, customerId: repairJobs.customerId })
      .from(repairJobs)
      .where(
        or(
          and(eq(repairJobs.status, "working"), isNotNull(repairJobs.callsDoneAt)),
          and(inArray(repairJobs.status, ["paid", "working"]), lte(repairJobs.endsBy, input.now)),
        ),
      )
      .orderBy(asc(repairJobs.endsBy))
      .limit(input.limit),
  );
}

/**
 * Ends one job whose calls are done or whose days have run out, by its guarantee, from stored rows
 * alone: the lowest quote of its own shops recorded within its days, when below the estimate by at
 * least `savingMinCents`, keeps the fee; anything else refunds it in full. A paid job never
 * approved ends the same way when its days run out.
 */
export async function settleJob(
  db: Db,
  outbox: Outbox,
  input: { jobId: string; customerId: string; now: Date; savingMinCents: number },
): Promise<Recorded> {
  const recorded: Recorded = { actionIds: [] };
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [job] = await tx
      .select()
      .from(repairJobs)
      .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)))
      .limit(1);
    if (!job || (job.status !== "paid" && job.status !== "working")) {
      return;
    }
    const due = job.endsBy !== null && job.endsBy.getTime() <= input.now.getTime();
    if (!due && !(job.status === "working" && job.callsDoneAt !== null)) {
      return;
    }
    const outcomes = await tx
      .select({
        kind: repairJobOutcomes.kind,
        amountCents: repairJobOutcomes.amountCents,
        shopId: repairJobOutcomes.shopId,
      })
      .from(repairJobOutcomes)
      .where(
        and(
          eq(repairJobOutcomes.jobId, job.id),
          job.endsBy ? lte(repairJobOutcomes.recordedAt, job.endsBy) : undefined,
        ),
      );
    const best = bestQuote(job, outcomes);
    const saving = best ? job.estimateTotalCents - best.amountCents : 0;
    if (best && saving >= input.savingMinCents && saving > 0) {
      await endJob(tx, outbox, job, "saving_found", input.now, recorded, {
        bestQuoteCents: best.amountCents,
        bestShopId: best.shopId,
        savingCents: saving,
      });
      return;
    }
    await endJob(tx, outbox, job, "no_saving", input.now, recorded);
  });
  return recorded;
}
