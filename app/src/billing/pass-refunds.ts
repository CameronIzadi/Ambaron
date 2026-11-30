// What sends a Buying Pass's one refund (docs/pass.md, rule 12, and the outcomes table there).
// The outbox calls it when it sends a refund.make action that pass-refund-store.ts recorded. It
// reads, as the owner, the one payment the pass was bought with and the amount fixed when the
// refund was decided: the action names the pass and nothing more, so no amount and no payment id
// ever comes from a model, a tool or the payload.
//
// It is one request under one idempotency key made from the pass, so a send that finds out what
// became of an earlier one is the same request at Stripe. Immediately before it, the payment's
// present state is read: a disputed payment, or one already refunded in full, gets no refund
// from us (Sol's finding 6). What Stripe answers is written on the pass; whatever it is, the pass
// is owed an ask, and the payment's refunds at Stripe say what became of the refund.

import { DefiniteFailure } from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { REFUND_READ_AFTER_MINUTES } from "./pass-refund-store.js";
import { passRefundProviderKey, recordRefundOutcome, refundTarget } from "./pass-store.js";
import { type PaymentsAdapter, PaymentsAlreadyRefunded, PaymentsRefused } from "./payments.js";
import { providerCustomerOf } from "./store.js";

/** What the outbox asks to refund a pass. */
export interface PassRefunds {
  refund(input: {
    customerId: string;
    passId: string;
    /** The action's own key, kept for the record: the provider's key is made from the pass. */
    idempotencyKey: string;
  }): Promise<{ providerRef: string }>;
}

/** The refusals that mean the payment is disputed: the dispute decides, and we refund nothing. */
const DISPUTED_CODES = new Set(["charge_disputed", "refund_disputed_payment"]);

export class PassRefunder implements PassRefunds {
  constructor(
    private readonly deps: { db: Db; clock: Clock; payments?: PaymentsAdapter | undefined },
  ) {}

  async refund(input: {
    customerId: string;
    passId: string;
    idempotencyKey: string;
  }): Promise<{ providerRef: string }> {
    const target = await refundTarget(this.deps.db, input);
    if (!target) {
      throw new DefiniteFailure("the pass has no refund to make");
    }
    const payments = this.deps.payments;
    const binding = await providerCustomerOf(this.deps.db, input.customerId);
    if (!payments || payments.name !== target.provider || binding?.provider !== target.provider) {
      throw new DefiniteFailure("the pass's payment provider is not connected");
    }
    const now = () => this.deps.clock.now();
    const soon = () => new Date(now().getTime() + REFUND_READ_AFTER_MINUTES * 60_000);
    // The payment as Stripe has it now, read immediately before the request.
    let present: Awaited<ReturnType<PaymentsAdapter["presentPass"]>>;
    try {
      present = await payments.presentPass({
        providerCustomerId: binding.providerCustomerId,
        sessionId: target.sessionId,
      });
    } catch {
      await recordRefundOutcome(this.deps.db, { ...input, askAt: soon() });
      throw new DefiniteFailure(
        "the payment's present state could not be read, so no refund was sent",
      );
    }
    if (
      present.kind !== "paid" ||
      present.disputed ||
      present.refundedCents >= present.amountPaidCents
    ) {
      await recordRefundOutcome(this.deps.db, { ...input, askAt: now() });
      throw new DefiniteFailure(
        "the payment is disputed or already refunded, so no refund was sent",
      );
    }
    try {
      const made = await payments.refundPass({
        providerPaymentId: target.providerPaymentId,
        idempotencyKey: passRefundProviderKey(input.passId),
        passId: input.passId,
        amountCents: target.amountCents < target.paidCents ? target.amountCents : undefined,
      });
      // Read again after a while, even when Stripe answered succeeded: the buyer has just been
      // told the refund started, and hears it went through from Stripe's record of it, later.
      await recordRefundOutcome(this.deps.db, { ...input, record: made, askAt: soon() });
      // The provider's name with its id, as a text's reference is kept.
      return { providerRef: `${payments.name}:${made.id}` };
    } catch (error) {
      // The provider's words are not kept: they can quote what was sent.
      if (error instanceof PaymentsAlreadyRefunded) {
        // This request added nothing; the refunds at Stripe say what happened.
        await recordRefundOutcome(this.deps.db, { ...input, askAt: now() });
        throw new DefiniteFailure("the payment was already refunded in full");
      }
      if (error instanceof PaymentsRefused) {
        const code = error.details.stripeCode;
        const disputed = code !== undefined && DISPUTED_CODES.has(code);
        await recordRefundOutcome(this.deps.db, {
          ...input,
          stop: disputed ? "disputed" : "refused",
          askAt: now(),
        });
        throw new DefiniteFailure(
          disputed ? "the payment is disputed" : "the payment provider refused the refund",
        );
      }
      // Not known: found out by reading the payment's refunds after a while, never retried blind.
      await recordRefundOutcome(this.deps.db, { ...input, askAt: soon() });
      throw new Error("the payment provider did not confirm the refund");
    }
  }
}
