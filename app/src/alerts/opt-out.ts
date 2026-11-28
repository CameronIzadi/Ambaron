// The opt-out words (docs/alerts.md, rule 11): "stop" and the rest as a whole message turn
// unasked texts off, and "start" or "unstop" turns them back on, with no model run.
//
// NOT BUILT YET: this gate answers "go_on" to every text. The alerts slice fills it in.

import type { GateDeps, MessageGate } from "../agent/gates.js";

/** The gate that reads the opt-out words. The first gate the runner asks. */
export function optOutGate(_deps: GateDeps): MessageGate {
  return {
    name: "opt-out",
    async check() {
      return "go_on";
    },
  };
}
