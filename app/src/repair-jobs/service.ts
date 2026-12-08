// The one-off repair job (docs/repair-job.md): its offer and checkout, its following of the
// payment provider, its hand-off to the shops side, its call outcomes and its end by the guarantee.
// The routes (src/http/repair-jobs.ts), the webhook (src/http/app.ts) and housekeeping (src/app.ts)
// reach a job only through this class.

import { randomUUID } from "node:crypto";
import type { Outbox } from "../actions/outbox.js";
import type { PassCheckout, PaymentsAdapter } from "../billing/payments.js";
import type { PassPrompt } from "../billing/stripe.js";
import { cleanText } from "../check/normalize.js";
import type { StoredCheck } from "../check/store.js";
import type { RepairJobSettings } from "../config.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { customerScope } from "../db/scope.js";
import { callJob, type JobFacts, jobFactsOf } from "./facts.js";
import {
  applyJobAnswer,
  cancelJob,
  claimJobLookup,
  claimShopsAsk,
  factsForWork,
  type JobRow,
  jobCheckoutKey,
  jobForPrompt,
  jobOf,
  jobsDue,
  jobsToSettle,
  jobsWaitingForShops,
  jobsWorkingWithCalls,
  liveJobForCheck,
  markApproved,
  markCallsDone,
  type OutcomeRecorded,
  type OutcomeRow,
  offeredJobOf,
  outcomesOf,
  type Recorded,
  recordShops,
  settleJob,
  startJobLookup,
  storeOffer,
  storeOutcome,
} from "./store.js";
import { type ProposedShop, type RepairJobWork, SHOPS_MAX } from "./work.js";

/** The most jobs one housekeeping pass asks the provider about, and the most it settles. */
export const JOBS_PER_PASS = 20;
/** How far an ask is put off while it is being made, so a failed one waits. */
const ASK_HOLD_MINUTES = 10;
/** How long after its approval a working job's calls are handed to the shops side again. */
const PLACE_AGAIN_AFTER_MINUTES = 5;

/**
 * One call's outcome as the shops side hands it over: the shape of ShopCallOutcome in
 * src/shops/caller.ts, the shop-call port the other half of step 4 defines. Written here
 * structurally so this folder builds without it; the lead joins the two at the merge.
 */
export type JobCallOutcome =
  | { kind: "quoted"; amountCents: number | null; summary: string; transcriptId: string }
  | { kind: "booked"; when: string; summary: string; transcriptId: string }
  | {
      kind:
        | "no_answer"
        | "voicemail"
        | "busy"
        | "wrong_number"
        | "closed"
        | "refused_ai"
        | "asked_not_to_call";
      transcriptId: string | null;
    }
  | { kind: "failed"; cause: string };

/** Why a checkout could not be offered, in fixed words, or undefined when it can be. */
export function jobCheckoutFault(
  made: PassCheckout,
  providerCustomerId: string,
  priceCents: number,
): string | undefined {
  if (made.providerCustomerId !== providerCustomerId) {
    return "the repair job's checkout is not for the customer's provider customer";
  }
  if (made.mode !== "payment") {
    return "the repair job's checkout is not a one-time payment";
  }
  if (made.currency !== "usd") {
    return "the repair job's checkout is not in US dollars";
  }
  if (made.amountSubtotalCents !== priceCents) {
    return "the repair job's checkout is not at the price the offer states";
  }
  return undefined;
}

/** What starting a checkout came to. */
export type CheckoutStart =
  | { kind: "checkout"; url: string; jobId: string }
  /** The customer's earlier checkout turned out paid: their job's page. */
  | { kind: "job"; jobId: string }
  /**
   * "too_long": the estimate's work is longer than a call can ask a shop to quote whole, so no
   * job is offered for it (the offer page says so and shows no form).
   */
  | { kind: "refused"; why: "no_total" | "too_long" | "processing" | "failed" };

export interface RepairJobsDeps {
  db: Db;
  clock: Clock;
  outbox: Outbox;
  payments?: PaymentsAdapter | undefined;
  /** The customer's bound provider customer, made when they have none (src/billing/service.ts). */
  billing: { providerCustomerFor(customerId: string): Promise<string> };
  work: RepairJobWork;
  settings: RepairJobSettings;
  /** Where a failure that leaves the job for the next ask is logged, in fixed words. */
  log?: ((line: string) => void) | undefined;
}

export class RepairJobs {
  constructor(private readonly deps: RepairJobsDeps) {}

  private now(): Date {
    return this.deps.clock.now();
  }

  private log(line: string): void {
    (this.deps.log ?? console.warn)(`repair job: ${line}`);
  }

  /** The facts of the job a check would start, or undefined when it cannot start one. */
  factsOf(check: StoredCheck): JobFacts | undefined {
    return jobFactsOf(check);
  }

  /** The customer's job, or undefined when it is not theirs. */
  job(customerId: string, jobId: string): Promise<JobRow | undefined> {
    return jobOf(this.deps.db, customerId, jobId);
  }

  /** Every call outcome of a job, oldest first. Asked only for a job already read as the customer's. */
  outcomes(jobId: string): Promise<OutcomeRow[]> {
    return outcomesOf(this.deps.db, jobId);
  }

  /** Sends what a change recorded, after its transaction has committed. */
  private async dispatch(customerId: string, recorded: Recorded): Promise<void> {
    for (const id of recorded.actionIds) {
      await this.deps.outbox.dispatch(customerScope(this.deps.db, customerId), id);
    }
  }

  /**
   * One checkout for a job from this check (docs/repair-job.md, "The payment"): a job from the same
   * check that is paid and not ended is answered instead, so its fee is never taken twice; the
   * customer's earlier offered job is settled first (expired when still open, followed when paid), then a
   * new job id, its checkout made at the provider and checked, and the job stored with it in one
   * step. Nothing is stored for a checkout that fails its check.
   */
  async startCheckout(input: {
    customerId: string;
    check: StoredCheck;
    zip: string;
    mileage: number | null;
  }): Promise<CheckoutStart> {
    const facts = jobFactsOf(input.check);
    if (!facts) {
      return { kind: "refused", why: "no_total" };
    }
    if (callJob(facts.jobLines) === undefined) {
      return { kind: "refused", why: "too_long" };
    }
    // A job already paid for this check is the answer: the same estimate is never charged twice.
    const live = await liveJobForCheck(this.deps.db, input.customerId, input.check.id);
    if (live) {
      return { kind: "job", jobId: live.id };
    }
    const payments = this.deps.payments;
    if (!payments) {
      return { kind: "refused", why: "failed" };
    }
    const earlier = await offeredJobOf(this.deps.db, input.customerId);
    if (earlier) {
      const settled = await this.settleEarlier(earlier);
      if (settled !== "none") {
        return settled === "paid"
          ? { kind: "job", jobId: earlier.id }
          : { kind: "refused", why: settled === "processing" ? "processing" : "failed" };
      }
    }
    const jobId = randomUUID();
    let made: PassCheckout;
    let providerCustomerId: string;
    try {
      providerCustomerId = await this.deps.billing.providerCustomerFor(input.customerId);
      made = await payments.createRepairJobCheckout({
        customerRef: input.customerId,
        idempotencyKey: jobCheckoutKey(jobId),
        providerCustomerId,
        jobId,
        returnPath: `/repair-jobs/${jobId}`,
      });
    } catch {
      this.log("a checkout could not be made");
      return { kind: "refused", why: "failed" };
    }
    const fault = jobCheckoutFault(
      made,
      providerCustomerId,
      this.deps.settings.REPAIR_JOB_PRICE_CENTS,
    );
    const stored = fault
      ? undefined
      : await storeOffer(this.deps.db, {
          jobId,
          customerId: input.customerId,
          checkId: input.check.id,
          facts,
          zip: input.zip,
          mileage: input.mileage,
          priceCents: this.deps.settings.REPAIR_JOB_PRICE_CENTS,
          provider: payments.name,
          sessionId: made.sessionId,
          now: this.now(),
        });
    if (!stored) {
      if (fault) {
        this.log(fault);
      }
      // Never left payable: a checkout with no job row could be paid and found by nobody.
      await payments
        .expireCheckout({ providerCustomerId, sessionId: made.sessionId })
        .catch(() => this.log("a checkout that was not stored could not be expired"));
      return { kind: "refused", why: "failed" };
    }
    return { kind: "checkout", url: made.url, jobId };
  }

  /**
   * What became of the customer's earlier offered job: asked fresh, and expired at the provider
   * while it is still open, so it can no longer be paid. "none" when a new checkout may be made.
   */
  private async settleEarlier(job: JobRow): Promise<"none" | "paid" | "processing" | "failed"> {
    const followed = await this.follow(job.customerId, job.id);
    if (!followed) {
      return "failed";
    }
    if (followed.status !== "offered") {
      return followed.status === "ended" ? "none" : "paid";
    }
    const payments = this.deps.payments;
    const binding = await this.bindingOf(job.customerId);
    if (!payments || !binding || !job.providerSessionId) {
      return "failed";
    }
    try {
      await payments.expireCheckout({
        providerCustomerId: binding,
        sessionId: job.providerSessionId,
      });
    } catch {
      // Refused when it is no longer open: the next ask says what it became.
    }
    const after = await this.follow(job.customerId, job.id);
    if (after?.status === "ended") {
      return "none";
    }
    if (after && after.status !== "offered") {
      return "paid";
    }
    return "processing";
  }

  private async bindingOf(customerId: string): Promise<string | undefined> {
    try {
      return await this.deps.billing.providerCustomerFor(customerId);
    } catch {
      return undefined;
    }
  }

  /**
   * The checkout of an offered job again, for "Pay" on its page: the same key gives the same
   * checkout while the provider keeps the key. A different one (the key has lapsed) is expired at
   * once and nothing is offered: the job's own checkout expires and a new offer can be made.
   */
  async payAgain(customerId: string, jobId: string): Promise<string | undefined> {
    const job = await jobOf(this.deps.db, customerId, jobId);
    const payments = this.deps.payments;
    if (job?.status !== "offered" || !payments || !job.providerSessionId) {
      return undefined;
    }
    try {
      const providerCustomerId = await this.deps.billing.providerCustomerFor(customerId);
      const made = await payments.createRepairJobCheckout({
        customerRef: customerId,
        idempotencyKey: jobCheckoutKey(job.id),
        providerCustomerId,
        jobId: job.id,
        returnPath: `/repair-jobs/${job.id}`,
      });
      if (made.sessionId !== job.providerSessionId) {
        await payments
          .expireCheckout({ providerCustomerId, sessionId: made.sessionId })
          .catch(() => this.log("a second checkout could not be expired"));
        return undefined;
      }
      return made.url;
    } catch {
      return undefined;
    }
  }

  /**
   * Asks the provider about one job now and applies the answer under the latest-ask rule, then
   * starts the shops side for a job that has just been paid. Answers the job as it then stands,
   * or undefined when it is not the customer's. A failed ask leaves the job owed an ask.
   */
  async follow(customerId: string, jobId: string): Promise<JobRow | undefined> {
    const job = await jobOf(this.deps.db, customerId, jobId);
    if (!job) {
      return undefined;
    }
    const seq = await startJobLookup(this.deps.db, {
      jobId,
      customerId,
      due: new Date(this.now().getTime() + ASK_HOLD_MINUTES * 60_000),
    });
    if (seq !== undefined) {
      await this.askAndApply(job, seq);
    }
    const after = (await jobOf(this.deps.db, customerId, jobId)) ?? job;
    await this.startWork(after);
    return (await jobOf(this.deps.db, customerId, jobId)) ?? after;
  }

  private async askAndApply(job: JobRow, seq: number): Promise<void> {
    const payments = this.deps.payments;
    if (!payments || payments.name !== job.provider || !job.providerSessionId) {
      return;
    }
    const binding = await this.bindingOf(job.customerId);
    if (!binding) {
      return;
    }
    let present: Awaited<ReturnType<PaymentsAdapter["presentPass"]>>;
    try {
      present = await payments.presentPass({
        providerCustomerId: binding,
        sessionId: job.providerSessionId,
      });
    } catch {
      this.log("the payment provider could not be asked, and the job is asked about again later");
      return;
    }
    const paymentId =
      present.kind === "paid" ? (present.providerPaymentId ?? undefined) : undefined;
    let refunds: Awaited<ReturnType<PaymentsAdapter["listRefunds"]>> | undefined;
    if (paymentId && job.status !== "offered") {
      refunds = await payments.listRefunds({ providerPaymentId: paymentId }).catch(() => undefined);
    }
    const { recorded } = await applyJobAnswer(this.deps.db, this.deps.outbox, {
      jobId: job.id,
      customerId: job.customerId,
      seq,
      present,
      refunds,
      now: this.now(),
      days: this.deps.settings.REPAIR_JOB_DAYS,
      marginMinutes: this.deps.settings.REPAIR_JOB_REFUND_REPLAY_MARGIN_MINUTES,
    });
    await this.dispatch(job.customerId, recorded);
  }

  /**
   * Asks the shops side for shops, once, for a job just paid (RepairJobWork.start). An empty answer
   * or a throw ends the job as not started, refunded in full: a failure on our side.
   */
  private async startWork(job: JobRow): Promise<void> {
    if (job.status !== "paid" || job.shopsAskedAt !== null) {
      return;
    }
    if (!(await claimShopsAsk(this.deps.db, job, this.now()))) {
      return;
    }
    const claimed = (await jobOf(this.deps.db, job.customerId, job.id)) ?? job;
    let shops: ProposedShop[] | undefined;
    try {
      shops = (await this.deps.work.start(factsForWork(claimed))).slice(0, SHOPS_MAX);
    } catch {
      this.log("the shops side could not find shops, and the job ends refunded");
      shops = undefined;
    }
    const recorded = await recordShops(this.deps.db, this.deps.outbox, {
      job: claimed,
      shops: shops?.map((shop) => ({
        shopId: shop.shopId,
        name: cleanText(shop.name, 120) ?? "A shop",
        phone: shop.phone,
        place: cleanText(shop.place, 120) ?? "",
      })),
      now: this.now(),
    });
    await this.dispatch(job.customerId, recorded);
  }

  /**
   * A verified delivery about a checkout or a payment (src/http/app.ts): the job it names is owed
   * an ask, and asked at once. False when no job names it, so the delivery is someone else's.
   */
  async prompt(prompt: PassPrompt): Promise<boolean> {
    const payments = this.deps.payments;
    if (!payments) {
      return false;
    }
    const found = await jobForPrompt(this.deps.db, {
      provider: payments.name,
      ...(prompt.sessionId !== undefined
        ? { sessionId: prompt.sessionId }
        : { paymentId: prompt.paymentId }),
      owedBy: this.now(),
    });
    if (!found) {
      return false;
    }
    // Asked now; a failure leaves the ask owed, which housekeeping makes.
    await this.follow(found.customerId, found.id).catch(() =>
      this.log("a delivery's ask failed, and housekeeping asks again"),
    );
    return true;
  }

  /**
   * The customer approved the calls on the job's page: handed to the shops side, then the job is
   * marked working, and only then are its calls placed. "not_ready" when the job is not paid with
   * shops listed, or its days have run out; and when it stopped being paid meanwhile (canceled or
   * ended between the two steps), its stored calls are withdrawn and none is placed.
   */
  async approve(customerId: string, jobId: string): Promise<"approved" | "not_ready" | "failed"> {
    const job = await jobOf(this.deps.db, customerId, jobId);
    if (!job) {
      return "not_ready";
    }
    if (job.status === "working") {
      return "approved";
    }
    if (job.status !== "paid" || !job.shops || job.shops.length === 0) {
      return "not_ready";
    }
    if (job.endsBy !== null && job.endsBy.getTime() <= this.now().getTime()) {
      // Its days have run out: the guarantee settles it, and no shop is called for it now.
      return "not_ready";
    }
    try {
      await this.deps.work.approve(factsForWork(job), job.shops);
    } catch {
      this.log("the shops side could not take an approval");
      return "failed";
    }
    if (!(await markApproved(this.deps.db, job, this.now()))) {
      const after = await jobOf(this.deps.db, customerId, jobId);
      if (after?.status === "working") {
        // A second press: the first marked it working and places the same calls.
        return "approved";
      }
      // Canceled or ended between the approval and now (a job never goes back to paid or
      // working): the calls just stored are refused, never placed, so no shop is called for a
      // job that was refunded.
      await this.deps.work
        .withdraw?.(factsForWork(job))
        .catch(() => this.log("the shops side could not withdraw a job's calls"));
      return "not_ready";
    }
    await this.placeCalls(job);
    return "approved";
  }

  /**
   * Has the shops side make a working job's approved calls (RepairJobWork.place). Only once the
   * job is working, so every outcome and refusal finds a job that takes it. A failure waits for
   * housekeeping, which asks again; placing twice places once.
   */
  private async placeCalls(job: JobRow): Promise<void> {
    const place = this.deps.work.place?.bind(this.deps.work);
    if (!place) {
      return;
    }
    await place(factsForWork(job)).catch(() =>
      this.log("the shops side could not place a job's calls, and housekeeping asks again"),
    );
  }

  /** The customer cancelled before approving the calls: ended, and refunded in full. */
  async cancel(customerId: string, jobId: string): Promise<boolean> {
    const { cancelled, recorded } = await cancelJob(this.deps.db, this.deps.outbox, {
      customerId,
      jobId,
      now: this.now(),
    });
    await this.dispatch(customerId, recorded);
    return cancelled;
  }

  /**
   * One call's outcome, from the shops side (the seam in src/repair-jobs/work.ts), recorded once
   * for its call's own id. Only a working job within its days takes one, and only for a call the
   * shops side stored for that job and that shop (RepairJobWork.storedCall).
   */
  async recordJobOutcome(input: {
    jobId: string;
    shopId: string;
    callId: string;
    outcome: JobCallOutcome;
  }): Promise<OutcomeRecorded> {
    const storedCall = this.deps.work.storedCall?.bind(this.deps.work);
    if (
      storedCall &&
      !(await storedCall({ jobId: input.jobId, callId: input.callId, shopId: input.shopId }))
    ) {
      return "not_its_call";
    }
    const { outcome } = input;
    const amount =
      outcome.kind === "quoted" &&
      outcome.amountCents !== null &&
      Number.isSafeInteger(outcome.amountCents) &&
      outcome.amountCents > 0
        ? outcome.amountCents
        : null;
    const summary =
      outcome.kind === "quoted" || outcome.kind === "booked"
        ? cleanText(outcome.summary, 600)
        : null;
    const transcriptId = "transcriptId" in outcome ? cleanText(outcome.transcriptId, 200) : null;
    return storeOutcome(this.deps.db, {
      jobId: input.jobId,
      shopId: input.shopId.slice(0, 200),
      callId: input.callId.slice(0, 200),
      kind: outcome.kind,
      amountCents: amount,
      summary,
      transcriptId,
      now: this.now(),
    });
  }

  /** The shops side will make no more calls for this job: it ends at the next settle. */
  async callsDone(jobId: string): Promise<boolean> {
    const marked = await markCallsDone(this.deps.db, jobId, this.now());
    if (marked) {
      await this.settleDue().catch(() => this.log("settling a job whose calls are done failed"));
    }
    return marked;
  }

  /** Ends every job whose calls are done or whose days have run out, by its guarantee. */
  async settleDue(): Promise<number> {
    const now = this.now();
    const due = await jobsToSettle(this.deps.db, { now, limit: JOBS_PER_PASS });
    for (const job of due) {
      const recorded = await settleJob(this.deps.db, this.deps.outbox, {
        jobId: job.id,
        customerId: job.customerId,
        now,
        savingMinCents: this.deps.settings.REPAIR_JOB_SAVING_MIN_CENTS,
      });
      await this.dispatch(job.customerId, recorded);
    }
    return due.length;
  }

  /**
   * Housekeeping's step (src/app.ts): the asks of the provider that are owed, the shops side
   * asked for jobs paid while it was not, and the jobs to end. Each ask is claimed and put off
   * first, so a failed one waits for the next pass.
   */
  async housekeeping(): Promise<{ asked: number; settled: number }> {
    const now = this.now();
    const due = await jobsDue(this.deps.db, { now, limit: JOBS_PER_PASS });
    let asked = 0;
    for (const found of due) {
      const seq = await claimJobLookup(this.deps.db, {
        jobId: found.id,
        customerId: found.customerId,
        now,
        until: new Date(now.getTime() + ASK_HOLD_MINUTES * 60_000),
      });
      const job = await jobOf(this.deps.db, found.customerId, found.id);
      if (seq === undefined || !job) {
        continue;
      }
      asked += 1;
      await this.askAndApply(job, seq);
    }
    for (const waiting of await jobsWaitingForShops(this.deps.db, { limit: JOBS_PER_PASS })) {
      const job = await jobOf(this.deps.db, waiting.customerId, waiting.id);
      if (job) {
        await this.startWork(job);
      }
    }
    // Step 4: calls approved for a working job and never handed to the caller (a crash between
    // the approval and the placing) are placed now; a call already placed is not placed again.
    if (this.deps.work.place) {
      for (const working of await jobsWorkingWithCalls(this.deps.db, {
        approvedBefore: new Date(now.getTime() - PLACE_AGAIN_AFTER_MINUTES * 60_000),
        limit: JOBS_PER_PASS,
      })) {
        const job = await jobOf(this.deps.db, working.customerId, working.id);
        if (job) {
          await this.placeCalls(job);
        }
      }
    }
    return { asked, settled: await this.settleDue() };
  }
}
