// The fixed answer to HELP (docs/account.md, "The answer to HELP"). A buyer whose whole message,
// trimmed and lower-cased, is one of the help words gets one fixed text from code, with no model
// run, as the opt-out words do (src/alerts/opt-out.ts). Texting carriers expect every line to
// answer HELP with who it is, what it sends, and how to stop, so this is answered whatever the
// buyer's month has used and whether or not they said STOP: it answers their own word, so it is
// not an unasked text, and the texting provider lifts its block when a buyer texts anything that
// is not a stop word.
//
// The answer comes from the stored message and the thread, and the text is keyed from the event's
// id, so a retry of the event finds the text it recorded, in whichever of its two forms, and sends
// nothing twice.

import type { GateAnswer, GateDeps, MessageGate } from "../agent/gates.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { wholeMessage } from "../billing/allowance.js";
import { idempotencyKey } from "../core/ids.js";
import { lockCustomer, threadHasOurText } from "../db/queries.js";

/** The whole messages that ask for help, trimmed and lower-cased. Compared whole, never parsed. */
export const HELP_WORDS: readonly string[] = ["help", "info"];

/**
 * The site's address as the text writes it: host and path, no scheme and no closing slash, from
 * PUBLIC_BASE_URL and never typed, so the text names whatever address the site is served at.
 */
export function siteForText(baseUrl: string): string {
  const url = new URL(baseUrl);
  return `${url.host}${url.pathname}`.replace(/\/+$/, "");
}

/**
 * The answer when no text of ours has gone out in the buyer's thread yet: the same words without the
 * last parts (the support address, when set, and the two web addresses), because the texting
 * provider refuses an address in the first message of a chat (rule 8 holds a text with cars to the
 * same question). STOP is named for what it turns off in code: the texts Ambaron sends first
 * (src/alerts/opt-out.ts). Wording for the owner and counsel.
 */
export const HELP_TEXT_FIRST =
  "Ambaron here, the AI advocate for car buyers. Text me the car you want and I'll watch the listings and text you matches. Message frequency varies. Message and data rates may apply. Reply STOP to stop alerts.";

/**
 * The fixed answer, with the site's address put in by code, and with SUPPORT_EMAIL as one short
 * part before the terms when it is set: carriers' rules ask that the answer to HELP give a way to
 * reach support. Unset, the answer is what it was before the setting existed. The first form
 * (HELP_TEXT_FIRST) never carries it: an email address may be read as a link, and the texting
 * provider refuses one in a chat's first message. Wording for the owner and counsel.
 */
export function helpText(baseUrl: string, supportEmail?: string): string {
  const site = siteForText(baseUrl);
  const support = supportEmail === undefined ? "" : ` Help: ${supportEmail}`;
  return `${HELP_TEXT_FIRST}${support} Terms: ${site}/terms Privacy: ${site}/privacy`;
}

/** Whether a stored message is a request for help and nothing more. */
export function isHelpWord(body: string): boolean {
  return HELP_WORDS.includes(wholeMessage(body));
}

/** The key of the one answer an event's HELP may send. */
export function helpKey(eventId: string): string {
  return idempotencyKey("help", eventId);
}

/**
 * The gate that answers HELP. Asked after the opt-out and welcome gates, so a first text of HELP
 * gets the welcome and then this, and before the allowance gate, so a buyer past their month's
 * texts is answered too and the answer is not counted against the month.
 */
export function helpGate(deps: GateDeps): MessageGate {
  // Built once from the settings, the site's address and the support address alike.
  const text = helpText(deps.config.PUBLIC_BASE_URL, deps.config.SUPPORT_EMAIL);
  return {
    name: "help",
    async check(input): Promise<GateAnswer> {
      if (!isHelpWord(input.message.body)) {
        return "go_on";
      }
      const key = helpKey(input.eventId);
      const answer = await input.scope.run(async (tx) => {
        await lockCustomer(tx, input.scope.customerId);
        const done = await deps.outbox.findByKey(tx, key);
        if (done) {
          return done;
        }
        // Asked of this thread, as for a card: the welcome may have been refused, and a known
        // buyer may write HELP first in a new thread on another channel.
        const body = (await threadHasOurText(tx, input.message.conversationId))
          ? text
          : HELP_TEXT_FIRST;
        const { action } = await deps.outbox.record(tx, {
          customerId: input.scope.customerId,
          kind: "message.send",
          idempotencyKey: key,
          payload: {
            conversationId: input.message.conversationId,
            body,
            // A failure raises no second text.
            notice: true,
          },
          status: "approved",
          grant: allowMessageToCustomer("the fixed answer to the buyer's HELP"),
        });
        return action;
      });
      await deps.outbox.dispatch(input.scope, answer.id);
      return "handled";
    },
  };
}
