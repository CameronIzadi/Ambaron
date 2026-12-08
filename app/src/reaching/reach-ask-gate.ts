// The gate that takes the buyer's YES or NO to the question that showed them a first text to a
// dealer or a call (docs/reaching.md, "The buyer's YES"). Asked right after the reply-ask gate, which
// it mirrors: the whole message, trimmed and lower-cased, against the pass's end gate's two lists,
// and only when it directly follows the question (src/reaching/asks.ts). The text goes at once
// through the outbox; the call is placed at once; the buyer's answer follows what became of it.

import type { GateDeps, MessageGate } from "../agent/gates.js";
import { wholeMessage } from "../billing/allowance.js";
import { PASS_END_NO_WORDS, PASS_END_YES_WORDS } from "../billing/pass-end-gate.js";
import type { ReachAsks, ReachCallDoor } from "./asks.js";

/** Why a try of the gate failed: the text or the call it approved was still on its way. */
export const REACH_ASK_IN_FLIGHT = "the text or the call the buyer said YES to is still on its way";

export function reachAskGate(
  deps: GateDeps & { asks: ReachAsks; calls?: ReachCallDoor | undefined },
): MessageGate {
  return {
    name: "reach-ask",
    async check(input) {
      const words = wholeMessage(input.message.body);
      const yes = PASS_END_YES_WORDS.includes(words);
      if (!yes && !PASS_END_NO_WORDS.includes(words)) {
        return "go_on";
      }
      const ask = () =>
        deps.asks.answer({
          customerId: input.scope.customerId,
          eventId: input.eventId,
          claim: input.scope.claim,
          conversationId: input.message.conversationId,
          yes,
        });
      let answer = await ask();
      if (answer.kind === "text") {
        await deps.outbox.dispatch(input.scope, answer.text.id);
        answer = await ask();
      } else if (answer.kind === "call") {
        if (!deps.calls) {
          throw new Error(REACH_ASK_IN_FLIGHT);
        }
        await deps.calls.place(answer.callId);
        answer = await ask();
      }
      if (answer.kind === "not_ours") {
        return "go_on";
      }
      if (answer.kind !== "answered") {
        throw new Error(REACH_ASK_IN_FLIGHT);
      }
      for (const text of answer.send) {
        await deps.outbox.dispatch(input.scope, text.id);
      }
      return "handled";
    },
  };
}
