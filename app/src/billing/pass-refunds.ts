// What sends a refund of a Buying Pass's payment (docs/pass.md, "Refunds"). The outbox calls it
// when it sends a refund.make action that pass-store.ts recorded. It reads, as the owner, the one
// payment the pass was bought with and refunds it in full: the action names the pass and nothing
// more, so no amount and no payment id ever comes from a model, a tool or the payload.
//
// A clear refusal by the provider is a definite failure; any other error is an unknown outcome,
// which the outbox never sends again (AGENTS.md, rule 3). Either way the pass is already owed an
// ask (recordPassRefund set it), and the provider's own word about the payment settles it.

import { DefiniteFailure } from "../channels/types.js";
import type { Db } from "../db/client.js";
import { refundTarget } from "./pass-store.js";
import { type PaymentsAdapter, PaymentsRefused } from "./payments.js";

/** What the outbox asks to refund a pass. */
export interface PassRefunds {
  refund(input: {
    customerId: string;
    passId: string;
    /** The action's own key, sent to the provider so a repeat of it is the same refund. */
    idempotencyKey: string;
  }): Promise<{ providerRef: string }>;
}

export class PassRefunder implements PassRefunds {
  constructor(private readonly deps: { db: Db; payments?: PaymentsAdapter | undefined }) {}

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
    if (!payments || payments.name !== target.provider) {
      throw new DefiniteFailure("the pass's payment provider is not connected");
    }
    try {
      const made = await payments.refundPass({
        providerPaymentId: target.providerPaymentId,
        idempotencyKey: input.idempotencyKey,
      });
      // The provider's name with its id, as a text's reference is kept.
      return { providerRef: `${payments.name}:${made.refundId}` };
    } catch (error) {
      // The provider's words are not kept: they can quote what was sent.
      if (error instanceof PaymentsRefused) {
        throw new DefiniteFailure("the payment provider refused the refund");
      }
      throw new Error("the payment provider did not confirm the refund");
    }
  }
}
