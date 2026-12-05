// The tools of the Buying Pass: start_buying_pass, which sells it, and end_buying_pass and
// explain_pass_refund, which ask before it ends and text its refund rule. docs/pass.md is the
// contract.
//
// For a run the buyer's own message started (trust ["customer"]), and not marked `acts`: it texts
// the buyer and reaches nobody else. Its one argument chooses which of the buyer's own searches
// the dealers are counted for, and nothing else: who may buy is decided from the one ZIP code the
// pass is sold by (passZipOf), and who pays and what is paid are code's, from stored rows. Before
// any checkout code works out the reach (src/billing/pass-reach.ts) and texts it; with too few
// dealers to email, it texts the numbers and makes no checkout.
//
// One decision an event (docs/pass.md): the decision's key is the event's, whatever the ordinal of
// the call (passDecisionKey), and the ask, its text and (for an offer) the offered pass are written
// together by owner code (src/billing/pass-decide.ts, storeOffer). A second call or a retry finds
// the text and reports what it decided, and an offer not yet sent is sent only while it is still
// true. The link is made by code and sealed before this file sees it, and the outbox puts it into
// the text at send time, so the address never reaches a tool's output, the trace or the model.
// Nothing here imports the code of src/agent/tools.ts, only its types.

import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { threadHasOurText } from "../db/queries.js";
import { dealerThreads, passes } from "../db/schema/pass.js";
import { actions, customers } from "../db/schema.js";
import { acceptedLock, liveAcceptanceOf } from "../dealers/acceptances.js";
import { threadNames } from "../dealers/news.js";
import { currentQuote } from "../dealers/quote-facts.js";
import { threadQuotes } from "../dealers/quote-store.js";
import { type QuoteView, quoteText, sideBySideText } from "../dealers/quote-wording.js";
import { stateOfZip } from "../estimate/estimator.js";
import { passSearchOf } from "./pass-asks.js";
import { type PassDecision, passDecisionKey } from "./pass-decide.js";
import { isFloridaZip, passZipOf } from "./pass-florida.js";
import type { PassLinks } from "./pass-service.js";
import { readBuyerPass } from "./pass-store.js";
import {
  type EndAsk,
  passEndDate,
  passNotInStateText,
  passNotOnSaleText,
  passRefundRuleText,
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

/** What the model is told when no more texts may go in the run. */
const NO_MORE_TEXTS: ToolOutput = {
  ok: false,
  error: "no more texts can go to the buyer in this run. Stop here.",
};

/**
 * Why an offer recorded earlier in this event and not yet sent is no longer sent: each in fixed
 * words, and the offer is ended unsent (docs/pass.md, "One decision an event").
 */
const OFFER_WITHDRAWN = {
  not_on_sale:
    "an offer of the Buying Pass made earlier for this message was not sent, because the pass is no longer on sale, and nothing was sent now. Tell the buyer the Buying Pass isn't available yet, and do not say when it will be.",
  not_in_state:
    "an offer of the Buying Pass made earlier for this message was not sent, because the buyer's ZIP code is not in Florida now, and nothing was sent now. Tell the buyer the Buying Pass is only for buyers in Florida for now.",
  live: "an offer of the Buying Pass made earlier for this message was not sent, because the buyer already has a live Buying Pass, and nothing was sent now. Do not offer another.",
} as const;

/** The reason stored on an offer ended unsent on a replay. Fixed, and never shown to the buyer. */
const OFFER_WITHDRAWN_REASON = "the Buying Pass may no longer be offered to this buyer";

/** What each decision's text told the buyer, as the model is told of it. */
const TOLD: Readonly<Record<Exclude<PassDecision, "offer">, string>> = {
  too_few_dealers:
    "how many dealers it can email, that it is too few to compare, and that nothing was charged",
  not_in_state:
    "that the Buying Pass is not in their state yet and that they are on the list for it",
  not_on_sale: "that the Buying Pass is not available yet and that they are on the list for it",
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

/**
 * What start_buying_pass and send_dealer_plan tell the model while an accepted quote locks the
 * buyer's live pass (docs/pass.md, "The accepted-quote lock"), or undefined when none does. Read in
 * the buyer's own scope.
 */
async function acceptedLockOf(ctx: ToolContext): Promise<ToolOutput | undefined> {
  return ctx.scope.run(async (tx) => {
    const live = await liveAcceptanceOf(tx, ctx.scope.customerId);
    if (!live) {
      return undefined;
    }
    const names = await threadNames(tx, ctx.scope.customerId, live.threadId);
    return acceptedLock(names.dealer, live.ordinal === 1);
  });
}

/** What send_dealer_plan tells the model when the buyer has no live pass. */
export const PLAN_NO_LIVE_PASS: ToolOutput = {
  ok: false,
  error:
    "the buyer has no live Buying Pass, so there is no plan of dealer emails to send. Tell the buyer, and do not say that any dealer will be emailed.",
};

/** What send_dealer_plan tells the model when the buyer has approved the plan already. */
export const PLAN_APPROVED_ALREADY: ToolOutput = {
  ok: false,
  error:
    "the buyer has already approved the plan of first emails, so nothing was sent. Answer from plan and dealers in buyer_pass, and do not say the list can be changed.",
};

/**
 * What send_dealer_plan tells the model when the dealers could not be checked just now: the reach
 * failed, or the dealer channel is not connected. Nothing was sent.
 */
export const PLAN_UNCHECKED: ToolOutput = {
  ok: false,
  error:
    "the dealers with a car matching the buyer's search could not be checked just now, so no plan was sent. Tell the buyer you couldn't check dealers just now and to try again later. Do not state or guess a number of dealers.",
};

/** What send_dealer_plan tells the model when the buyer has no search that has not ended. */
export const PLAN_NO_SEARCH: ToolOutput = {
  ok: false,
  error:
    "the buyer has no active or paused search, so there are no cars to email dealers about and no plan was sent. Ask what car they want, and save the search first.",
};

/** What send_dealer_plan tells the model when the buyer was told before that no dealer can be emailed. */
export const PLAN_NONE_TOLD_BEFORE: ToolOutput = {
  ok: false,
  error:
    "no dealer with a car matching the buyer's search can be emailed right now, and code texted the buyer so earlier. Nothing was sent now. Tell the buyer briefly, and do not state or guess a number of dealers.",
};

/** What send_dealer_plan tells the model once the plan and its link went out. */
const PLAN_SENT: ToolOutput = {
  ok: true,
  status: "sent",
  note: "Code has texted the buyer the plan of first emails to dealers and the link that approves it. Do not repeat it, and do not name or count the dealers yourself. Nothing goes to a dealer until the buyer taps the link.",
};

/** What show_quotes tells the model when there is no written quote to show. */
export const SHOW_QUOTES_NONE: ToolOutput = {
  ok: false,
  error:
    "no dealer has sent a written quote yet, so nothing was sent. Tell the buyer, and do not state or guess a price.",
};

/** What show_quotes tells the model when the thread it named is not one of the buyer's. */
export const SHOW_QUOTES_NOT_A_THREAD: ToolOutput = {
  ok: false,
  error:
    "that is not one of the buyer's dealer threads, so nothing was sent. Use a thread id from dealers in buyer_pass, or leave thread out for every current quote.",
};

/** What show_quotes tells the model once the quotes went out. */
const QUOTES_SENT: ToolOutput = {
  ok: true,
  status: "sent",
  note: "Code has texted the buyer the dealers' written quotes as code read them. Do not repeat them or type any figure of them, and do not tell the buyer which quote to accept.",
};

/** The decision a text of this tool's records, read from its payload. */
function decisionOf(action: ActionRow): PassDecision | undefined {
  const value = action.payload.passDecision;
  return value === "offer" ||
    value === "too_few_dealers" ||
    value === "not_in_state" ||
    value === "not_on_sale"
    ? value
    : undefined;
}

/** The tools of the Buying Pass. */
// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function passTools(kit: ToolKit): ToolDef<any>[] {
  /** Sends (when it may) a decision's text and says what it told the buyer, in its own words. */
  async function sendDecision(
    ctx: ToolContext,
    decision: PassDecision,
    action: ActionRow,
  ): Promise<ToolOutput> {
    if (action.status === "approved" && !kit.mayText(ctx)) {
      return NO_MORE_TEXTS;
    }
    const status = await kit.dispatchText(ctx, action);
    return decision === "offer" ? reportOffer(status) : reportFixed(status, TOLD[decision]);
  }

  /**
   * A decision this event made already, found by its key: reported again in its own words. An
   * offer not yet sent is sent only while the pass is on sale, the buyer may buy and has no live
   * pass; otherwise it is ended unsent and the model is told why.
   */
  async function replay(
    ctx: ToolContext,
    passes: PassLinks,
    action: ActionRow,
    now: { zip: string | undefined; live: boolean },
  ): Promise<ToolOutput> {
    const decision = decisionOf(action) ?? "offer";
    if (decision === "offer" && action.status === "approved") {
      const why = !passes.onSale
        ? "not_on_sale"
        : !now.zip || !isFloridaZip(now.zip)
          ? "not_in_state"
          : now.live
            ? "live"
            : undefined;
      if (why) {
        await ctx.scope.run((tx) =>
          tx
            .update(actions)
            .set({ status: "failed", error: OFFER_WITHDRAWN_REASON, updatedAt: ctx.clock.now() })
            .where(and(eq(actions.id, action.id), eq(actions.status, "approved"))),
        );
        return { ok: false, error: OFFER_WITHDRAWN[why] };
      }
    }
    return sendDecision(ctx, decision, action);
  }

  /**
   * Records a decision that is not an offer, with its fixed text, and sends it. With no more texts
   * allowed in the run, the ask is recorded all the same and the model is told so.
   */
  async function decideFixed(
    ctx: ToolContext,
    passes: PassLinks,
    decision: Exclude<PassDecision, "offer">,
    body: string,
    ask: Parameters<PassLinks["decide"]>[0]["ask"],
  ): Promise<ToolOutput> {
    const canText = kit.mayText(ctx);
    const decided = await passes.decide({
      customerId: ctx.scope.customerId,
      claim: ctx.scope.claim,
      eventId: ctx.eventId,
      runId: ctx.runId,
      conversationId: ctx.conversationId,
      decision,
      ask,
      text: canText ? { body } : undefined,
    });
    if (decided.earlier && decided.action) {
      // Another attempt of this event decided first: its decision is the one reported.
      return replay(ctx, passes, decided.action, { zip: ask.zip, live: false });
    }
    if (!decided.action) {
      return {
        ok: false,
        status: "not_sent",
        note: `The buyer's ask for the Buying Pass was recorded, but no more texts can go to the buyer in this run, so code did not text them ${TOLD[decision]}. Stop here.`,
      };
    }
    return sendDecision(ctx, decision, decided.action);
  }

  const startBuyingPass: ToolDef<{ search?: string | undefined }> = {
    name: "start_buying_pass",
    description:
      "Text the buyer how many dealers with a car matching their search Ambaron can email, and, when there are enough, the link to buy the Buying Pass, with what it covers, its price and how long it lasts, all in words code writes. Use when the buyer asks you to contact dealers for them, to get prices or quotes from dealers, or to negotiate, or asks how to get the pass. Code decides whether the buyer may buy one, and counts the dealers. Call it once a message: a second call reports the first.",
    args: z.strictObject({
      search: z
        .uuid()
        .optional()
        .describe(
          "The search whose cars the dealers are counted for, as its search_id in buyer_searches. Null for their most recent search. It does not change who may buy.",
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
      // A pass that has run out is ended first, so the buyer is offered a new one and is not
      // told the old one is live.
      await passes.endIfOver(customerId);
      const key = passDecisionKey(ctx.eventId);
      // Read in the buyer's own scope: the run role may read what the pass is, the buyer's
      // searches, their clock and their own texts.
      const state = await ctx.scope.run(async (tx) => {
        const [buyer] = await tx
          .select({ timezone: customers.timezone })
          .from(customers)
          .where(eq(customers.id, customerId))
          .limit(1);
        return {
          pass: await readBuyerPass(tx, customerId),
          timezone: buyer?.timezone ?? "",
          // Who may buy: the one ZIP code the pass is sold by, whatever search is named.
          zip: await passZipOf(tx, customerId),
          latest: await passSearchOf(tx, customerId),
          named: args.search ? await passSearchOf(tx, customerId, args.search) : undefined,
          linkable: await threadHasOurText(tx, ctx.conversationId),
          earlier: await ctx.outbox.findByKey(tx, key),
        };
      });
      if (state.earlier) {
        return replay(ctx, passes, state.earlier, {
          zip: state.zip,
          live: state.pass.kind === "live",
        });
      }
      if (args.search && !state.named) {
        return PASS_SEARCH_NOT_YOURS;
      }
      if (!state.zip || !state.latest) {
        return PASS_NEEDS_SEARCH;
      }
      const zip = state.zip;
      // The cars counted: the search named, or the most recent one.
      const search = state.named ?? state.latest;
      const at = ctx.clock.now();
      // Who may buy is decided from the stored ZIP code, whether sales are on or off.
      if (!isFloridaZip(zip)) {
        return decideFixed(ctx, passes, "not_in_state", passNotInStateText(stateOfZip(zip)), {
          searchId: search.id,
          zip,
          at,
        });
      }
      if (!passes.onSale) {
        return decideFixed(ctx, passes, "not_on_sale", passNotOnSaleText(), {
          searchId: search.id,
          zip,
          at,
        });
      }
      if (state.pass.kind === "live") {
        return (
          (await acceptedLockOf(ctx)) ??
          alreadyLive(passEndDate(state.pass.endsAt, state.timezone, passes.settings))
        );
      }
      if (!kit.mayText(ctx)) {
        return NO_MORE_TEXTS;
      }
      if (!state.linkable) {
        return LINK_REPLY_FIRST;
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
      const ask = { searchId: search.id, zip, at };
      if (reach.counts.reachable < passes.reachMin) {
        // Too few to compare: no checkout is made, and code says so with the numbers.
        return decideFixed(ctx, passes, "too_few_dealers", passTooFewText(reach.counts), {
          ...ask,
          reach,
        });
      }
      const offered = await passes.offer({
        customerId,
        textKey: key,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
        reach,
        claim: ctx.scope.claim,
        ask: { ...ask, eventId: ctx.eventId },
      });
      if ("action" in offered) {
        return sendDecision(ctx, "offer", offered.action);
      }
      if (offered.refused === "reach_below_minimum") {
        // A no given while the checkout was being made took the reach below the minimum: the
        // checkout was expired, and the buyer gets the numbers as they are now.
        const counts = offered.counts ?? reach.counts;
        return decideFixed(ctx, passes, "too_few_dealers", passTooFewText(counts), {
          ...ask,
          reach: { ...reach, counts },
        });
      }
      return offered.refused === "has_live_pass" ? alreadyLive(undefined) : PASS_EARLIER_UNCHECKED;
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
            note: "Code has texted the buyer how refunds of the Buying Pass work. Do not repeat the rule or put it in your own words. If the buyer's message held a bank account, routing or card number, still tell them, in one sentence, not to send such numbers by text.",
          }
        : passTextNotSent(status);
    },
  };

  const sendDealerPlan: ToolDef<Record<string, never>> = {
    name: "send_dealer_plan",
    description:
      "Text the buyer the plan of first emails to dealers for their Buying Pass, in words code writes: which dealers will be emailed, each about the car it has, the first email word for word, and the one link that approves it. Use when buyer_pass says the plan is waiting for the buyer's approval with no link live, or the plan is not made yet, and the buyer wants dealers emailed or asks to see the emails or for the link again. Code chooses the dealers; the list cannot be changed. Nothing goes to a dealer until the buyer taps the link.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    // The plan is code's words, and its link the buyer's next step: the run adds nothing after it.
    endsRun: true,
    async run(ctx) {
      const passes = ctx.passes;
      if (!passes) {
        return PLAN_NO_LIVE_PASS;
      }
      const plans = passes.plans;
      if (!plans) {
        return PLAN_UNCHECKED;
      }
      if (!kit.mayText(ctx)) {
        return NO_MORE_TEXTS;
      }
      const customerId = ctx.scope.customerId;
      const linkable = await ctx.scope.run((tx) => threadHasOurText(tx, ctx.conversationId));
      if (!linkable) {
        return LINK_REPLY_FIRST;
      }
      await passes.endIfOver(customerId);
      const now = await plans.now(customerId);
      if (now.kind === "no_pass") {
        return PLAN_NO_LIVE_PASS;
      }
      // While an accepted quote locks the pass, no plan is made, sent or released.
      const locked = await acceptedLockOf(ctx);
      if (locked) {
        return locked;
      }
      if (now.kind === "released") {
        return PLAN_APPROVED_ALREADY;
      }
      // The run's claim goes with every write, so a run that was replaced makes no plan and
      // records no text.
      const asked = {
        asked: true,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
        claim: ctx.scope.claim,
      };
      // A plan made less than PASS_APPROVAL_HOURS ago, still waiting for the tap, is sent again
      // with a fresh link; any other is made again from what is true now.
      const fresh =
        now.kind === "waiting" &&
        now.actionWaiting &&
        ctx.clock.now().getTime() - now.madeAt.getTime() < plans.approvalHours * 3_600_000;
      let sent =
        fresh && now.kind === "waiting"
          ? await plans.send(customerId, now.planId, asked)
          : undefined;
      if (sent?.kind !== "recorded") {
        const made = await plans.make(customerId, asked);
        switch (made.kind) {
          case "no_pass":
            return PLAN_NO_LIVE_PASS;
          case "released":
            return PLAN_APPROVED_ALREADY;
          case "accepted":
            return (await acceptedLockOf(ctx)) ?? PLAN_UNCHECKED;
          case "no_search":
            return PLAN_NO_SEARCH;
          case "reach_failed":
            ctx.toolErrors.push(
              "send_dealer_plan: the dealers of the buyer's search could not be checked",
            );
            return PLAN_UNCHECKED;
          case "none": {
            if (!made.text) {
              return PLAN_UNCHECKED;
            }
            if (made.earlier && made.text.status !== "approved") {
              return PLAN_NONE_TOLD_BEFORE;
            }
            const status = await kit.dispatchText(ctx, made.text);
            return reportFixed(
              status,
              "that no dealer with a car matching their search can be emailed right now, and that no dealer has been contacted",
            );
          }
          case "made":
            sent = await plans.send(customerId, made.planId, asked);
        }
      }
      if (sent?.kind !== "recorded") {
        return PLAN_UNCHECKED;
      }
      ctx.approvalsAsked += 1;
      const status = await kit.dispatchText(ctx, sent.text);
      return status === "sent" || status === "already_sent" ? PLAN_SENT : passTextNotSent(status);
    },
  };

  const showQuotes: ToolDef<{ thread?: string | undefined }> = {
    name: "show_quotes",
    description:
      "Text the buyer the written out-the-door quotes dealers sent for their Buying Pass, in words code writes from the stored quotes: one dealer's quote, or every current quote side by side. Use when the buyer asks what a dealer quoted, for the prices, or to compare the quotes. Never type a figure of a quote yourself.",
    args: z.strictObject({
      thread: z
        .uuid()
        .optional()
        .describe(
          "One dealer's thread, as its thread id in dealers in buyer_pass. Null for every current quote of the live pass.",
        ),
    }),
    trust: ["customer"],
    label: "plan",
    // The quotes are code's words: the run adds no figure after them.
    endsRun: true,
    async run(ctx, args) {
      if (!kit.mayText(ctx)) {
        return NO_MORE_TEXTS;
      }
      const customerId = ctx.scope.customerId;
      const key = ctx.nextKey("show_quotes");
      const most = ctx.passes?.quotesSideBySideMax ?? 4;
      const found = await ctx.scope.run(async (tx) => {
        const earlier = await ctx.outbox.findByKey(tx, key);
        if (earlier) {
          return { earlier } as const;
        }
        const views = await quotesFor(tx, customerId, args.thread);
        if (views === "not_a_thread") {
          return "not_a_thread" as const;
        }
        if (views.length === 0) {
          return "none" as const;
        }
        const now = ctx.clock.now();
        const body =
          views.length === 1 && views[0]
            ? quoteText(views[0], now)
            : sideBySideText(views, most, now);
        if (!body) {
          return "none" as const;
        }
        return { text: (await kit.recordText(ctx, tx, key, body)).action } as const;
      });
      if (found === "not_a_thread") {
        return SHOW_QUOTES_NOT_A_THREAD;
      }
      if (found === "none") {
        return SHOW_QUOTES_NONE;
      }
      const text = "earlier" in found ? found.earlier : found.text;
      if (!text) {
        return SHOW_QUOTES_NONE;
      }
      const status = await kit.dispatchText(ctx, text);
      return status === "sent" || status === "already_sent" ? QUOTES_SENT : passTextNotSent(status);
    },
  };

  return [startBuyingPass, endBuyingPass, explainPassRefund, sendDealerPlan, showQuotes];
}

/**
 * The current quotes of the buyer's dealer threads, each named from stored rows, read in the
 * buyer's own scope: the one thread named, when it is one of the buyer's dealer threads; with none
 * named, every thread of the buyer's live pass. "not_a_thread" when the thread named is not one of
 * the buyer's dealer threads (row security hides every other buyer's).
 */
async function quotesFor(
  tx: Parameters<Parameters<ToolContext["scope"]["run"]>[0]>[0],
  customerId: string,
  thread: string | undefined,
): Promise<QuoteView[] | "not_a_thread"> {
  const [live] = await tx
    .select({ id: passes.id })
    .from(passes)
    .where(and(eq(passes.customerId, customerId), eq(passes.status, "live")))
    .limit(1);
  const threads = await tx
    .select({ id: dealerThreads.id })
    .from(dealerThreads)
    .where(
      and(
        eq(dealerThreads.customerId, customerId),
        eq(dealerThreads.counterparty, "dealer"),
        thread
          ? eq(dealerThreads.id, thread)
          : live
            ? eq(dealerThreads.passId, live.id)
            : sql`false`,
      ),
    )
    .orderBy(asc(dealerThreads.createdAt), asc(dealerThreads.id));
  if (thread && threads.length === 0) {
    return "not_a_thread";
  }
  const views: QuoteView[] = [];
  for (const row of threads) {
    const quote = currentQuote(await threadQuotes(tx, row.id));
    if (!quote) {
      continue;
    }
    const names = await threadNames(tx, customerId, row.id);
    views.push({ dealer: names.dealer, car: names.car, quote });
  }
  return views;
}
