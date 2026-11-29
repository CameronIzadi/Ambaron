// The one question the dealer channel asks of the Buying Pass: may Ambaron contact dealers for
// this buyer now? The app wires it to the pass (passOutreach in src/billing/pass-outreach.ts).
// noOutreach, which says no, stays the default of anything not wired to the pass.

import type { Tx } from "../db/client.js";

export interface DealerOutreach {
  /**
   * Whether Ambaron may write to dealers and shippers for this buyer at this moment. Asked inside
   * a transaction, under the buyer's lock: when an email is recorded as approved, and again in the
   * step that claims it for sending, so an email approved while the pass was live is not sent
   * once it is not.
   */
  mayContact(tx: Tx, customerId: string): Promise<boolean>;
}

/** The answer of anything not wired to the pass: no buyer may have dealers contacted. */
export const noOutreach: DealerOutreach = {
  mayContact: async () => false,
};
