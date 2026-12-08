// The welcome (docs/account.md, rule 19). Code answers the buyer's first text to Ambaron
// with one fixed welcome before any model is asked, so their thread opens with Ambaron's own
// text, and a car or a link may follow at once. When the first text is only the sign-up text
// the website prepared, code answers it alone: the welcome, then the contact card with its
// line, and no model run. Any other first text goes on to the model after the welcome.
//
// A text is the first when this event already has its welcome on record, or else when its
// stored message is the buyer's earliest incoming one. Neither is changed by the gate's own
// action, which adds an outgoing text, so a retry of the event gets the same answer; and the
// welcome is keyed from the event's id, so a retry finds it and only sends it.

import { asc, eq } from "drizzle-orm";
import type { GateAnswer, GateDeps, MessageGate } from "../agent/gates.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { wholeMessage } from "../billing/allowance.js";
import { idempotencyKey } from "../core/ids.js";
import { lockCustomer } from "../db/queries.js";
import { messages } from "../db/schema.js";
import { SIGNUP_CODE_REMOVED } from "../events/router.js";
import { signUpText } from "./signups.js";

/** What Ambaron is and what to tell it: the greeting the welcome opens with. */
export const WELCOME_GREETING =
  "Hi! I'm Ambaron, the AI advocate for car buyers. Tell me the car you want, your budget, and your ZIP code, and I'll watch the listings and text you the matches.";

/**
 * The disclosures a recurring texting program's first message carries: that texts recur and
 * how often, that rates may apply, and how to get help and to opt out. Twilio's messaging
 * policy asks that the first message name STOP, and the CTIA's Messaging Principles and Best
 * Practices (section 5.1.2.1) ask for all four, as the research of 2026-12-01 read them. Kept
 * as one piece so the owner and counsel can approve or change these words alone. No web
 * address: the provider refuses a link in the first message of a chat.
 */
export const WELCOME_DISCLOSURE =
  "How often I text varies, message and data rates may apply, and you can text HELP for help or STOP to stop the texts I send first.";

/** The first text Ambaron sends a buyer, in answer to their first. Fixed wording, written by code. */
export const WELCOME_TEXT = `${WELCOME_GREETING} ${WELCOME_DISCLOSURE}`;

/** The key of the welcome to one event's text. The runner reads it to choose the first-message note. */
export function welcomeKey(eventId: string): string {
  return idempotencyKey("welcome", eventId);
}

/**
 * Whether a stored message is the sign-up text and nothing more, with its code already
 * replaced by the router's marker. The whole message, trimmed and lower-cased: nothing is parsed.
 */
export function isSignUpTextOnly(body: string): boolean {
  return wholeMessage(body) === wholeMessage(signUpText(SIGNUP_CODE_REMOVED));
}

/**
 * The gate that welcomes the buyer's first text. Asked after the opt-out gate.
 *
 * `next` is a gate to ask before this one answers "handled" for the sign-up text alone after its
 * welcome went out, since no later gate runs then: the Google gate (src/account/google-connect.ts),
 * whose question follows the welcome and the contact card when the text carried a Google account's
 * code. Its answer is not used: the text is handled either way. It is not asked when the welcome's
 * outcome is unknown, where the prepared text is settled in silence. When this gate goes on, the
 * gates' list asks it.
 */
export function welcomeGate(deps: GateDeps, next?: MessageGate): MessageGate {
  return {
    name: "welcome",
    async check(input): Promise<GateAnswer> {
      const key = welcomeKey(input.eventId);
      const welcome = await input.scope.run(async (tx) => {
        // Locked before anything is read, so two texts that arrive together cannot both be
        // taken for the first.
        await lockCustomer(tx, input.scope.customerId);
        // This event's own welcome makes it the first text, whatever has been stored since.
        const earlier = await deps.outbox.findByKey(tx, key);
        if (earlier) {
          return earlier;
        }
        // The first text is the buyer's earliest, on any channel: a buyer who moves from SMS
        // to iMessage is not welcomed twice.
        const [earliest] = await tx
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.direction, "in"))
          .orderBy(asc(messages.seq))
          .limit(1);
        if (earliest?.id !== input.message.id) {
          return undefined;
        }
        const { action } = await deps.outbox.record(tx, {
          customerId: input.scope.customerId,
          kind: "message.send",
          idempotencyKey: key,
          payload: {
            conversationId: input.message.conversationId,
            body: WELCOME_TEXT,
            notice: true,
          },
          status: "approved",
          grant: allowMessageToCustomer("the fixed welcome to the buyer's first text"),
        });
        return action;
      });
      if (!welcome) {
        return "go_on";
      }
      // Sent before anything else, so the reply or the card that follows is never the first text.
      await deps.outbox.dispatch(input.scope, welcome.id);
      // The answer is read from the stored action and not from what this dispatch returned,
      // so a retry that finds the welcome settled by an earlier try answers the same.
      const after = await input.scope.run((tx) => deps.outbox.findByKey(tx, key));
      const signUpOnly = isSignUpTextOnly(input.message.body);
      switch (after?.status) {
        case "sent":
          if (!signUpOnly) {
            return "go_on";
          }
          // The provider shares a card only into a chat the line has written in.
          await deps.outbox.shareContactCard(input.scope, {
            trust: "customer",
            conversationId: input.message.conversationId,
          });
          await next?.check(input);
          return "handled";
        case "unknown":
          // The buyer may have it. An unknown outcome is never tried again (rule 3), and no
          // card follows a welcome that may not have opened the chat.
          // Nor any other text of ours, the Google gate's question included: the prepared text
          // is settled in silence.
          return signUpOnly ? "handled" : "go_on";
        case "approved":
        case "sending":
          // Another worker (housekeeping's sweep, or an earlier try still running) owns the
          // send. Answering now would skip the card or let the model speak before the welcome,
          // so this try fails and the event is asked again once the send has settled.
          throw new Error(WELCOME_IN_FLIGHT);
        default:
          // Refused, or ended unsent: the buyer has nothing. The model answers the first text
          // itself, as before the welcome existed, and its reply is a new text that can go
          // out if the provider has recovered.
          return "go_on";
      }
    },
  };
}

/** The fixed words of the error a try of the event fails with while the welcome is in flight. */
export const WELCOME_IN_FLIGHT = "the welcome is still being sent by another worker";
