// A customer's open repair job checkout, closed before their deletion's door (docs/repair-job.md,
// "Deletion"). A checkout still open at Stripe could be paid after the customer's rows are gone;
// so before the door, each offered job's checkout is expired at Stripe and Stripe's answer read
// fresh. An answer of expired ends the job as checkout_expired here, under rule 12's latest ask;
// any other answer (paid, still processing, or none) leaves the job offered with an ask owed, and
// the door, which counts an offered job, refuses until a fresh ask has settled it.
//
// It needs only what the deletion already has (the database, the outbox, the payments adapter and
// the clock), so src/deletion/ reaches it without the job's service.

import type { Outbox } from "../actions/outbox.js";
import type { PassPresent, PaymentsAdapter } from "../billing/payments.js";
import { providerCustomerOf } from "../billing/store.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { customerScope } from "../db/scope.js";
import { applyJobAnswer, offeredJobOf, startJobLookup } from "./store.js";

/** How far the ask made here is put off, so a failed one is made again by housekeeping. */
const ASK_HOLD_MINUTES = 10;

/**
 * Expires the customer's offered job's checkout at Stripe and ends the job when Stripe says it is
 * expired. True when the customer has no offered job left; false when one is still offered (it
 * holds the deletion's door). Never throws for the provider: a failure leaves the job offered.
 */
export async function closeOfferedJob(
  deps: { db: Db; outbox: Outbox; payments: PaymentsAdapter | undefined; clock: Clock },
  customerId: string,
): Promise<boolean> {
  const job = await offeredJobOf(deps.db, customerId);
  if (!job) {
    return true;
  }
  const payments = deps.payments;
  const binding = await providerCustomerOf(deps.db, customerId);
  if (
    !payments ||
    payments.name !== job.provider ||
    binding?.provider !== job.provider ||
    !job.providerSessionId
  ) {
    return false;
  }
  const now = deps.clock.now();
  const seq = await startJobLookup(deps.db, {
    jobId: job.id,
    customerId,
    due: new Date(now.getTime() + ASK_HOLD_MINUTES * 60_000),
  });
  if (seq === undefined) {
    return false;
  }
  const checkout = {
    providerCustomerId: binding.providerCustomerId,
    sessionId: job.providerSessionId,
  };
  let present: PassPresent;
  try {
    present = await payments.expireCheckout(checkout);
  } catch {
    // Refused when it is no longer open: what it became is read.
    try {
      present = await payments.presentPass(checkout);
    } catch {
      return false;
    }
  }
  if (present.kind !== "expired") {
    // Paid or still processing: the ask stays owed, and housekeeping applies it with the job's
    // own settings. The door waits.
    return false;
  }
  const { recorded } = await applyJobAnswer(deps.db, deps.outbox, {
    jobId: job.id,
    customerId,
    seq,
    present,
    refunds: undefined,
    now: deps.clock.now(),
    // Not read for an expired answer: no days start and no refund is settled.
    days: 0,
    marginMinutes: 0,
  });
  for (const id of recorded.actionIds) {
    await deps.outbox.dispatch(customerScope(deps.db, customerId), id);
  }
  return (await offeredJobOf(deps.db, customerId)) === undefined;
}
