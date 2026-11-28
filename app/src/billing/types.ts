// The seam between the runner and billing (docs/billing.md). The runner hands a
// billing.changed event to BillingEvents and does nothing else with it: no model is asked.

import type { Scope } from "../db/scope.js";
import type { BillingChanged } from "../events/types.js";

export interface BillingEventInput {
  /** The buyer's scope, holding the event's claim: every transaction renews it. */
  scope: Scope;
  eventId: string;
  /** The event as it was stored, checked against its schema. */
  event: BillingChanged;
}

/** What a billing.changed event does. */
export interface BillingEvents {
  /**
   * Changes the buyer's plan and tells them in fixed words. The run role cannot write
   * customers.plan or billing_accounts, so the change itself needs the owner role. It throws
   * to have the event tried again. `replied` says whether a text was sent.
   */
  apply(input: BillingEventInput): Promise<{ replied: boolean }>;
}
