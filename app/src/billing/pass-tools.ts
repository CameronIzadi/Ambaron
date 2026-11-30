// The tool that sells the Buying Pass: start_buying_pass. docs/pass.md is the contract.
//
// For a run the buyer's own message started (trust ["customer"]), and not marked `acts`: it texts
// the buyer and reaches nobody else. Its one argument chooses which of the buyer's own searches
// the dealers are counted for, and nothing else: who pays, what is paid and who may buy are code's,
// from stored rows. Before any checkout code works out the reach (src/billing/pass-reach.ts) and
// texts it; with too few dealers to email, it texts the numbers and makes no checkout. The link is
// made by code and sealed before this file sees it, and the outbox puts it into the text at send
// time, so the address never reaches a tool's output, the trace or the model. Nothing here
// imports the code of src/agent/tools.ts, only its types.

import { eq } from "drizzle-orm";
import { z } from "zod";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { threadHasOurText } from "../db/queries.js";
import { customers } from "../db/schema.js";
import { stateOfZip } from "../estimate/estimator.js";
import type { SearchRow } from "../searches/fields.js";
import { passSearchOf } from "./pass-asks.js";
import { isFloridaZip } from "./pass-florida.js";
import type { PassLinks } from "./pass-service.js";
import { readBuyerPass } from "./pass-store.js";
import {
  passEndDate,
  passNotInStateText,
  passNotOnSaleText,
  passTooFewText,
} from "./pass-wording.js";
import { LINK_REPLY_FIRST, reportSent } from "./tools.js";

/**
 * What the model is told when nothing of the pass is wired into the run. A Florida buyer asking
 * while PASS_SALES is off gets code's fixed text instead (passNotOnSaleText), and a buyer outside
 * Florida the state's (passNotInStateText), each with their ask recorded.
 */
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

/** What the model is told when the search it named is not one of the buyer's live searches. */
export const PASS_SEARCH_NOT_YOURS: ToolOutput = {
  ok: false,
  error:
    "that is not one of the buyer's searches that is active or paused, so no dealers were counted and nothing was offered. Use a search_id from buyer_searches in the note, or leave search out for their most recent search.",
};

/**
 * What the model is told when the dealers could not be checked: the listings query failed or the
 * day's spending cap was reached. Nothing was offered, recorded as a reach or charged.
 */
export const PASS_REACH_FAILED: ToolOutput = {
  ok: false,
  error:
    "the dealers with a matching car could not be checked just now, so nothing was offered and nothing was charged. Tell the buyer you couldn't check dealers just now and to try again later. Do not state or guess a number of dealers.",
};

/** What the model is told after one of the pass's fixed texts without a link went out, or did not. */
function reportFixed(status: TextStatus, what: string): ToolOutput {
  switch (status) {
    case "sent":
    case "already_sent":
      return {
        ok: true,
        status: "sent",
        note: `Code has texted the buyer ${what}. Do not repeat the text, and do not state or guess a number of dealers.`,
      };
    case "in_progress":
      return { ok: true, status: "in_progress", note: `The text ${what} is going out.` };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "The text could not be confirmed. Do not send it again.",
      };
    default:
      return { ok: false, status: "not_sent", note: "The text did not go out." };
  }
}

/** What the model is told after the offer, with the reach and the link, went out, or did not. */
function reportOffer(status: TextStatus): ToolOutput {
  const sent = reportSent(status);
  return sent.ok && sent.status === "sent"
    ? {
        ...sent,
        note: "Code has texted the buyer how many dealers it can email and the link to buy the Buying Pass. Do not write a web address, repeat the text, or state or guess a number of dealers.",
      }
    : sent;
}

/** The tools of the Buying Pass's purchase. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function passTools(kit: ToolKit): ToolDef<any>[] {
  /**
   * Records the buyer's ask with its outcome, and texts code's fixed words, once for the event: a
   * second try finds the text by its key and only sends it.
   */
  async function askAndText(
    ctx: ToolContext,
    passes: PassLinks,
    search: SearchRow,
    outcome: "not_in_state" | "not_on_sale",
    body: string,
    what: string,
  ): Promise<ToolOutput> {
    if (!kit.mayText(ctx)) {
      return { ok: false, error: "no more texts can go to the buyer in this run. Stop here." };
    }
    const key = ctx.nextKey("start_buying_pass");
    const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
    if (earlier) {
      return reportFixed(await kit.dispatchText(ctx, earlier), what);
    }
    await passes.recordAsk({
      customerId: ctx.scope.customerId,
      search,
      outcome,
      key,
      at: ctx.clock.now(),
    });
    const { action } = await ctx.scope.run((tx) => kit.recordText(ctx, tx, key, body));
    return reportFixed(await kit.dispatchText(ctx, action), what);
  }

  const startBuyingPass: ToolDef<{ search?: string | undefined }> = {
    name: "start_buying_pass",
    description:
      "Text the buyer how many dealers with a car matching their search Ambaron can email, and, when there are enough, the link to buy the Buying Pass, with what it covers, its price and how long it lasts, all in words code writes. Use when the buyer asks you to contact dealers for them, to get prices or quotes from dealers, or to negotiate, or asks how to get the pass. Code decides whether the buyer may buy one, and counts the dealers.",
    args: z.strictObject({
      search: z
        .uuid()
        .optional()
        .describe(
          "The search the buyer is asking about, as its search_id in buyer_searches. Null for their most recent search.",
        ),
    }),
    trust: ["customer"],
    label: "plan",
    async run(ctx, args) {
      const passes = ctx.passes;
      if (!passes) {
        // Nothing of the pass is wired here: nothing can be sold, read or recorded.
        return PASS_NOT_ON_SALE;
      }
      const customerId = ctx.scope.customerId;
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
          search: await passSearchOf(tx, customerId, args.search),
          linkable: await threadHasOurText(tx, ctx.conversationId),
        };
      });
      if (!state.search) {
        return args.search ? PASS_SEARCH_NOT_YOURS : PASS_NEEDS_SEARCH;
      }
      const search = state.search;
      // Who may buy is decided from the stored ZIP code, whether sales are on or off.
      if (!isFloridaZip(search.postalCode)) {
        return askAndText(
          ctx,
          passes,
          search,
          "not_in_state",
          passNotInStateText(stateOfZip(search.postalCode)),
          "that the Buying Pass is not in their state yet and that they are on the list for it",
        );
      }
      if (!passes.onSale) {
        return askAndText(
          ctx,
          passes,
          search,
          "not_on_sale",
          passNotOnSaleText(),
          "that the Buying Pass is not available yet and that they are on the list for it",
        );
      }
      if (state.pass.kind === "live") {
        return alreadyLive(passEndDate(state.pass.endsAt, state.timezone, passes.settings));
      }
      if (!kit.mayText(ctx)) {
        return { ok: false, error: "no more texts can go to the buyer in this run. Stop here." };
      }
      if (!state.linkable) {
        return LINK_REPLY_FIRST;
      }
      const key = ctx.nextKey("start_buying_pass");
      // A second try of the event finds the text by its key and only sends it, so no second
      // checkout and no second reach is made.
      const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
      if (earlier) {
        return reportOffer(await kit.dispatchText(ctx, earlier));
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
      // The reach shown before paying (docs/pass.md): code counts the dealers it can email.
      const reach = await passes.reach({ customerId, search });
      if (reach.kind === "failed") {
        ctx.toolErrors.push(
          "start_buying_pass: the dealers with a matching car could not be checked",
        );
        return PASS_REACH_FAILED;
      }
      const at = ctx.clock.now();
      if (reach.counts.reachable < passes.reachMin) {
        // Too few to compare: no checkout is made, and code says so with the numbers.
        await passes.recordAsk({
          customerId,
          search,
          outcome: "too_few_dealers",
          key,
          at,
          reach: { counts: reach.counts, at: reach.at },
        });
        const { action } = await ctx.scope.run((tx) =>
          kit.recordText(ctx, tx, key, passTooFewText(reach.counts)),
        );
        return reportFixed(
          await kit.dispatchText(ctx, action),
          "how many dealers it can email, that it is too few to compare, and that nothing was charged",
        );
      }
      const offered = await passes.offer({
        customerId,
        textKey: key,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
        reach: reach.counts,
      });
      if ("refused" in offered) {
        return offered.refused === "has_live_pass"
          ? alreadyLive(undefined)
          : PASS_EARLIER_UNCHECKED;
      }
      await passes.recordAsk({
        customerId,
        search,
        outcome: "offered",
        key,
        at,
        reach: { counts: reach.counts, at: reach.at },
      });
      return reportOffer(await kit.dispatchText(ctx, offered.action));
    },
  };

  return [startBuyingPass];
}
