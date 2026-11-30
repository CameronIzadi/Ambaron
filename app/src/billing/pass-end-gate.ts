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
import { answerEndQuestion } from "./pass-store.js";
import type { PassRefundSettings } from "./pass-wording.js";

/** The whole messages that confirm the question. */
export const PASS_END_YES_WORDS: readonly string[] = ["yes", "y", "yes please", "confirm"];
/** The whole messages that keep the pass open. */
export const PASS_END_NO_WORDS: readonly string[] = ["no", "n", "no thanks", "not yet"];

export function passEndGate(
  deps: GateDeps & { db: Db; settings: Pick<PassRefundSettings, "PASS_REFUND_ATTEMPTS"> },
): MessageGate {
  return {
    name: "pass-end",
    async check(input) {
      const words = wholeMessage(input.message.body);
      const yes = PASS_END_YES_WORDS.includes(words);
      if (!yes && !PASS_END_NO_WORDS.includes(words)) {
        return "go_on";
      }
      // The buyer's scope renews the event's hold first, so a run that was replaced stops here,
      // before the owner's writes.
      await input.scope.run(async () => undefined);
      const send = await answerEndQuestion(deps.db, deps.outbox, {
        customerId: input.scope.customerId,
        eventId: input.eventId,
        message: input.message,
        yes,
        settings: deps.settings,
        now: deps.clock.now(),
      });
      if (!send) {
        return "go_on";
      }
      for (const action of send) {
        await deps.outbox.dispatch(input.scope, action.id);
      }
      return "handled";
    },
  };
}
