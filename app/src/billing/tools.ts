// The tools for the buyer's plan: upgrade_to_plus and manage_plan. docs/billing.md is the
// contract.
//
// Both are for a run the buyer's own message started (trust ["customer"]), and neither is
// marked `acts`: each texts the buyer a link and reaches nobody else. upgrade_to_plus's link
// is a checkout, made by code and sealed before this file sees it; manage_plan's is a sign-in
// link to the buyer's account page, made, sealed and written into its text by the account
// service (src/account/service.ts) before this file sees the text. The outbox puts either into
// the text at send time, so the address never reaches a tool's output, the trace or the model
// (rule 5). Nothing here imports the code of src/agent/tools.ts, only its types.

import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import type { Tx } from "../db/client.js";
import { threadHasOurText } from "../db/queries.js";
import { customers, type Plan } from "../db/schema.js";
import { refreshOrGoOn } from "./allowance.js";
import {
  MANAGE_PLAN_LIMIT_TEXT,
  NO_PLAN_TO_MANAGE_TEXT,
  PLAN_LINK,
  upgradeText,
} from "./wording.js";

async function planOf(tx: Tx): Promise<Plan> {
  const [customer] = await tx.select({ plan: customers.plan }).from(customers).limit(1);
  return customer?.plan === "plus" ? "plus" : "free";
}

/**
 * The backstop for a plan tool called before Ambaron's first text (the first-message note asks
 * for the reply first). Real models took a refusal for a failure and told the buyer, so its last
 * sentence says it is neither.
 */
export const LINK_REPLY_FIRST: ToolOutput = {
  ok: false,
  error:
    "a link cannot be the first text to the buyer. Reply to them first, then call this again. This is not a failure, and it is not something to tell the buyer.",
};

/** What the model is told after the text with the link went out, or did not. The pass's tool says the same. */
export function reportSent(status: TextStatus): ToolOutput {
  switch (status) {
    case "sent":
    case "already_sent":
      return {
        ok: true,
        status: "sent",
        note: "Code has texted the buyer the link. Do not write a web address or repeat the text.",
      };
    case "in_progress":
      return { ok: true, status: "in_progress", note: "The text with the link is going out." };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "The text with the link could not be confirmed. Do not send it again.",
      };
    default:
      return { ok: false, status: "not_sent", note: "The text with the link did not go out." };
  }
}

/**
 * Why no link can be texted in this run, if there is a reason. Asked before a key is taken.
 * compare_cars asks it too before it texts a free buyer the Plus offer.
 */
export async function whyNoLink(ctx: ToolContext, kit: ToolKit): Promise<ToolOutput | undefined> {
  if (!ctx.plans?.connected) {
    return {
      ok: false,
      error: "payments are not connected, so Plus cannot be bought or changed yet. Tell the buyer.",
    };
  }
  if (!kit.mayText(ctx)) {
    return { ok: false, error: "no more texts can go to the buyer in this run. Stop here." };
  }
  return undefined;
}

/**
 * Texts the buyer one fixed text with a sealed link. A second try of the event finds the text
 * by its key and only sends it, so no second link is asked for.
 */
async function textLink(
  ctx: ToolContext,
  kit: ToolKit,
  key: string,
  body: string,
  sealedLink: () => Promise<string | undefined>,
): Promise<ToolOutput> {
  const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
  if (earlier) {
    return reportSent(await kit.dispatchText(ctx, earlier));
  }
  const sealed = await sealedLink();
  if (!sealed) {
    return {
      ok: false,
      error:
        "no payment account is on record for the buyer, so the page cannot be made. Tell the buyer.",
    };
  }
  const { action } = await ctx.scope.run((tx) =>
    kit.recordText(ctx, tx, key, body, { sealed: { [PLAN_LINK]: sealed } }),
  );
  return reportSent(await kit.dispatchText(ctx, action));
}

/**
 * Texts a buyer with no provider customer on record the fixed words that there is no paid
 * plan to manage. Code writes them, so the model is told not to say them again.
 */
async function textNoPlan(ctx: ToolContext, kit: ToolKit, key: string): Promise<ToolOutput> {
  const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
  const action =
    earlier ??
    (await ctx.scope.run((tx) => kit.recordText(ctx, tx, key, NO_PLAN_TO_MANAGE_TEXT))).action;
  const status = await kit.dispatchText(ctx, action);
  const said = reportSent(status);
  return said.ok && said.status === "sent"
    ? {
        ok: true,
        status: "sent",
        note: "Code has texted the buyer that there is no paid plan on their account to change or cancel. Do not repeat it.",
      }
    : said;
}

/**
 * Texts the buyer a sign-in link to their account page, where Plus is managed, once the
 * provider has been asked for the plan. The account service makes the link and records its
 * text under this key; a second try of the event finds that text, or the limit's words
 * recorded under the same key, and only sends it, so no second link is made. The text counts
 * against the run's texts as any other does.
 */
async function textAccountLink(ctx: ToolContext, kit: ToolKit, key: string): Promise<ToolOutput> {
  const plans = ctx.plans;
  if (!plans) {
    // whyNoLink has already refused a run with no plans; this only satisfies the types.
    return { ok: false, error: "payments are not connected. Tell the buyer." };
  }
  const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
  if (earlier) {
    return reportAccountLink(earlier, await kit.dispatchText(ctx, earlier));
  }
  await refreshOrGoOn(plans, ctx.scope.customerId);
  const link = await plans.accountLink({
    customerId: ctx.scope.customerId,
    conversationId: ctx.conversationId,
    key,
    runId: ctx.runId,
  });
  const action =
    link.kind === "recorded"
      ? link.action
      : (await ctx.scope.run((tx) => kit.recordText(ctx, tx, key, MANAGE_PLAN_LIMIT_TEXT))).action;
  return reportAccountLink(action, await kit.dispatchText(ctx, action));
}

/**
 * What the model is told after manage_plan's text: the link's report, or, when the text was
 * the limit's words, that code has told the buyer, so that it does not say it again.
 */
function reportAccountLink(action: ActionRow, status: TextStatus): ToolOutput {
  if (action.kind === "signin.link") {
    return reportSent(status);
  }
  const said = reportSent(status);
  return said.ok && said.status === "sent"
    ? {
        ok: true,
        status: "sent",
        note: "Code has texted the buyer that they have been sent as many sign-in links as allowed for now, and to use the newest one or ask again later. Do not repeat it, and do not call manage_plan again in this run.",
      }
    : said;
}

/** The tools for the buyer's plan. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function billingTools(kit: ToolKit): ToolDef<any>[] {
  const upgradeToPlus: ToolDef<Record<string, never>> = {
    name: "upgrade_to_plus",
    description:
      "Text the buyer the link to pay for Plus, with its price, in words code writes. Use when the buyer asks for Plus, for more messages, or for more searches or checks than their plan allows.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    async run(ctx) {
      const refused = await whyNoLink(ctx, kit);
      if (refused) {
        return refused;
      }
      const settings = ctx.planSettings;
      if (!settings) {
        // The text states the price and the limits, and they come from the settings alone.
        return {
          ok: false,
          error:
            "the plan's settings are not known in this run, so Plus cannot be offered. Tell the buyer.",
        };
      }
      const state = await ctx.scope.run(async (tx) => ({
        plan: await planOf(tx),
        linkable: await threadHasOurText(tx, ctx.conversationId),
      }));
      if (state.plan === "plus") {
        return {
          ok: false,
          error: "the buyer is already on Plus. To change the card or cancel, use manage_plan.",
        };
      }
      if (!state.linkable) {
        return LINK_REPLY_FIRST;
      }
      const key = ctx.nextKey("upgrade_to_plus");
      const plans = ctx.plans;
      return textLink(ctx, kit, key, upgradeText(settings), async () =>
        plans?.sealedCheckout(ctx.scope.customerId, key),
      );
    },
  };

  const managePlan: ToolDef<Record<string, never>> = {
    name: "manage_plan",
    description:
      "Text the buyer a sign-in link to their account page on the Ambaron website, where they can cancel Plus, keep it after cancelling, or change their card. Use when the buyer asks to cancel Plus, to change their card or about their bill.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    async run(ctx) {
      const refused = await whyNoLink(ctx, kit);
      if (refused) {
        return refused;
      }
      const plans = ctx.plans;
      // Whatever the stored plan says: were it wrongly free while the provider still charges,
      // the buyer must still reach the page that cancels (docs/billing.md, rule 11).
      if (!plans || !(await plans.hasProviderCustomer(ctx.scope.customerId))) {
        return textNoPlan(ctx, kit, ctx.nextKey("manage_plan"));
      }
      const linkable = await ctx.scope.run((tx) => threadHasOurText(tx, ctx.conversationId));
      if (!linkable) {
        return LINK_REPLY_FIRST;
      }
      return textAccountLink(ctx, kit, ctx.nextKey("manage_plan"));
    },
  };

  return [upgradeToPlus, managePlan];
}
