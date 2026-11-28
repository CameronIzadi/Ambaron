// The welcome (docs/account.md, "Signing up, and the buyer's first text"). Code answers the
// buyer's first text with one fixed welcome before any model is asked, so every thread opens
// with Ambaron's own text, and a car or a link may follow at once. When the first text is
// only the sign-up text the website prepared, code answers it alone: the welcome, then the
// contact card with its line, and no model run. Any other first text goes on to the model
// after the welcome.
//
// Whether a text is the first is read from the stored messages: exactly one from the buyer.
// The gate's own action adds an outgoing text, never one of the buyer's, so a retry of the
// event gets the same answer, and the welcome is keyed from the event's id, so a retry finds
// it and only sends it.

import { eq } from "drizzle-orm";
import type { GateAnswer, GateDeps, MessageGate } from "../agent/gates.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { wholeMessage } from "../billing/allowance.js";
import { idempotencyKey } from "../core/ids.js";
import { lockCustomer } from "../db/queries.js";
import { messages } from "../db/schema.js";
import { SIGNUP_CODE_REMOVED } from "../events/router.js";
import { signUpText } from "./signups.js";

/** The first text of every thread. Fixed wording, written by code. */
export const WELCOME_TEXT =
  "Hi! I'm Ambaron, the AI advocate for car buyers. Tell me the car you want, your budget and your ZIP code, and I'll watch the listings and text you the matches.";

/**
 * Whether a stored message is the sign-up text and nothing more, with its code already
 * replaced by the router's marker. The whole message, trimmed and lower-cased: nothing is parsed.
 */
export function isSignUpTextOnly(body: string): boolean {
  return wholeMessage(body) === wholeMessage(signUpText(SIGNUP_CODE_REMOVED));
}

/** The gate that welcomes the buyer's first text. Asked after the opt-out gate. */
export function welcomeGate(deps: GateDeps): MessageGate {
  return {
    name: "welcome",
    async check(input): Promise<GateAnswer> {
      const key = idempotencyKey("welcome", input.eventId);
      const welcome = await input.scope.run(async (tx) => {
        const fromBuyer = await tx
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.direction, "in"))
          .limit(2);
        if (fromBuyer.length !== 1) {
          return undefined;
        }
        await lockCustomer(tx, input.scope.customerId);
        const earlier = await deps.outbox.findByKey(tx, key);
        if (earlier) {
          return earlier;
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
      if (!isSignUpTextOnly(input.message.body)) {
        return "go_on";
      }
      // The card only after a welcome that went out: the provider shares a card only into a
      // chat the line has written in, and its line would otherwise open the thread. Read from
      // the stored action, so a retry that finds the welcome sent by an earlier try still
      // shares the card the crash kept back.
      const after = await input.scope.run((tx) => deps.outbox.findByKey(tx, key));
      if (after?.status === "sent") {
        await deps.outbox.shareContactCard(input.scope, {
          trust: "customer",
          conversationId: input.message.conversationId,
        });
      }
      return "handled";
    },
  };
}
