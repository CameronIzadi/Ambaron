// The seams between billing and the rest (docs/billing.md). The runner hands a
// billing.changed event to BillingEvents and does nothing else with it: no model is asked.
// The plan tools and the allowance gate reach the payment provider only through PlanLinks.

import type { Scope } from "../db/scope.js";
import type { BillingChanged } from "../events/types.js";

export interface BillingEventInput {
  /** The buyer's scope, holding the event's claim: every transaction renews it. */
  scope: Scope;
  eventId: string;
  /** The event as it was stored, checked against its schema. */
  event: BillingChanged;
}

/**
 * What a verified delivery claims, before it is known which buyer it is about. The provider's
 * customer id decides that, from the stored rows (`buyerForClaim` in src/billing/store.ts):
 * `claimedCustomer`, the id of ours the delivery itself carries, is only a check on it, and
 * binds a provider customer to a buyer only when neither is bound yet.
 */
export type BillingClaim = Omit<BillingChanged, "customerId"> & {
  /** Our id for the buyer as the delivery gives it, lower-cased, or undefined when it gives none. */
  claimedCustomer: string | undefined;
};

/** Which buyer a claim is about, or why it is about nobody. The reasons are fixed words. */
export type BillingBuyer =
  | { kind: "buyer"; event: BillingChanged }
  | { kind: "unknown"; reason: string }
  | { kind: "refused"; reason: string };

/** What a billing.changed event does. */
export interface BillingEvents {
  /**
   * Changes the buyer's plan and tells them in fixed words. The run role cannot write
   * customers.plan or billing_accounts, so the change itself needs the owner role. It throws
   * to have the event tried again. `replied` says whether a text was sent.
   */
  apply(input: BillingEventInput): Promise<{ replied: boolean }>;
}

/**
 * Plan links, made by code and handed back sealed. Neither the tools nor the gate ever hold
 * an address in the clear, so none can reach a tool's output, the trace or the model.
 */
export interface PlanLinks {
  /** False when payments are off: no link can be made, and nothing here reaches a provider. */
  readonly connected: boolean;
  /**
   * A sealed checkout address for this buyer. The same key gives the same checkout at the
   * provider. Throws when the provider fails, and when payments are off.
   */
  sealedCheckout(customerId: string, key: string): Promise<string>;
  /**
   * A sealed address of the provider's own page for this buyer's plan, or undefined when no
   * provider customer is on record for them. Throws when the provider fails, and when
   * payments are off.
   */
  sealedPortal(customerId: string): Promise<string | undefined>;
}
