// The tool for the buyer's plan: manage_plan. docs/billing.md is the contract.
//
// It is for a run the buyer's own message started (trust ["customer"]), and is not marked `acts`:
// it texts the buyer a link and reaches nobody else. The link is a sign-in link to the buyer's
// account page, made, sealed and written into its text by the account service
// (src/account/service.ts) before this file sees the text. The outbox puts it into the text at
// send time, so the address never reaches a tool's output, the trace or the model (rule 5).
// upgrade_to_plus, which texted a checkout for Plus, was removed with Plus on 2026-12-06: a plan
// is bought on the account page only. Nothing here imports the code of src/agent/tools.ts, only
// its types.

import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { threadHasOurText } from "../db/queries.js";
// managePlanKey is shared with the whole-message command, so it is made in one place.
import { accountLinkHeld, managePlanKey, refreshOrGoOn } from "./allowance.js";
import type { CreditRedeemed } from "./pass-credit.js";
import { planName } from "./plan-names.js";
import { MANAGE_PLAN_LIMIT_TEXT, NO_PLAN_TO_MANAGE_TEXT } from "./wording.js";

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

/** Why no text about the plan can go out in this run, if there is a reason. */
function whyNoPlanText(ctx: ToolContext, kit: ToolKit): ToolOutput | undefined {
  if (!ctx.plans?.connected) {
    return {
      ok: false,
      error: "payments are not connected, so a plan cannot be changed yet. Tell the buyer.",
    };
  }
  if (!kit.mayText(ctx)) {
    return { ok: false, error: "no more texts can go to the buyer in this run. Stop here." };
  }
  return undefined;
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
  return reportManagePlan(action, await kit.dispatchText(ctx, action));
}

/**
 * Texts the buyer a sign-in link to their account page, where a plan is managed, once the
 * provider has been asked for the plan. The account service makes the link and records its
 * text under this key; a second call or a second try of the event finds that text, or the
 * limit's words recorded under the same key, and only sends it, so no second link is made. The
 * text counts against the run's texts as any other does.
 */
async function textAccountLink(ctx: ToolContext, kit: ToolKit, key: string): Promise<ToolOutput> {
  const plans = ctx.plans;
  if (!plans) {
    // whyNoPlanText has already refused a run with no plans; this only satisfies the types.
    return { ok: false, error: "payments are not connected. Tell the buyer." };
  }
  const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
  if (earlier) {
    return reportManagePlan(earlier, await kit.dispatchText(ctx, earlier));
  }
  await refreshOrGoOn(plans, ctx.scope.customerId);
  const link = await accountLinkHeld(plans, ctx.scope, {
    conversationId: ctx.conversationId,
    key,
    runId: ctx.runId,
  });
  const action =
    link.kind === "recorded"
      ? link.action
      : (await ctx.scope.run((tx) => kit.recordText(ctx, tx, key, MANAGE_PLAN_LIMIT_TEXT))).action;
  return reportManagePlan(action, await kit.dispatchText(ctx, action));
}

/** The words of manage_plan's notes for each of its texts, by what the text says. */
const MANAGE_PLAN_NOTES = {
  limit: {
    sent: "Code has texted the buyer that it cannot send another sign-in link just yet, and to use the newest one if it still works or ask again later. Do not repeat it, and do not call manage_plan again in this run.",
    in_progress: "The text saying another sign-in link cannot be sent just yet is going out.",
    unknown:
      "The text saying another sign-in link cannot be sent just yet could not be confirmed. Do not send it again.",
    not_sent: "The text saying another sign-in link cannot be sent just yet did not go out.",
  },
  noPlan: {
    sent: "Code has texted the buyer that there is no paid plan on their account to change or cancel. Do not repeat it.",
    in_progress: "The text saying there is no paid plan on the buyer's account is going out.",
    unknown:
      "The text saying there is no paid plan on the buyer's account could not be confirmed. Do not send it again.",
    not_sent: "The text saying there is no paid plan on the buyer's account did not go out.",
  },
} as const;

/**
 * What the model is told after manage_plan's text, by which text it was: the link's report for
 * the link, and for the limit's line or the no-plan line notes of their own, which never call
 * that text "the link" (it holds none).
 */
function reportManagePlan(action: ActionRow, status: TextStatus): ToolOutput {
  const said = reportSent(status);
  if (action.kind === "signin.link") {
    return said;
  }
  // The two fixed texts are told apart by their stored words, which are always the same.
  const body = (action.payload as { body?: unknown }).body;
  const notes =
    body === NO_PLAN_TO_MANAGE_TEXT ? MANAGE_PLAN_NOTES.noPlan : MANAGE_PLAN_NOTES.limit;
  switch (said.status) {
    case "sent":
      return { ok: true, status: "sent", note: notes.sent };
    case "in_progress":
      return { ok: true, status: "in_progress", note: notes.in_progress };
    case "unknown":
      return { ok: false, status: "unknown", note: notes.unknown };
    default:
      return { ok: false, status: "not_sent", note: notes.not_sent };
  }
}

/** The tool for the buyer's plan. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function billingTools(kit: ToolKit): ToolDef<any>[] {
  const managePlan: ToolDef<Record<string, never>> = {
    name: "manage_plan",
    description:
      "Text the buyer a sign-in link to their account page on the Ambaron website, where they can cancel their plan, keep it after cancelling, or change their card. Use when the buyer asks to cancel their plan, to keep it after cancelling, or to change their card.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    async run(ctx) {
      const refused = whyNoPlanText(ctx, kit);
      if (refused) {
        return refused;
      }
      const plans = ctx.plans;
      // One key for the event, whichever text goes out and whichever way (this tool or the
      // whole-message command), so repeated calls and a retry by the other path make one link at
      // most.
      const key = managePlanKey(ctx.eventId);
      // Whatever the stored plan says: were it wrongly free while the provider still charges,
      // the buyer must still reach the page that cancels (docs/billing.md, rule 11).
      if (!plans || !(await plans.hasProviderCustomer(ctx.scope.customerId))) {
        return textNoPlan(ctx, kit, key);
      }
      const linkable = await ctx.scope.run((tx) => threadHasOurText(tx, ctx.conversationId));
      if (!linkable) {
        return LINK_REPLY_FIRST;
      }
      return textAccountLink(ctx, kit, key);
    },
  };

  // The Buying Pass's free quarter (docs/billing.md, "The free quarter with a Buying Pass"). The
  // model proposes; code checks the credit and writes the grant or asks the provider for the
  // balance credit, and the model is told what happened, in notes it tells the buyer in its own
  // words. Nothing is texted by the tool itself.
  const redeemFreeQuarter: ToolDef<Record<string, never>> = {
    name: "redeem_free_quarter",
    description: `Start the 90 days of ${planName("owner_small")} that come with the buyer's Buying Pass. Use only when the buyer asks to start them or to use them. Code checks whether they have them to start.`,
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    async run(ctx) {
      const redeem = ctx.plans?.redeemCredit;
      if (!redeem) {
        return {
          ok: false,
          error: "the 90 days of the plan can't be started here. Tell the buyer.",
        };
      }
      // Keyed to the event: a retry of a run whose earlier try redeemed answers from that credit.
      return reportRedeemed(await redeem(ctx.scope.customerId, ctx.eventId));
    },
  };

  return [managePlan, redeemFreeQuarter];
}

/** What the model is told after redeem_free_quarter, by how the redeem ended. */
export function reportRedeemed(result: CreditRedeemed): ToolOutput {
  switch (result.kind) {
    case "granted":
      return {
        ok: true,
        status: "started",
        until: result.endsAt.toISOString(),
        note: `The buyer's 90 days of ${planName("owner_small")} are on until the time given. Tell them they've started and until when, as a day.`,
      };
    case "credited":
      return {
        ok: true,
        status: "credited",
        note: `The buyer already pays for a plan, so their 90 days of ${planName("owner_small")} were put on their account as $${(result.cents / 100).toFixed(0)} that comes off their next bill. Tell them so.`,
      };
    case "none":
      return {
        ok: false,
        status: "none",
        note: `The buyer has no 90 days of ${planName("owner_small")} to start: they were already used, they lapsed, or their Buying Pass was refunded. Tell them so, without guessing which.`,
      };
    case "plan_ending":
      return {
        ok: false,
        status: "plan_ending",
        note: `The buyer's paid plan is set to end, so their 90 days of ${planName("owner_small")} weren't used. They can start them once the plan has ended, or after they keep their plan on the account page. Tell them so.`,
      };
    case "card_first":
      return {
        ok: false,
        status: "card_first",
        note: `The buyer's last payment for their plan didn't go through, so their 90 days of ${planName("owner_small")} weren't used. Tell them to change their card on their account page first, and then start them.`,
      };
    case "not_reached":
      return {
        ok: false,
        status: "not_reached",
        note: `The 90 days of ${planName("owner_small")} couldn't be started just now, and nothing changed. Tell the buyer to try again from their account page later.`,
      };
    default:
      return {
        ok: false,
        status: "not_confirmed",
        note: `Starting the 90 days of ${planName("owner_small")} couldn't be confirmed. Don't call this again in this run. Tell the buyer it'll show on their account page once it's confirmed.`,
      };
  }
}
