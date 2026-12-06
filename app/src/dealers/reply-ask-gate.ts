// The gate that takes the buyer's YES or NO to the question that showed them an email to a dealer
// (docs/dealers.md, "Negotiation"). After the pass's end gate and before the allowance's, so the
// question the pass's end asked is answered first when it is the text directly before, and a
// buyer past their month's messages can still answer. It reads the buyer's whole message, trimmed
// and lower-cased, against the pass's end gate's two short lists and parses nothing: "yes, and ask
// the other one too" is neither, and goes to the model as any text does.
//
// It is asked again when its event is retried, so it decides from stored rows and keys its answer
// from the event's id (ReplyAsks.answer): a retry finds the ask this event said YES to, dispatches
// its email by its id if it is still approved, and answers from what became of it; or finds the
// answer by its key and only sends it.

import type { GateDeps, MessageGate } from "../agent/gates.js";
import { wholeMessage } from "../billing/allowance.js";
import { PASS_END_NO_WORDS, PASS_END_YES_WORDS } from "../billing/pass-end-gate.js";
import type { ReplyAsks } from "./reply-asks.js";

/** Why a try of the gate failed: its own answer, or the question, was still being sent. */
export const REPLY_ASK_ANSWER_IN_FLIGHT =
  "the answer to the buyer's word on an email to a dealer is still being sent";

export function replyAskGate(deps: GateDeps & { asks: ReplyAsks }): MessageGate {
  return {
    name: "reply-ask",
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
      if (answer.kind === "email") {
        // The email first, at once, as every reply goes; the outbox's claim checks it again. The
        // buyer's answer then follows what became of it. Still approved after its dispatch (a
        // claim that left it so), the try fails and the event is asked again.
        await deps.outbox.dispatch(input.scope, answer.email.id);
        answer = await ask();
      }
      if (answer.kind === "not_ours") {
        return "go_on";
      }
      if (answer.kind === "in_flight" || answer.kind === "email") {
        throw new Error(REPLY_ASK_ANSWER_IN_FLIGHT);
      }
      for (const text of answer.send) {
        await deps.outbox.dispatch(input.scope, text.id);
      }
      return "handled";
    },
  };
}
