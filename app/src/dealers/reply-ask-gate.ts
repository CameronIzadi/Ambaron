// The gate that takes the buyer's YES or NO to the question that showed them an email to a dealer
// (docs/dealers.md, "Negotiation"). After the pass's end gate and before the allowance's, so the
// question the pass's end asked is answered first when it is the text directly before, and a
// buyer past their month's messages can still answer. It reads the buyer's whole message, trimmed
// and lower-cased, against the pass's end gate's two short lists and parses nothing: "yes, and ask
// the other one too" is neither, and goes to the model as any text does.
//
// It is asked again when its event is retried, so it decides from stored rows and keys its answer
// from the event's id (ReplyAsks.answer): a retry finds that answer by its key and only sends it,
// with any email the first try approved.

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
      const answer = await deps.asks.answer({
        customerId: input.scope.customerId,
        eventId: input.eventId,
        claim: input.scope.claim,
        conversationId: input.message.conversationId,
        yes,
      });
      if (answer.kind === "not_ours") {
        return "go_on";
      }
      if (answer.kind === "in_flight") {
        throw new Error(REPLY_ASK_ANSWER_IN_FLIGHT);
      }
      // The email first, as every reply goes at once; the outbox's claim checks it again.
      for (const email of answer.emails) {
        await deps.outbox.dispatch(input.scope, email.id);
      }
      for (const text of answer.send) {
        await deps.outbox.dispatch(input.scope, text.id);
      }
      return "handled";
    },
  };
}
