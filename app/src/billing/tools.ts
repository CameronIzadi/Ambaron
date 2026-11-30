// The tools for the buyer's plan: upgrade_to_plus and manage_plan. docs/billing.md is the
// contract. compare_cars (src/listings/compare-tool.ts) texts a free buyer the Plus offer through
// whyNoLink and textLink here, so the offer and its link are made one way.
//
// Both are for a run the buyer's own message started (trust ["customer"]), and neither is
// marked `acts`: each texts the buyer a link and reaches nobody else. The link is made by code
// and sealed before this file sees it, and the outbox puts it into the text at send time, so
// the address never reaches a tool's output, the trace or the model (rule 5). Nothing here
// imports the code of src/agent/tools.ts, only its types.

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import type { Tx } from "../db/client.js";
import { threadHasOurText } from "../db/queries.js";
import { actions, customers, type Plan, runs } from "../db/schema.js";
import {
  comparisonOfferText,
  MANAGE_PLAN_TEXT,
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

/** Why no link can be texted in this run, if there is a reason. Asked before a key is taken. */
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
export async function textLink(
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
 * Whether a text with these exact stored words was recorded by a run of this event and has not
 * surely failed: how one plan tool learns that another already texted the buyer the Plus offer in
 * this turn, whatever key it was recorded under. The stored words keep the link's placeholder,
 * so they are the fixed text itself. In the buyer's scope.
 */
export async function textedInEvent(tx: Tx, eventId: string, body: string): Promise<boolean> {
  const sameEvent = await tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, eventId));
  if (sameEvent.length === 0) {
    return false;
  }
  const recorded = await tx
    .select({ payload: actions.payload, status: actions.status })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "message.send"),
        inArray(
          actions.runId,
          sameEvent.map((run) => run.id),
        ),
      ),
    );
  return recorded.some(
    (row) =>
      (row.payload as { body?: unknown } | null)?.body === body &&
      row.status !== "failed" &&
      row.status !== "cancelled",
  );
}

/**
 * What upgrade_to_plus answers when compare_cars has already texted the buyer the Plus offer in
 * this event, and compare_cars when upgrade_to_plus has: one offer of Plus a turn.
 */
export const PLUS_ALREADY_OFFERED: ToolOutput = {
  ok: true,
  status: "already_offered",
  note: "Code has already texted the buyer the Plus offer, with its link, in this turn. Do not repeat it, do not write a web address, and do not offer Plus again now.",
};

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
        offered: await textedInEvent(tx, ctx.eventId, comparisonOfferText(settings)),
      }));
      if (state.plan === "plus") {
        return {
          ok: false,
          error: "the buyer is already on Plus. To change the card or cancel, use manage_plan.",
        };
      }
      // compare_cars texts a free buyer this same offer; one event sends it once.
      if (state.offered) {
        return PLUS_ALREADY_OFFERED;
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
      "Text the buyer the link to the payment provider's own page, where they can cancel Plus or change their card. Use when the buyer asks to cancel Plus, to change their card or about their bill.",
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
      if (!(await plans?.hasProviderCustomer(ctx.scope.customerId))) {
        return textNoPlan(ctx, kit, ctx.nextKey("manage_plan"));
      }
      const linkable = await ctx.scope.run((tx) => threadHasOurText(tx, ctx.conversationId));
      if (!linkable) {
        return LINK_REPLY_FIRST;
      }
      return textLink(ctx, kit, ctx.nextKey("manage_plan"), MANAGE_PLAN_TEXT, async () =>
        plans?.sealedPortal(ctx.scope.customerId),
      );
    },
  };

  return [upgradeToPlus, managePlan];
}
