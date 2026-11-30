// The opt-out words (docs/alerts.md, rule 11): "stop" and the rest as a whole message turn
// unasked texts off, and "start" or "unstop" turns them back on, with no model run. The
// answer comes from the stored message alone, so a retry of the event gives the same answer;
// the write and the text are keyed from the event's id, so a retry changes nothing twice. A
// second opt-out word while they are already off records no text (setUnaskedTexts).
//
// It does not pause the buyer's searches: the check and the idle question already skip a buyer
// whose unasked texts are off, so "start" has nothing to restore.

import type { GateDeps, MessageGate } from "../agent/gates.js";
import { wholeMessage } from "../billing/allowance.js";
import type { Db } from "../db/client.js";
import { setUnaskedTexts } from "./store.js";
import { OPT_IN_WORDS, OPT_OUT_WORDS } from "./wording.js";

/** Which way a whole message turns unasked texts, if it is an opt-out word at all. */
export function readOptOut(body: string): "off" | "on" | undefined {
  const words = wholeMessage(body);
  if (OPT_OUT_WORDS.includes(words)) {
    return "off";
  }
  return OPT_IN_WORDS.includes(words) ? "on" : undefined;
}

/** The gate that reads the opt-out words. The first gate the runner asks. */
export function optOutGate(deps: GateDeps & { db: Db }): MessageGate {
  return {
    name: "opt-out",
    async check(input) {
      const way = readOptOut(input.message.body);
      if (!way) {
        return "go_on";
      }
      const text = await setUnaskedTexts(deps.db, deps.outbox, {
        customerId: input.scope.customerId,
        eventId: input.eventId,
        conversationId: input.message.conversationId,
        on: way === "on",
        now: deps.clock.now(),
        // The owner-role write keeps to the event's hold, as every scoped write does.
        claim: input.scope.claim,
      });
      if (text) {
        await deps.outbox.dispatch(input.scope, text.id);
      }
      return "handled";
    },
  };
}
