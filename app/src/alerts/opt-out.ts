// The opt-out words (docs/alerts.md, rule 11): "stop" and the rest as a whole message turn
// unasked texts off, and so does a whole message that, made plain, is one of a fixed set of
// stops in ordinary words ("please stop texting me"); "start" or "unstop" turns them back on,
// exactly as written. No model run is in the path, and nothing is searched for inside a
// longer message. The
// answer comes from the stored message alone, so a retry of the event gives the same answer;
// the write and the text are keyed from the event's id, so a retry changes nothing twice. A
// second opt-out word while they are already off records no text (setUnaskedTexts).
//
// It also settles a retry of an event whose earlier try turned texts off through turn_off_texts,
// from that try's confirmation stored under the same key (settleToolStop), so no model is asked
// again for it.
//
// It is the one gate asked about a text the provider recovered late (GateInput.late), and for such
// a text it acts only on a stop: a late start turns nothing on.
//
// It does not pause the buyer's searches: the check and the idle question already skip a buyer
// whose unasked texts are off, so "start" has nothing to restore.

import type { GateDeps, MessageGate } from "../agent/gates.js";
import { wholeMessage } from "../billing/allowance.js";
import type { Db } from "../db/client.js";
import { optOutTextKey, setUnaskedTexts } from "./store.js";
import { OPT_IN_WORDS, OPT_OUT_PHRASES, OPT_OUT_WORDS, plainMessage } from "./wording.js";

/**
 * Which way a whole message turns unasked texts, if it is an opt-out word at all. First the
 * exact words, trimmed and lower-cased; then, for "off" only, the whole message made plain
 * against the fixed set of phrases.
 */
export function readOptOut(body: string): "off" | "on" | undefined {
  const words = wholeMessage(body);
  if (OPT_OUT_WORDS.includes(words) || OPT_OUT_PHRASES.has(plainMessage(body))) {
    return "off";
  }
  return OPT_IN_WORDS.includes(words) ? "on" : undefined;
}

/** The gate that reads the opt-out words. The first gate the runner asks. */
export function optOutGate(deps: GateDeps & { db: Db }): MessageGate {
  return {
    name: "opt-out",
    readsLateTexts: true,
    async check(input) {
      const way = readOptOut(input.message.body);
      if (input.late) {
        // A text recovered late may be older than something the buyer said since: a stop is
        // honoured, and a start turns nothing on, since a stop may have come after it. No try of
        // a late text's event ever ran a model, so there is no tool's stop to settle.
        if (way !== "off") {
          return "go_on";
        }
      } else if (!way) {
        return settleToolStop(deps, input);
      }
      const text = await setUnaskedTexts(deps.db, deps.outbox, {
        customerId: input.scope.customerId,
        eventId: input.eventId,
        conversationId: input.message.conversationId,
        on: way === "on",
        // Every keyword after which the texting provider blocks the number is read here and
        // nowhere else (isLinqOptOutKeyword), so this confirmation asks to pass the block.
        overrideProviderBlock: true,
        now: deps.clock.now(),
        // The owner-role write keeps to the event's hold, as every scoped write does.
        claim: input.scope.claim,
      });
      if (text) {
        await deps.outbox.dispatch(input.scope, text.id);
        // Read back from the stored action, as the welcome gate does: when another worker
        // (housekeeping's sweep, or an earlier try still running) holds the send, this try
        // fails and the event is asked again once the send has settled (AGENTS.md, "Gates").
        const after = await input.scope.run((tx) => deps.outbox.findByKey(tx, text.idempotencyKey));
        if (after?.status === "approved" || after?.status === "sending") {
          throw new Error(OPT_OUT_TEXT_IN_FLIGHT);
        }
      }
      return "handled";
    },
  };
}

/**
 * A message the gate does not read may still be one an earlier try of this same event turned
 * texts off for, through turn_off_texts, before that try failed. A gate must give the same answer
 * for the same event, from the stored outcome of a text keyed from the event's id (AGENTS.md,
 * "Gates"), and the tool keys its confirmation exactly as the gate keys its own (optOutTextKey).
 * So the retry is settled here as the gate settles a retry of its own words: the text is sent if
 * it is still waiting (one already sent is skipped), the try fails while another worker holds the
 * send, and the event is handled. It asks no model, sends nothing new, owes no never-silent line
 * and shares no contact card. With no such text the message goes on, as before.
 */
async function settleToolStop(
  deps: GateDeps,
  input: Parameters<MessageGate["check"]>[0],
): Promise<"handled" | "go_on"> {
  const key = optOutTextKey(input.eventId);
  const earlier = await input.scope.run((tx) => deps.outbox.findByKey(tx, key));
  if (!earlier) {
    return "go_on";
  }
  await deps.outbox.dispatch(input.scope, earlier.id);
  const after = await input.scope.run((tx) => deps.outbox.findByKey(tx, key));
  if (after?.status === "approved" || after?.status === "sending") {
    throw new Error(OPT_OUT_TEXT_IN_FLIGHT);
  }
  return "handled";
}

/** Why a try of the opt-out gate failed: its confirmation is still being sent elsewhere. */
export const OPT_OUT_TEXT_IN_FLIGHT =
  "the opt-out's confirmation is still being sent by another worker, so this try waits for it";
