// The gate that takes the owner's YES or NO to the one fixed question that asks to approve calls
// to repair shops (docs/shops.md, "The approval"). Registered after the Buying Pass's end gate and
// the dealer reply ask's gate, which take a YES while their own question is open; this part asks
// its question only while none of theirs is (ShopStore.recordAsk), so a YES here is matched to the
// question sent last. It reads the whole message, trimmed and lower-cased, against the pass's end
// gate's two short lists and parses nothing: "yes, and call the third one too" is neither, and goes
// to the model as any text does.
//
// It is asked again when its event is retried, so it decides from stored rows and keys its answer
// from the event's id: a retry finds the answer and the calls this event approved, sends the one
// and places the others that are still approved, and nothing twice.

import type { GateDeps, MessageGate } from "../agent/gates.js";
import { wholeMessage } from "../billing/allowance.js";
import { PASS_END_NO_WORDS, PASS_END_YES_WORDS } from "../billing/pass-end-gate.js";
import type { ShopService } from "./service.js";

export function shopCallGate(deps: GateDeps & { shops: ShopService }): MessageGate {
  return {
    name: "shop-call",
    async check(input) {
      const words = wholeMessage(input.message.body);
      const yes = PASS_END_YES_WORDS.includes(words);
      if (!yes && !PASS_END_NO_WORDS.includes(words)) {
        return "go_on";
      }
      const answer = await deps.shops.answer({
        customerId: input.scope.customerId,
        eventId: input.eventId,
        claim: input.scope.claim,
        conversationId: input.message.conversationId,
        yes,
      });
      if (answer.kind === "not_ours") {
        return "go_on";
      }
      for (const text of answer.send) {
        await deps.outbox.dispatch(input.scope, text.id);
      }
      // The answer first, then the calls: each is placed once, by its id, whatever came of the
      // answer's text, since the owner's YES approved them and their window has begun to run.
      await deps.shops.placeApproved(answer.calls);
      return "handled";
    },
  };
}
