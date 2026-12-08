// What sends a repair job's one refund (docs/repair-job.md, "The refund"). The outbox calls it when
// it sends a refund.repair_job action that store.ts recorded. It reads, as the owner, the payment
// the job was paid with and the amount stored when the refund was decided: the action names the
// job and nothing more, so no amount and no payment id comes from a model, a tool or the payload.
// The pass's refund (src/billing/pass-refunds.ts) is the pattern, and none of it is changed.
//
// In this order, and nothing leaves until the last step:
// 1. The payment's present state and its refunds are read fresh. Only a payment that is paid, not
//    disputed, captured for exactly the stored amount, and holds no refund at all may be refunded
//    by code; anything else sends nothing, and the job is asked about at once, where its outcome
//    is settled for its cause.
// 2. The door (refundDoor in store.ts), under the customer's lock: the refund is still owed (or,
//    for the one replay, requested and not yet replayed), and the send is still this worker's.
// 3. One request, for the stored amount, under the one key made from the job.

import { and, eq } from "drizzle-orm";
import {
  type PaymentsAdapter,
  PaymentsAlreadyRefunded,
  PaymentsRefused,
} from "../billing/payments.js";
import { providerCustomerOf } from "../billing/store.js";
import { DefiniteFailure } from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { repairJobs } from "../db/schema/repair.js";
import { systemRun } from "../db/scope.js";
import {
  jobRefundProviderKey,
  REFUND_READ_AFTER_MINUTES,
  recordJobAsk,
  recordRefundMade,
  recordRefundRefused,
  refundDoor,
} from "./store.js";

/** What the outbox asks to refund a repair job. */
export interface RepairJobRefunds {
  refund(input: {
    customerId: string;
    jobId: string;
    /** The send's own action, and its claim time as the outbox set it: the door checks both. */
    actionId: string;
    claimedAt: Date;
  }): Promise<{ providerRef: string }>;
}

export class RepairJobRefunder implements RepairJobRefunds {
  constructor(
    private readonly deps: { db: Db; clock: Clock; payments?: PaymentsAdapter | undefined },
  ) {}

  async refund(input: {
    customerId: string;
    jobId: string;
    actionId: string;
    claimedAt: Date;
  }): Promise<{ providerRef: string }> {
    const job = await systemRun(this.deps.db, async (tx) => {
      const [row] = await tx
        .select({
          provider: repairJobs.provider,
          sessionId: repairJobs.providerSessionId,
          paymentId: repairJobs.providerPaymentId,
          amountCents: repairJobs.refundAmountCents,
        })
        .from(repairJobs)
        .where(and(eq(repairJobs.id, input.jobId), eq(repairJobs.customerId, input.customerId)))
        .limit(1);
      return row;
    });
    if (!job?.sessionId || !job.paymentId || job.amountCents === null) {
      throw new DefiniteFailure("the repair job has no refund to send");
    }
    const payments = this.deps.payments;
    const binding = await providerCustomerOf(this.deps.db, input.customerId);
    if (!payments || payments.name !== job.provider || binding?.provider !== job.provider) {
      throw new DefiniteFailure("the repair job's payment provider is not connected");
    }
    const now = () => this.deps.clock.now();
    const soon = () => new Date(now().getTime() + REFUND_READ_AFTER_MINUTES * 60_000);
    const ask = { jobId: input.jobId, customerId: input.customerId };
    // 1. The payment as Stripe has it now, and its refunds, read immediately before the request.
    let present: Awaited<ReturnType<PaymentsAdapter["presentPass"]>>;
    let refunds: Awaited<ReturnType<PaymentsAdapter["listRefunds"]>>;
    try {
      present = await payments.presentPass({
        providerCustomerId: binding.providerCustomerId,
        sessionId: job.sessionId,
      });
      refunds = await payments.listRefunds({ providerPaymentId: job.paymentId });
    } catch {
      await recordJobAsk(this.deps.db, { ...ask, askAt: soon() });
      throw new DefiniteFailure("the payment could not be read, so no refund was sent");
    }
    if (
      present.kind !== "paid" ||
      present.providerPaymentId !== job.paymentId ||
      present.capturedCents !== job.amountCents ||
      present.disputed ||
      present.refundedCents !== 0 ||
      refunds.length > 0
    ) {
      await recordJobAsk(this.deps.db, { ...ask, askAt: now() });
      throw new DefiniteFailure(
        "the payment is not one code refunds by itself now, so no refund was sent",
      );
    }
    // 2. The door, immediately before the request leaves.
    const door = await refundDoor(this.deps.db, {
      ...ask,
      actionId: input.actionId,
      claimedAt: input.claimedAt,
      now: now(),
    });
    if (!door.open) {
      await recordJobAsk(this.deps.db, { ...ask, askAt: now() });
      throw new DefiniteFailure(`no refund was sent: ${door.why}`);
    }
    // 3. The one request.
    try {
      const made = await payments.refundRepairJob({
        providerPaymentId: door.providerPaymentId,
        idempotencyKey: jobRefundProviderKey(input.jobId),
        jobId: input.jobId,
        amountCents: door.amountCents,
      });
      await recordRefundMade(this.deps.db, { ...ask, refundId: made.id, askAt: soon() });
      return { providerRef: `${payments.name}:${made.id}` };
    } catch (error) {
      if (error instanceof PaymentsAlreadyRefunded) {
        // This request added nothing, and someone refunded the payment meanwhile: read at once.
        await recordJobAsk(this.deps.db, { ...ask, askAt: now() });
        throw new DefiniteFailure("the payment was already refunded");
      }
      if (error instanceof PaymentsRefused) {
        // Never sent again; Stripe's code is kept for the owner. A dispute is seen by the next read.
        await recordRefundRefused(this.deps.db, {
          ...ask,
          detail: error.details.stripeCode ?? null,
          now: now(),
        });
        throw new DefiniteFailure("the payment provider refused the refund");
      }
      // Not known: found out by reading the payment's refunds after a while.
      await recordJobAsk(this.deps.db, { ...ask, askAt: soon() });
      throw new Error("the payment provider did not confirm the refund");
    }
  }
}
