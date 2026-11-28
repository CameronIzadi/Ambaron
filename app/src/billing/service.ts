// What billing does (docs/billing.md): a billing.changed event changes the buyer's plan and
// tells them in fixed words, with no model run (rule 7), and plan links are made by code and
// sealed at once (rule 5), so that the address is only ever opened by the outbox at send time.

import type { Outbox } from "../actions/outbox.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import { customerScope } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import type { PlanSettings } from "./entitlements.js";
import { type PaymentsAdapter, PaymentsError, type PresentState } from "./payments.js";
import {
  applyPlanChange,
  bindProviderCustomer,
  buyerForChange,
  claimReconcile,
  markReconcileDue,
  providerCustomerOf,
  reconcileDue,
} from "./store.js";
import type {
  BillingBuyer,
  BillingEventInput,
  BillingEvents,
  PlanLinks,
  ProviderChange,
} from "./types.js";

/**
 * How long after the provider could not be asked, while an event was handled, the buyer's
 * plan is asked for again: soon, since the buyer may have just paid.
 */
export const RECONCILE_FIRST_MINUTES = 5;
/** How long a failed ask again is put off. A fixed interval: Stripe's outages are short. */
export const RECONCILE_AGAIN_MINUTES = 15;
/** The most buyers asked for again in one housekeeping pass, so one pass stays short. */
export const RECONCILE_BATCH = 20;

/** What one pass of asking again did. */
export interface ReconcilePass {
  /** Buyers whose plan the provider was asked for. */
  asked: number;
  /** Of those, the answers that were applied. */
  applied: number;
  /** Of those, the asks that failed and were put off. */
  postponed: number;
}

function minutesFrom(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * 60_000);
}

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
    const { event } = input;
    const payments = this.deps.payments;
    // Ids from another provider mean nothing to this one, and only the provider's present
    // word is ever applied (docs/billing.md, rule 12), so such an event changes nothing.
    if (!payments || payments.name !== event.provider || !event.providerCustomerId) {
      console.warn(
        "billing: a plan event names no customer of the connected provider, so nothing changed",
      );
      return { replied: false };
    }
    const providerCustomerId = event.providerCustomerId;
    // Found in the buyer's own scope: asked as the owner, the same question would look
    // across every customer's threads. The scope renews the event's hold first, so a run
    // that was replaced stops here, before the owner's write. The text that write may record
    // is keyed from the change of plan, so a second run of the event, or the pass that asks
    // again, cannot text it twice.
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    // Asked outside any transaction: a slow provider must not hold the buyer's lock.
    const present = await this.askPresent(providerCustomerId);
    if (!present) {
      // The event's own word is never applied in the provider's place: a late "active" for
      // a replaced subscription, or a late "past_due" for one that recovered, would win. The
      // plan stays as it is and housekeeping asks again.
      await markReconcileDue(this.deps.db, {
        customerId: scope.customerId,
        provider: payments.name,
        providerCustomerId,
        at: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
      });
      console.warn(
        "billing: the provider's present state could not be read, so the buyer's plan is to be asked for again",
      );
      return { replied: false };
    }
    const { text } = await applyPlanChange(this.deps.db, this.deps.outbox, {
      customerId: scope.customerId,
      provider: payments.name,
      providerCustomerId,
      present,
      eventId: input.eventId,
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

  /**
   * The housekeeping pass that asks the provider again for the plan of each buyer it could
   * not be asked for while an event was handled (docs/billing.md, rule 12). At most
   * RECONCILE_BATCH a pass, the longest due first. Each is claimed before the provider is
   * asked, outside any transaction, by moving its time out by RECONCILE_AGAIN_MINUTES: an
   * answer is applied exactly as an event's is and ends the ask; a failure leaves it put off
   * by that much. Nothing about the plan changes without an answer.
   */
  async reconcile(): Promise<ReconcilePass> {
    const done: ReconcilePass = { asked: 0, applied: 0, postponed: 0 };
    const payments = this.deps.payments;
    if (!payments) {
      return done;
    }
    const due = await reconcileDue(this.deps.db, {
      provider: payments.name,
      now: this.deps.clock.now(),
      limit: RECONCILE_BATCH,
    });
    for (const row of due) {
      const claim = await claimReconcile(this.deps.db, {
        customerId: row.customerId,
        dueAt: row.dueAt,
        until: minutesFrom(this.deps.clock.now(), RECONCILE_AGAIN_MINUTES),
      });
      if (!claim) {
        continue;
      }
      done.asked += 1;
      const present = await this.askPresent(row.providerCustomerId);
      if (!present) {
        done.postponed += 1;
        console.warn(
          `billing: a buyer's plan could not be asked for again, so it is asked again later (customer ${row.customerId})`,
        );
        continue;
      }
      try {
        const scope = customerScope(this.deps.db, row.customerId);
        const conversationId = await scope.run((tx) =>
          ensureCustomerConversation(tx, row.customerId),
        );
        const result = await applyPlanChange(this.deps.db, this.deps.outbox, {
          customerId: row.customerId,
          provider: payments.name,
          providerCustomerId: row.providerCustomerId,
          present,
          reconcileClaim: claim,
          conversationId,
          settings: this.deps.settings,
          now: this.deps.clock.now(),
        });
        if (result.applied) {
          done.applied += 1;
          console.info(
            `billing: a buyer's plan was asked for again and the provider's answer applied (customer ${row.customerId})`,
          );
        }
        if (result.text) {
          // If this send does not happen now, the outbox's sweep sends the recorded text.
          await this.deps.outbox.dispatch(scope, result.text.id);
        }
      } catch {
        // The claim has put the ask off already, so the next pass after that tries again.
        done.postponed += 1;
        console.warn(
          `billing: a buyer's plan could not be asked for again, so it is asked again later (customer ${row.customerId})`,
        );
      }
    }
    return done;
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
   * What the provider says of its customer now (docs/billing.md, rule 12), or undefined when
   * it cannot be asked or does not answer. The error's words are not kept: they can quote an
   * address or a key.
   */
  private async askPresent(providerCustomerId: string): Promise<PresentState | undefined> {
    const payments = this.deps.payments;
    if (!payments) {
      return undefined;
    }
    try {
      return await payments.presentState({ providerCustomerId });
    } catch {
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
