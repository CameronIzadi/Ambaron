// The monthly allowance of texts (docs/billing.md, rule 4): past the allowance and its grace,
// a buyer's text starts no model run, and code answers a short fixed list of whole messages
// by itself.
//
// NOT BUILT YET: this gate answers "go_on" to every text. The billing slice fills it in.

import type { GateDeps, MessageGate } from "../agent/gates.js";

/** The gate that holds the buyer to their plan's texts. Asked after the opt-out gate. */
export function allowanceGate(_deps: GateDeps): MessageGate {
  return {
    name: "allowance",
    async check() {
      return "go_on";
    },
  };
}
