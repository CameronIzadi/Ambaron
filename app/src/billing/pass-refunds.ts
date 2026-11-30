// What sends a Buying Pass's one refund (docs/pass.md, rule 12, and "Every outcome of a refund").
// The outbox calls it when it sends a refund.make action that pass-refund-store.ts recorded. It
// reads, as the owner, the one payment the pass was bought with and the amount stored with the
// obligation: the action names the pass and nothing more, so no amount and no payment id ever
// comes from a model, a tool or the payload.
//
// In this order, and nothing leaves until the last step:
// 1. The payment's present state and its refunds are read fresh. Only a payment that is paid,
//    not disputed, captured for exactly the stored amount, and has no refund at all, of any
//    status (N1), may be refunded by code; anything else sends nothing, and the pass is read
//    again at once, where the outcome is settled for its cause.
// 2. The door (refundDoor in pass-store.ts): under the buyer's lock, on the database's clock,
//    this is still the current obligation and the current send, under this worker's own claim;
//    a replay is unused and inside the key's 24 hours less the margin (N4).
// 3. One request, for the stored amount always (N2), under the one key made from the pass.
// What Stripe answers stores only the refund's id (N3) or a refusal's disposition; the read that
// follows settles the rest.

import { DefiniteFailure } from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { REFUND_READ_AFTER_MINUTES } from "./pass-refund-store.js";
import {
  passRefundProviderKey,
  recordRefundAsk,
  recordRefundCreated,
  recordRefundRefused,
  refundDoor,
  refundTarget,
} from "./pass-store.js";
import { type PaymentsAdapter, PaymentsAlreadyRefunded, PaymentsRefused } from "./payments.js";
import { providerCustomerOf } from "./store.js";

/** What the outbox asks to refund a pass. */
export interface PassRefunds {
  refund(input: {
    customerId: string;
    passId: string;
    /** The send's own action, and its claim time as the outbox set it: the door checks both. */
    actionId: string;
    claimedAt: Date;
    /** The action's own key, kept for the record: the provider's key is made from the pass. */
    idempotencyKey: string;
  }): Promise<{ providerRef: string }>;
}

export class PassRefunder implements PassRefunds {
  constructor(
    private readonly deps: {
      db: Db;
      clock: Clock;
      payments?: PaymentsAdapter | undefined;
      /** PASS_REFUND_REPLAY_MARGIN_MINUTES. */
      marginMinutes: number;
    },
  ) {}

  async refund(input: {
    customerId: string;
    passId: string;
    actionId: string;
    claimedAt: Date;
    idempotencyKey: string;
  }): Promise<{ providerRef: string }> {
    const target = await refundTarget(this.deps.db, input);
    if (!target) {
      throw new DefiniteFailure("the pass has no refund to send");
    }
    const payments = this.deps.payments;
    const binding = await providerCustomerOf(this.deps.db, input.customerId);
    if (!payments || payments.name !== target.provider || binding?.provider !== target.provider) {
      throw new DefiniteFailure("the pass's payment provider is not connected");
    }
    const now = () => this.deps.clock.now();
    const soon = () => new Date(now().getTime() + REFUND_READ_AFTER_MINUTES * 60_000);
    const ask = { passId: input.passId, customerId: input.customerId };
    // 1. The payment as Stripe has it now, and its refunds, read immediately before the request.
    let fresh:
      | {
          present: Awaited<ReturnType<PaymentsAdapter["presentPass"]>>;
          refunds: Awaited<ReturnType<PaymentsAdapter["listRefunds"]>>;
        }
      | undefined;
    try {
      const present = await payments.presentPass({
        providerCustomerId: binding.providerCustomerId,
        sessionId: target.sessionId,
      });
      const refunds = await payments.listRefunds({ providerPaymentId: target.providerPaymentId });
      fresh = { present, refunds };
    } catch {
      await recordRefundAsk(this.deps.db, { ...ask, askAt: soon() });
      throw new DefiniteFailure("the payment could not be read, so no refund was sent");
    }
    const { present, refunds } = fresh;
    if (
      present.kind !== "paid" ||
      present.providerPaymentId !== target.providerPaymentId ||
      present.capturedCents !== target.amountCents ||
      present.disputed ||
      present.refundedCents !== 0 ||
      refunds.length > 0
    ) {
      // Not a payment code refunds by itself (N1, N2): nothing is sent, and the read that
      // follows at once settles it for its cause.
      await recordRefundAsk(this.deps.db, { ...ask, askAt: now() });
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
      providerPaymentId: target.providerPaymentId,
      amountCents: target.amountCents,
      marginMinutes: this.deps.marginMinutes,
    });
    if (!door.open) {
      await recordRefundAsk(this.deps.db, { ...ask, askAt: now() });
      throw new DefiniteFailure(`no refund was sent: ${door.why}`);
    }
    // 3. The one request.
    try {
      const made = await payments.refundPass({
        providerPaymentId: target.providerPaymentId,
        idempotencyKey: passRefundProviderKey(input.passId),
        passId: input.passId,
        amountCents: target.amountCents,
      });
      // Its id and a read after a while: the buyer has just been told the refund started, and
      // hears it went through from Stripe's record of it, later (Sol's finding 10).
      await recordRefundCreated(this.deps.db, { ...ask, refundId: made.id, askAt: soon() });
      // The provider's name with its id, as a text's reference is kept.
      return { providerRef: `${payments.name}:${made.id}` };
    } catch (error) {
      // The provider's words are not kept: they can quote what was sent.
      if (error instanceof PaymentsAlreadyRefunded) {
        // This request added nothing, and someone refunded the payment meanwhile: reads only.
        await recordRefundRefused(this.deps.db, {
          ...ask,
          reason: "found_other_refunds",
          detail: "charge_already_refunded",
          askAt: now(),
        });
        throw new DefiniteFailure("the payment was already refunded");
      }
      if (error instanceof PaymentsRefused) {
        // Never sent again; Stripe's code is kept for the owner's list. A disputed payment is
        // recorded with its text by the read that follows, which sees the dispute.
        await recordRefundRefused(this.deps.db, {
          ...ask,
          reason: "refused",
          detail: error.details.stripeCode ?? "no_code",
          askAt: now(),
        });
        throw new DefiniteFailure("the payment provider refused the refund");
      }
      // Not known: found out by reading the payment's refunds after a while, never retried blind.
      await recordRefundAsk(this.deps.db, { ...ask, askAt: soon() });
      throw new Error("the payment provider did not confirm the refund");
    }
  }
}
