// The tool that sells the Buying Pass: start_buying_pass. docs/pass.md is the contract.
//
// For a run the buyer's own message started (trust ["customer"]), and not marked `acts`: it texts
// the buyer a link and reaches nobody else. It takes no argument, so nothing a model writes can
// change who pays, what is paid or who may buy: code decides each from stored rows. The link is
// made by code and sealed before this file sees it, and the outbox puts it into the text at send
// time, so the address never reaches a tool's output, the trace or the model. Nothing here
// imports the code of src/agent/tools.ts, only its types.

import { eq } from "drizzle-orm";
import { z } from "zod";
import type { TextStatus, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { threadHasOurText } from "../db/queries.js";
import { customers } from "../db/schema.js";
import { isFloridaZip, passZipOf } from "./pass-florida.js";
import { readBuyerPass } from "./pass-store.js";
import { type EndAsk, passEndDate, passRefundRuleText } from "./pass-wording.js";
import { LINK_REPLY_FIRST, reportSent } from "./tools.js";

/** What the model is told when PASS_SALES is off or payments are not connected. */
export const PASS_NOT_ON_SALE: ToolOutput = {
  ok: false,
  error:
    "the Buying Pass is not on sale yet, so it cannot be bought and no dealer can be contacted. Tell the buyer, and do not say when it will be.",
};

/** What the model is told for a buyer with no search: no stored ZIP code says where they are. */
export const PASS_NEEDS_SEARCH: ToolOutput = {
  ok: false,
  error:
    "the buyer has no saved search, so there is no ZIP code to tell whether the Buying Pass is sold where they live. Ask for the car they want and their ZIP code, and save the search first.",
};

/**
 * What the model is told for a buyer whose ZIP code is not in Florida. The waitlist and its words
 * belong to the plan's features, which are not merged: until they are, nothing is recorded.
 */
export const PASS_NOT_IN_STATE: ToolOutput = {
  ok: false,
  error:
    "the Buying Pass is sold only to buyers in Florida for now, and the buyer's ZIP code is not in Florida. Tell the buyer it is not available in their state yet.",
};

/** What the model is told while a payment for a pass is still going through. */
export const PASS_PROCESSING: ToolOutput = {
  ok: false,
  error:
    "a payment for the buyer's Buying Pass is still going through, so no new link was made. Tell the buyer it is being processed and that they will get a text once it is live.",
};

/**
 * What the model is told when the buyer's earlier link could not be checked or closed at the
 * payment provider: a second link must never be made while the first could still be paid.
 */
export const PASS_EARLIER_UNCHECKED: ToolOutput = {
  ok: false,
  error:
    "the earlier link to the Buying Pass could not be checked, so no new link was made. Tell the buyer to try again later, and do not try again in this run.",
};

/** What the model is told when the buyer has a live pass and its end is known. */
function alreadyLive(until: string | undefined): ToolOutput {
  return {
    ok: false,
    error: until
      ? `the buyer already has a live Buying Pass, until ${until}. Do not offer another.`
      : "the buyer already has a live Buying Pass. Do not offer another.",
  };
}

/** What the model is told when the buyer has no live pass to end. */
export const PASS_NONE_TO_END: ToolOutput = {
  ok: false,
  error:
    "the buyer has no live Buying Pass, so there is nothing to end. Tell the buyer, and do not say anything about a refund.",
};

/** What the model is told once the question is on its way: the buyer's own YES decides. */
const QUESTION_SENT: ToolOutput = {
  ok: true,
  status: "sent",
  note: "Code has texted the buyer one question that says what ending the pass would mean. Nothing has changed yet: the pass ends only if they reply YES. Do not repeat the question or say the pass is ended.",
};

/**
 * What end_buying_pass and explain_pass_refund answer when their own fixed text was not sent by
 * this call and had not been sent before (Sol's finding 19): still in an earlier try's hands,
 * not known, or failed. Never ok, so the run does not end on a text that may never arrive and
 * the model can still answer the buyer.
 */
function passTextNotSent(status: TextStatus): ToolOutput {
  switch (status) {
    case "in_progress":
      return {
        ok: false,
        status: "in_progress",
        note: "Code's text about the Buying Pass is still being sent by an earlier try of this message. Do not repeat it or say what it says; answer anything else the buyer asked, briefly.",
      };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "Code's text about the Buying Pass could not be confirmed. Do not send it again or say what it says.",
      };
    default:
      return {
        ok: false,
        status: "not_sent",
        note: "Code's text about the Buying Pass did not go out. Tell the buyer briefly that you could not send it just now, and do not state the pass's terms in your own words.",
      };
  }
}

/** The tools of the Buying Pass. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function passTools(kit: ToolKit): ToolDef<any>[] {
  const startBuyingPass: ToolDef<Record<string, never>> = {
    name: "start_buying_pass",
    description:
      "Text the buyer the link to buy the Buying Pass, with what it covers, its price and how long it lasts, in words code writes. Use when the buyer asks you to contact dealers for them, to get prices or quotes from dealers, or to negotiate, or asks how to get the pass. Code decides whether the buyer may buy one.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    async run(ctx) {
      const passes = ctx.passes;
      if (!passes?.onSale) {
        return PASS_NOT_ON_SALE;
      }
      if (!kit.mayText(ctx)) {
        return { ok: false, error: "no more texts can go to the buyer in this run. Stop here." };
      }
      const customerId = ctx.scope.customerId;
      // A pass that has run out is ended first, so the buyer is offered a new one and is not
      // told the old one is live.
      await passes.endIfOver(customerId);
      // Read in the buyer's own scope: the run role may read what the pass is, the buyer's
      // searches and their clock.
      const state = await ctx.scope.run(async (tx) => {
        const [buyer] = await tx
          .select({ timezone: customers.timezone })
          .from(customers)
          .where(eq(customers.id, customerId))
          .limit(1);
        return {
          pass: await readBuyerPass(tx, customerId),
          timezone: buyer?.timezone ?? "",
          zip: await passZipOf(tx, customerId),
          linkable: await threadHasOurText(tx, ctx.conversationId),
        };
      });
      if (state.pass.kind === "live") {
        return alreadyLive(passEndDate(state.pass.endsAt, state.timezone, passes.settings));
      }
      if (!state.zip) {
        return PASS_NEEDS_SEARCH;
      }
      if (!isFloridaZip(state.zip)) {
        return PASS_NOT_IN_STATE;
      }
      if (!state.linkable) {
        return LINK_REPLY_FIRST;
      }
      const key = ctx.nextKey("start_buying_pass");
      // A second try of the event finds the text by its key and only sends it, so no second
      // checkout is made.
      const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
      if (earlier) {
        return reportSent(await kit.dispatchText(ctx, earlier));
      }
      // One open checkout at a time (docs/pass.md, rule 2): the buyer's earlier one is asked
      // about first, applied when it was paid and expired when it is still open.
      const settled = await passes.settleEarlier(customerId);
      if (settled.kind === "live") {
        if (!settled.text) {
          return alreadyLive(undefined);
        }
        const sent = reportSent(await kit.dispatchText(ctx, settled.text));
        return sent.ok && sent.status === "sent"
          ? {
              ok: true,
              status: "sent",
              note: "The buyer's earlier link was paid: code has texted them that their Buying Pass is live. Do not offer it again, and do not repeat the text.",
            }
          : sent;
      }
      if (settled.kind === "processing") {
        return PASS_PROCESSING;
      }
      if (settled.kind === "unchecked") {
        ctx.toolErrors.push(
          "start_buying_pass: the buyer's earlier checkout could not be asked about or expired",
        );
        return PASS_EARLIER_UNCHECKED;
      }
      const offered = await passes.offer({
        customerId,
        textKey: key,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
      });
      if ("refused" in offered) {
        return offered.refused === "has_live_pass"
          ? alreadyLive(undefined)
          : PASS_EARLIER_UNCHECKED;
      }
      return reportSent(await kit.dispatchText(ctx, offered.action));
    },
  };

  const endBuyingPass: ToolDef<{ reason: EndAsk }> = {
    name: "end_buying_pass",
    description:
      "Text the buyer one question, in words code writes, that says what ending their Buying Pass now would mean, and asks them to reply YES. It changes nothing by itself: the pass ends only on their YES. Use with reason cancel when the buyer asks to cancel or end their pass or to stop dealer contact, and with reason bought_a_car when the buyer says they bought a car.",
    args: z.strictObject({
      reason: z
        .enum(["cancel", "bought_a_car"])
        .describe(
          "cancel when the buyer asks to cancel or end the pass; bought_a_car when they say they bought a car.",
        ),
    }),
    trust: ["customer"],
    label: "plan",
    // The question must be the buyer's latest text from Ambaron for their YES to count, so the run
    // says nothing after it.
    endsRun: true,
    async run(ctx, args) {
      const passes = ctx.passes;
      if (!passes) {
        return PASS_NONE_TO_END;
      }
      if (!kit.mayText(ctx)) {
        return { ok: false, error: "no more texts can go to the buyer in this run. Stop here." };
      }
      const asked = await passes.askToEnd({
        customerId: ctx.scope.customerId,
        reason: args.reason,
        textKey: ctx.nextKey("end_buying_pass"),
        runId: ctx.runId,
        conversationId: ctx.conversationId,
      });
      if ("refused" in asked) {
        return PASS_NONE_TO_END;
      }
      const status = await kit.dispatchText(ctx, asked.action);
      return status === "sent" || status === "already_sent"
        ? QUESTION_SENT
        : passTextNotSent(status);
    },
  };

  const explainPassRefund: ToolDef<Record<string, never>> = {
    name: "explain_pass_refund",
    description:
      "Text the buyer how refunds of the Buying Pass work, in words code writes, and, when they have a live pass, which case they are in now. Use when the buyer asks about a refund, a guarantee or getting their money back for the Buying Pass.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    // The rule is code's words: the run adds none of its own after them.
    endsRun: true,
    async run(ctx) {
      const passes = ctx.passes;
      if (!passes) {
        return PASS_NOT_ON_SALE;
      }
      if (!kit.mayText(ctx)) {
        return { ok: false, error: "no more texts can go to the buyer in this run. Stop here." };
      }
      const key = ctx.nextKey("explain_pass_refund");
      const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
      // Read before the text's transaction: the case is the owner's to read, in its own.
      const body = earlier
        ? undefined
        : passRefundRuleText(passes.settings, await passes.refundNow(ctx.scope.customerId));
      const text =
        earlier ?? (await ctx.scope.run((tx) => kit.recordText(ctx, tx, key, body ?? ""))).action;
      const status = await kit.dispatchText(ctx, text);
      return status === "sent" || status === "already_sent"
        ? {
            ok: true,
            status: "sent",
            note: "Code has texted the buyer how refunds of the Buying Pass work. Do not repeat it or add to it.",
          }
        : passTextNotSent(status);
    },
  };

  return [startBuyingPass, endBuyingPass, explainPassRefund];
}
