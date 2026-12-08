// The buyer's tools for reaching a dealer by phone (docs/reaching.md, "The tools"): text_dealer, and
// call_dealer (src/reaching/first-call.ts, docs/voice.md). For a run the buyer's own
// message started (trust ["customer"]), not marked `acts`: neither reaches a dealer. Each takes one
// thread id and nothing else: code writes every word, chooses the number and the line, and texts the
// buyer one fixed question; the text or the call goes only on their YES by itself.

import { z } from "zod";
import type { ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { type DealerCalls, dealerCallKey, FIRST_CALL_REFUSED } from "./first-call.js";
import type { FirstTexts } from "./first-text.js";
import { FIRST_TEXT_REFUSED, firstTextKey } from "./first-text.js";

/** What reaches the tools from the app: each part left out is off. */
export interface ReachingTools {
  firstTexts?: FirstTexts | undefined;
  dealerCalls?: DealerCalls | undefined;
}

/** What the model is told when no more texts may go to the buyer in the run. */
const NO_MORE_TEXTS: ToolOutput = {
  ok: false,
  error: "no more texts can go to the buyer in this run. Stop here.",
};

/** What the model is told once the question went out. */
const QUESTION_SENT: ToolOutput = {
  ok: true,
  status: "sent",
  note: "Code has texted the buyer the exact text and the dealer's number and asked them to reply YES or NO. Nothing has gone to the dealer: it goes only if they reply YES by itself. Do not repeat it or say it was sent.",
};

export function reportQuestion(
  status: Awaited<ReturnType<ToolKit["dispatchText"]>>,
  what: "text" | "call",
): ToolOutput {
  switch (status) {
    case "sent":
    case "already_sent":
      return what === "text"
        ? QUESTION_SENT
        : {
            ok: true,
            status: "sent",
            note: "Code has texted the buyer whom the call is to, what it is for and what it may share, and asked them to reply YES or NO. No call has been placed: it is placed only if they reply YES by itself. Do not repeat it or say a call was made.",
          };
    case "in_progress":
      return {
        ok: true,
        status: "in_progress",
        note: "Code's question is going out. Do not repeat it or say anything was sent or placed.",
      };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "Code's question could not be confirmed. Do not send it again or say what it says.",
      };
    default:
      return {
        ok: false,
        status: "not_sent",
        note: "Code's question did not go out. Tell the buyer briefly that you could not show it just now, and never say anything went to the dealer.",
      };
  }
}

/** The model's line when another question waits for the buyer. */
export function otherWaiting(name: string): ToolOutput {
  return {
    ok: false,
    error: `a question about ${name} is waiting for the buyer's YES or NO, so nothing was sent. Tell the buyer to answer that one first, with YES or NO by itself.`,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function reachingTools(kit: ToolKit): ToolDef<any>[] {
  const textDealer: ToolDef<{ thread: string }> = {
    name: "text_dealer",
    description:
      "Text one dealer of the buyer's Buying Pass, from an Ambaron number and never the buyer's, to ask for their itemized out-the-door price in writing. Code writes every word (who is writing, the car, the buyer's ZIP and that they are ready to buy, nothing else about them) and texts the buyer the exact text and the dealer's number with one question; it goes only if they reply YES by itself. Use only when the buyer asks for a dealer to be texted, and only for a dealer listed in dealers in buyer_pass. It is the first text to that dealer; code answers the dealer's texts after it.",
    args: z.strictObject({
      thread: z.uuid().describe("The dealer's thread, as its thread id in dealers in buyer_pass."),
    }),
    trust: ["customer"],
    label: "plan",
    // Code's question is the buyer's next step: a later text of the run's would come between it and
    // the YES, which would then approve nothing.
    endsRun: true,
    run: async (ctx: ToolContext, args) => {
      if (!kit.mayText(ctx)) {
        return NO_MORE_TEXTS;
      }
      const firstTexts = ctx.reaching?.firstTexts;
      if (!firstTexts) {
        return {
          ok: false,
          error: `${FIRST_TEXT_REFUSED.off}, so nothing was sent. Tell the buyer you are still working with the dealer by email.`,
        };
      }
      const result = await firstTexts.offer({
        customerId: ctx.scope.customerId,
        claim: ctx.scope.claim,
        runId: ctx.runId,
        threadId: args.thread,
        textKey: firstTextKey(args.thread, ctx.eventId),
        questionKey: ctx.nextKey("text_dealer"),
        conversationId: ctx.conversationId,
      });
      if (result.status === "other_waiting") {
        return otherWaiting(result.name);
      }
      if (result.status === "refused") {
        return {
          ok: false,
          error: `${FIRST_TEXT_REFUSED[result.reason]}, so nothing was sent. Tell the buyer briefly, and never say a text went to the dealer.`,
        };
      }
      return reportQuestion(await kit.dispatchText(ctx, result.question), "text");
    },
  };
  const callDealer: ToolDef<{ thread: string }> = {
    name: "call_dealer",
    description:
      "Have Ambaron's AI voice call one dealer of the buyer's Buying Pass, on the dealer's published sales line, to ask whether the car is still available and to ask the dealer to send its itemized out-the-door price in writing. The call says it is an AI assistant calling on behalf of a buyer and that the call is recorded; it never agrees to a price and never gives the buyer's name or number. Code writes every word and texts the buyer whom it calls, what it asks and what it may share, with one question; it is placed only if they reply YES by itself. Use only when the buyer asks for a dealer to be called, only for a dealer listed in dealers in buyer_pass, and only after Ambaron's first email to that dealer has gone out.",
    args: z.strictObject({
      thread: z.uuid().describe("The dealer's thread, as its thread id in dealers in buyer_pass."),
    }),
    trust: ["customer"],
    label: "plan",
    // Code's question is the buyer's next step, as with text_dealer.
    endsRun: true,
    run: async (ctx: ToolContext, args) => {
      if (!kit.mayText(ctx)) {
        return NO_MORE_TEXTS;
      }
      const calls = ctx.reaching?.dealerCalls;
      if (!calls) {
        return {
          ok: false,
          error: `${FIRST_CALL_REFUSED.off}, so no call was placed. Tell the buyer you are still working with the dealer by email.`,
        };
      }
      const result = await calls.offer({
        customerId: ctx.scope.customerId,
        claim: ctx.scope.claim,
        runId: ctx.runId,
        threadId: args.thread,
        callKey: dealerCallKey(args.thread, ctx.eventId),
        questionKey: ctx.nextKey("call_dealer"),
        conversationId: ctx.conversationId,
      });
      if (result.status === "other_waiting") {
        return otherWaiting(result.name);
      }
      if (result.status === "refused") {
        return {
          ok: false,
          error: `${FIRST_CALL_REFUSED[result.reason]}, so no call was placed. Tell the buyer briefly, and never say a call was made.`,
        };
      }
      return reportQuestion(await kit.dispatchText(ctx, result.question), "call");
    },
  };
  return [textDealer, callDealer];
}
