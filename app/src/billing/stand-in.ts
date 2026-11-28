// NOT BUILT YET: what a billing.changed event does until the billing slice builds it
// (docs/billing.md). It notes that it was handed the event and changes nothing: no plan, no
// text. The slice replaces it in src/app.ts with the real BillingEvents.

import type { BillingChanged } from "../events/types.js";
import type { BillingEventInput, BillingEvents } from "./types.js";

export class StandInBilling implements BillingEvents {
  /** Every event it was handed, oldest first. For tests. */
  readonly applied: BillingChanged[] = [];

  async apply(input: BillingEventInput): Promise<{ replied: boolean }> {
    this.applied.push(input.event);
    return { replied: false };
  }
}
