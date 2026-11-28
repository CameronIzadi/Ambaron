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
 * What a verified delivery says, before it is known which buyer it is about. Its provider
 * customer id alone decides that, from the stored binding (`buyerForChange` in
 * src/billing/store.ts), which only our own code writes, before a checkout is made.
 */
export type ProviderChange = Omit<BillingChanged, "customerId">;

/** Which buyer a delivery is about, or why it is about nobody. The reasons are fixed words. */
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
   * Whether a provider customer of the connected provider is on record for this buyer, so the
   * provider's own page for their plan can be made. Asked in place of the stored plan, which
   * could be wrong while the provider still charges (docs/billing.md, rule 11). Reaches no
   * provider. False when payments are off.
   */
  hasProviderCustomer(customerId: string): Promise<boolean>;
  /**
   * A sealed address of the provider's own page for this buyer's plan, or undefined when no
   * provider customer is on record for them. Throws when the provider fails, and when
   * payments are off.
   */
  sealedPortal(customerId: string): Promise<string | undefined>;
}
