// What billing does (docs/billing.md): a billing.changed event changes the buyer's plan and
// tells them in fixed words, with no model run (rule 7), and plan links are made by code and
// sealed at once (rule 5), so that the address is only ever opened by the outbox at send time.

import type { Outbox } from "../actions/outbox.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import type { BillingChanged } from "../events/types.js";
import type { Vault } from "../secrets/vault.js";
import type { PlanSettings } from "./entitlements.js";
import { type PaymentsAdapter, PaymentsError, type PresentState } from "./payments.js";
import {
  applyPlanChange,
  bindProviderCustomer,
  buyerForChange,
  providerCustomerOf,
} from "./store.js";
import type {
  BillingBuyer,
  BillingEventInput,
  BillingEvents,
  PlanLinks,
  ProviderChange,
} from "./types.js";

export interface BillingDeps {
  db: Db;
  outbox: Outbox;
  vault: Vault;
  clock: Clock;
  /** The payment provider. Left out when payments are off: then no link is ever made. */
  payments?: PaymentsAdapter | undefined;
  /** What the plans allow, for the texts that tell the buyer of a change of plan. */
  settings: PlanSettings;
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
    // Asked outside any transaction: a slow provider must not hold the buyer's lock.
    const present = await this.presentStateFor(input.event);
    const text = await applyPlanChange(this.deps.db, this.deps.outbox, {
      customerId: scope.customerId,
      eventId: input.eventId,
      change: input.event,
      present,
      conversationId,
      settings: this.deps.settings,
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
    const providerCustomerId = await this.providerCustomerFor(customerId);
    const { url } = await payments.createCheckout({
      customerRef: customerId,
      // Its own key for the provider, made from the text's, so that a second try of the same
      // text asks for the same checkout.
      idempotencyKey: idempotencyKey("checkout", key),
      providerCustomerId,
    });
    return this.deps.vault.seal(url);
  }

  /**
   * The provider customer the buyer is bound to, made at the provider and stored first when
   * there is none (docs/billing.md, rule 8). Called before any checkout is made, so every
   * payment lands on a provider customer that a stored row already names: a delivery is
   * then matched to its buyer from that row alone. Throws when the provider fails, and when
   * payments are off.
   */
  async providerCustomerFor(customerId: string): Promise<string> {
    const payments = this.needPayments();
    const stored = await providerCustomerOf(this.deps.db, customerId);
    if (stored && stored.provider === payments.name) {
      return stored.providerCustomerId;
    }
    // Asked outside any transaction: a slow provider must not hold the buyer's lock.
    const made = await payments.ensureCustomer({ customerRef: customerId });
    return bindProviderCustomer(this.deps.db, {
      customerId,
      provider: payments.name,
      providerCustomerId: made.providerCustomerId,
      now: this.deps.clock.now(),
    });
  }

  /** Which buyer a verified delivery is about, asked by the webhook route before it raises the event. */
  buyerFor(change: ProviderChange): Promise<BillingBuyer> {
    return buyerForChange(this.deps.db, change);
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

  /**
   * What the provider says of the event's customer now (docs/billing.md, rule 12), or
   * undefined when it cannot be asked or does not answer. Then the event's own word is
   * applied, under the guards applyPlanChange keeps for it: no worse than taking every event
   * at its word, which is all there was before.
   */
  private async presentStateFor(change: BillingChanged): Promise<PresentState | undefined> {
    const payments = this.deps.payments;
    // Ids from another provider mean nothing to this one.
    if (!payments || payments.name !== change.provider || !change.providerCustomerId) {
      return undefined;
    }
    try {
      return await payments.presentState({ providerCustomerId: change.providerCustomerId });
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.warn(
        `billing: the provider's present state could not be read, so the event's own word is applied (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
      return undefined;
    }
  }

  private needPayments(): PaymentsAdapter {
    if (!this.deps.payments) {
      throw new PaymentsError("payments are not connected");
    }
    return this.deps.payments;
  }
}
