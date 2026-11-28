// What billing does (docs/billing.md): a billing.changed event changes the buyer's plan and
// tells them in fixed words, with no model run (rule 7), and plan links are made by code and
// sealed at once (rule 5), so that the address is only ever opened by the outbox at send time.

import type { Outbox } from "../actions/outbox.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import type { Vault } from "../secrets/vault.js";
import { type PaymentsAdapter, PaymentsError } from "./payments.js";
import { applyPlanChange, buyerForClaim, providerCustomerOf } from "./store.js";
import type {
  BillingBuyer,
  BillingClaim,
  BillingEventInput,
  BillingEvents,
  PlanLinks,
} from "./types.js";

export interface BillingDeps {
  db: Db;
  outbox: Outbox;
  vault: Vault;
  clock: Clock;
  /** The payment provider. Left out when payments are off: then no link is ever made. */
  payments?: PaymentsAdapter | undefined;
}

export class Billing implements BillingEvents, PlanLinks {
  constructor(private readonly deps: BillingDeps) {}

  get connected(): boolean {
    return this.deps.payments !== undefined;
  }

  async apply(input: BillingEventInput): Promise<{ replied: boolean }> {
    const { scope } = input;
    // The router matched the event to this buyer and the runner opened their scope from it.
    // A scope for anyone else would change the wrong buyer's plan, so it is refused outright.
    if (input.event.customerId !== scope.customerId) {
      throw new Error("a billing event was handed to another buyer's scope");
    }
    // Found in the buyer's own scope: asked as the owner, the same question would look
    // across every customer's threads. The scope renews the event's hold first, so a run
    // that was replaced stops here, before the owner's write. That write is keyed from the
    // event as well, so a second run of it changes nothing.
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const text = await applyPlanChange(this.deps.db, this.deps.outbox, {
      customerId: scope.customerId,
      eventId: input.eventId,
      change: input.event,
      conversationId,
      now: this.deps.clock.now(),
    });
    if (!text) {
      return { replied: false };
    }
    // If this send does not happen now, housekeeping sends the recorded text later.
    const sent = await this.deps.outbox.dispatch(scope, text.id);
    return { replied: sent.status === "sent" };
  }

  async sealedCheckout(customerId: string, key: string): Promise<string> {
    const payments = this.needPayments();
    const account = await providerCustomerOf(this.deps.db, customerId);
    const { url } = await payments.createCheckout({
      customerRef: customerId,
      // Its own key for the provider, made from the text's, so that a second try of the same
      // text asks for the same checkout.
      idempotencyKey: idempotencyKey("checkout", key),
      providerCustomerId:
        account && account.provider === payments.name ? account.providerCustomerId : undefined,
    });
    return this.deps.vault.seal(url);
  }

  /** Which buyer a verified delivery is about, asked by the webhook route before it raises the event. */
  buyerFor(claim: BillingClaim): Promise<BillingBuyer> {
    return buyerForClaim(this.deps.db, claim);
  }

  /** The name of the payment provider whose ids the webhook's events carry, when payments are on. */
  get providerName(): string | undefined {
    return this.deps.payments?.name;
  }

  async sealedPortal(customerId: string): Promise<string | undefined> {
    const payments = this.needPayments();
    const account = await providerCustomerOf(this.deps.db, customerId);
    // Ids from another provider mean nothing to this one.
    if (!account || account.provider !== payments.name) {
      return undefined;
    }
    const { url } = await payments.createPortal({
      providerCustomerId: account.providerCustomerId,
    });
    return this.deps.vault.seal(url);
  }

  private needPayments(): PaymentsAdapter {
    if (!this.deps.payments) {
      throw new PaymentsError("payments are not connected");
    }
    return this.deps.payments;
  }
}
