// The gate that takes the buyer's YES or NO to the question end_buying_pass sent (docs/pass.md,
// "Ending on the buyer's word"). After the opt-out and welcome gates and before the allowance's,
// so a buyer past their month's messages can still end a pass. It reads the buyer's whole
// message, trimmed and lower-cased, against two short fixed lists and parses nothing: "yes, and
// find me a truck" is neither, and goes to the model as any text does.
//
// It is asked again when its event is retried, so it decides from stored rows and keys its answer
// from the event's id: once the first try has ended the pass and recorded the answer, a retry
// finds that answer by its key and only sends it (answerEndQuestion).

import type { GateDeps, MessageGate } from "../agent/gates.js";
import type { Db } from "../db/client.js";
import { wholeMessage } from "./allowance.js";
import { answerEndQuestion, tellHeldMoneyNotices } from "./pass-store.js";
import type { PassSettings } from "./pass-wording.js";

/** The whole messages that confirm the question. */
export const PASS_END_YES_WORDS: readonly string[] = ["yes", "y", "yes please", "confirm"];
/** The whole messages that keep the pass open. */
export const PASS_END_NO_WORDS: readonly string[] = ["no", "n", "no thanks", "not yet"];

export function passEndGate(
  deps: GateDeps & {
    db: Db;
    settings: PassSettings;
    /** Works the refund a YES opened, at once, so the buyer's refund need not wait for housekeeping. */
    afterEnd?: ((customerId: string) => Promise<unknown>) | undefined;
  },
): MessageGate {
  return {
    name: "pass-end",
    async check(input) {
      const words = wholeMessage(input.message.body);
      const yes = PASS_END_YES_WORDS.includes(words);
      if (!yes && !PASS_END_NO_WORDS.includes(words)) {
        return "go_on";
      }
      const answer = await answerEndQuestion(deps.db, deps.outbox, {
        customerId: input.scope.customerId,
        eventId: input.eventId,
        claim: input.scope.claim,
        message: input.message,
        yes,
        now: deps.clock.now(),
        settings: deps.settings,
      });
      if (answer.kind === "not_ours") {
        return "go_on";
      }
      if (answer.kind === "in_flight") {
        // Another worker is still sending this event's own answer: the try fails and the event
        // is asked again (AGENTS.md, "Gates").
        throw new Error(PASS_END_ANSWER_IN_FLIGHT);
      }
      for (const action of answer.send) {
        await deps.outbox.dispatch(input.scope, action.id);
      }
      await deps.afterEnd?.(input.scope.customerId);
      return "handled";
    },
  };
}

/** Why a try of the pass's gate failed: its own answer was still being sent by another worker. */
export const PASS_END_ANSWER_IN_FLIGHT =
  "the answer to the buyer's word on their pass is still being sent";

/**
 * The gate that tells a buyer who said STOP, at their next text, what happened to their money
 * while Ambaron was silent (docs/pass.md, rule 14). Every money notice that was kept unsent for
 * the opt-out goes in one text, oldest first, each in its own fixed words, opened by one fixed
 * line, keyed from the event so a retry adds nothing. It never handles the message: the next
 * gate, then the model, answers it as usual.
 */
export function heldMoneyNoticesGate(deps: GateDeps & { db: Db }): MessageGate {
  return {
    name: "held-money-notices",
    async check(input) {
      const text = await tellHeldMoneyNotices(deps.db, deps.outbox, {
        customerId: input.scope.customerId,
        eventId: input.eventId,
        claim: input.scope.claim,
        conversationId: input.message.conversationId,
      });
      if (text) {
        await deps.outbox.dispatch(input.scope, text.id);
      }
      return "go_on";
    },
  };
}
