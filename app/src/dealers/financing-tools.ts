// The tools of the financing comparison (docs/pass.md, "The financing comparison"). A tool added
// here is registered by this list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md,
// "New tool": this folder imports only types from src/agent/tools.ts.
//
// save_financing_offer and compare_financing are for a run the buyer's own text started, while
// the buyer's Buying Pass is live; record_dealer_financing is for a run a dealer's email started,
// which nothing starts yet. None of them is marked `acts`: they store an offer or text the buyer,
// and reach no lender and no dealer. Every figure arrives as text and code reads it with the
// strict readers (src/dealers/financing-terms.ts, parseQuoteAmount for money); the store finds
// each in the words it was taken from; and compare_financing texts one comparison code writes from
// stored rows (src/dealers/financing-wording.ts). No argument takes a credit score, an income or
// anything about the buyer but the offer itself, and no tool asks for one.
//
// This is arithmetic on figures the buyer or the dealer gave, never advice: the model is told
// what code did in fixed words and codes, and is handed no figure it could restate.

import { z } from "zod";
import type { ActionRow } from "../actions/outbox.js";
import type { TextStatus, ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { namesCreditDetail } from "../core/credit-details.js";
import { idempotencyKey } from "../core/ids.js";
import { lockCustomer } from "../db/queries.js";
import { passLiveNow } from "./financing-pass.js";
import {
  currentOffers,
  type FinancingRecorder,
  latestPassingQuote,
  type SaveAnswer,
} from "./financing-store.js";
import {
  isLenderName,
  type OfferFigures,
  parseCount,
  parseRate,
  statesDownPayment,
  type TermUnit,
  termMonths,
} from "./financing-terms.js";
import { type ComparisonBasis, comparisonText } from "./financing-wording.js";
import { parseQuoteAmount } from "./quote-amount.js";

export type { FinancingRecorder };

const refused = (error: string): ToolOutput => ({ ok: false, error });

/**
 * What the model is told when a buyer's words of a credit application reach the tool: the fixed
 * reason the brief gave. The tool has no place for a credit score or an income; this answers the
 * one way one could be pushed into it, inside the lender's name.
 */
export const CREDIT_DETAILS_NOT_KEPT = refused(
  "Ambaron does not need or keep a credit score or income; the lender's own written rate is what is compared. Nothing was saved. Do not ask the buyer for them, and do not repeat them.",
);

const NOT_HERE = refused(
  "the financing comparison cannot be used in this run. Nothing was done. Do not try again here.",
);

/** For a buyer with no live Buying Pass: answered in the model's own words, and nothing sold. */
export const NO_LIVE_PASS = refused(
  "the financing comparison is part of the Buying Pass, and the buyer has no live Buying Pass, so nothing was done. Tell the buyer in your own words; do not offer anything for sale, and do not work out or compare what loans cost yourself.",
);

const NO_TEXTS_LEFT = refused("no more texts can go to the buyer in this run. Stop here.");

const UNREADABLE = {
  rate: refused(
    'the rate could not be read. Copy it exactly as written, such as "6.49%": digits, a point and up to three decimals, an optional percent sign. Nothing was saved.',
  ),
  term: refused(
    'the term could not be read. Give the number exactly as written, such as "60" or "5", and say whether it was months or years. Nothing was saved.',
  ),
  amount: refused(
    'the amount financed could not be read. Copy it exactly as written, such as "$28,500", or give null when none was given. Nothing was saved.',
  ),
  monthly: refused(
    'the monthly payment could not be read. Copy it exactly as written, such as "$557.50", or give null when none was given. Nothing was saved.',
  ),
};

/** Fixed words for each refusal of the store. */
const STORE_REFUSALS: Record<
  Exclude<SaveAnswer["status"], "saved" | "already_saved">,
  ToolOutput
> = {
  not_a_term: refused("a loan's length is compared only from 12 to 96 months. Nothing was saved."),
  no_live_pass: NO_LIVE_PASS,
  no_lender: refused(
    "the lender's name is empty. Give it as the buyer wrote it. Nothing was saved.",
  ),
  not_in_buyer_words: refused(
    "that offer is not stated in one of the buyer's own latest messages as you gave it, so nothing was saved. An offer is taken only when one message states it in one place: the lender's name, the rate with a percent sign or APR, the length with months or years, and any amount or monthly payment with a dollar sign and words that say which it is. Do not work out or correct a figure yourself. If the buyer gave several offers together or one offer across messages, ask them to send that one offer in a message of its own.",
  ),
  not_in_email: refused(
    "those terms are not stated in one place in the email's own words as you gave them, so nothing was saved. Copy each figure exactly as the dealer wrote it, or name the attachment the terms are in.",
  ),
  too_many: refused(
    "the buyer already has as many loan offers saved as can be compared, so nothing was saved. A corrected offer from the same lender for the same length still replaces the earlier one.",
  ),
  no_thread: refused(
    "this run has no dealer's email of its own, so no terms can be recorded in it. Nothing was saved.",
  ),
  not_this_thread: refused(
    "that is not an email the dealer sent in this run's thread. Use the id of one of this thread's inbound emails. Nothing was saved.",
  ),
  not_dealership: refused(
    "that email is not the dealership's own: it came from another domain, or its sender could not be authenticated. No terms are taken from it. Nothing was saved.",
  ),
  no_such_attachment: refused(
    "that email lists no attachment with that number. Give the attachment's number in the email's list, 1 for the first, or null when the terms are in the email's own words. Nothing was saved.",
  ),
  no_dealer_name: refused(
    "no written quote of this thread names the dealer's car yet, so the terms have no dealer's name to go under. Record the dealer's quote first. Nothing was saved.",
  ),
};

/**
 * What the model is told of a lender's name with a digit or another mark in it: the one free-text
 * field of an offer is held to letters, so no score, date, income or identity number rides in on
 * it.
 */
export const LENDER_NOT_A_NAME = refused(
  "a lender's name is kept only as letters, spaces and & . ' -, with no digit, so nothing was saved. Give the lender's name as the buyer wrote it, with any number in it written in words, and put nothing else in it.",
);

/** The text arguments of an offer, read into figures, or the fixed refusal for the first that fails. */
function readFigures(args: {
  rate: string;
  term: string;
  term_unit: TermUnit;
  amount?: string | undefined;
  monthly_payment?: string | undefined;
}): { figures: OfferFigures } | { refused: ToolOutput } {
  const aprThousandths = parseRate(args.rate);
  if (aprThousandths === undefined) {
    return { refused: UNREADABLE.rate };
  }
  const termCount = parseCount(args.term);
  if (termCount === undefined) {
    return { refused: UNREADABLE.term };
  }
  const months = termMonths(termCount, args.term_unit);
  if (months === undefined) {
    return { refused: STORE_REFUSALS.not_a_term };
  }
  const money = (
    text: string | undefined,
    fault: ToolOutput,
  ): { cents: number | null } | { fault: ToolOutput } => {
    if (text === undefined) {
      return { cents: null };
    }
    const cents = parseQuoteAmount(text);
    return cents === undefined || cents <= 0 ? { fault } : { cents };
  };
  const amount = money(args.amount, UNREADABLE.amount);
  if ("fault" in amount) {
    return { refused: amount.fault };
  }
  const monthly = money(args.monthly_payment, UNREADABLE.monthly);
  if ("fault" in monthly) {
    return { refused: monthly.fault };
  }
  return {
    figures: {
      aprThousandths,
      months,
      amountCents: amount.cents,
      monthlyCents: monthly.cents,
    },
  };
}

/** What the model is told of a store's answer: fixed words and codes, and no figure. */
function savedAnswer(answer: SaveAnswer, who: "buyer" | "dealer"): ToolOutput {
  if (answer.status !== "saved" && answer.status !== "already_saved") {
    return STORE_REFUSALS[answer.status];
  }
  const { offer } = answer;
  return {
    ok: true,
    status: answer.status,
    source_check: offer.sourceCheck,
    payment_check: offer.paymentCheck,
    replaced_earlier: answer.status === "saved" && answer.withdrew !== null,
    note: [
      answer.status === "already_saved"
        ? "This offer was already saved with these figures; nothing was saved again."
        : answer.withdrew !== null
          ? "Code saved this offer in place of the earlier one from the same lender for the same length."
          : "Code saved this offer.",
      who === "buyer"
        ? "Do not restate or correct its figures. When the buyer asks how their offers compare, call compare_financing."
        : "Nothing was sent to the buyer or the dealer.",
    ].join(" "),
  };
}

/** The key of the comparison's text in one event, the same for every call and try of it. */
export function comparisonKey(eventId: string): string {
  return idempotencyKey("compare_financing", eventId);
}

const ALREADY_TEXTED: ToolOutput = {
  status: "already_texted",
  note: "Code has already texted the buyer the comparison in this turn. Do not repeat it or any figure of it, and do not call compare_financing again now.",
};

function reported(status: TextStatus, sent: ToolOutput): ToolOutput {
  switch (status) {
    case "sent":
    case "already_sent":
      return { ok: true, status: "texted", ...sent };
    case "in_progress":
      return { ok: true, status: "in_progress", note: "The text is going out. Do not repeat it." };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "The text could not be confirmed. The buyer may or may not have it. Do not send it again.",
      };
    default:
      return { ok: false, status: "not_sent", note: "The text did not go out." };
  }
}

async function alreadyTexted(ctx: ToolContext, kit: ToolKit, earlier: ActionRow) {
  if (earlier.status === "sent") {
    return { ok: true, ...ALREADY_TEXTED };
  }
  if (!kit.mayText(ctx)) {
    return NO_TEXTS_LEFT;
  }
  // A comparison an earlier try recorded and did not send goes out only while the pass is still
  // live, asked under the buyer's lock with the database's clock read after it.
  const live = await ctx.scope.run(async (tx) => {
    await lockCustomer(tx, ctx.scope.customerId);
    return passLiveNow(tx, ctx.scope.customerId, ctx.planSettings);
  });
  if (!live) {
    return NO_LIVE_PASS;
  }
  return reported(await kit.dispatchText(ctx, earlier), ALREADY_TEXTED);
}

const NO_OFFERS = refused(
  "the buyer has no loan offers saved, so there is nothing to compare and nothing was sent. When the buyer tells you of an offer they have, with its rate and length, save it with save_financing_offer first.",
);
const NO_AMOUNT = refused(
  "there is no amount to compare the offers on: no dealer's written quote that adds up, and no amount in the buyer's own offers. Nothing was sent. Ask the buyer how much they would finance, and save their offer with that amount.",
);
const DOWN_UNREADABLE = refused(
  'the down payment could not be read. Copy it exactly as the buyer wrote it, such as "$3,000", or give null. Nothing was sent.',
);
const DOWN_NOT_IN_WORDS = refused(
  "the buyer's own latest messages do not state that amount as a down payment (with a dollar sign and the word down beside it), so nothing was sent. Give only a down payment the buyer wrote as one, exactly as they wrote it, or null.",
);
const DOWN_TOO_LARGE = refused(
  "that down payment is not less than the written quote's total, so there is nothing to finance. Nothing was sent.",
);

type SaveArgs = {
  lender: string;
  rate: string;
  term: string;
  term_unit: TermUnit;
  amount?: string | undefined;
  monthly_payment?: string | undefined;
};
type DealerArgs = Omit<SaveArgs, "lender"> & { email_id: string; attachment?: number | undefined };
type CompareArgs = { down_payment?: string | undefined };

/** The figures' arguments, shared by the buyer's tool and the dealer's. */
const FIGURE_ARGS = (whose: "buyer" | "dealer") => {
  const as = whose === "buyer" ? "the buyer wrote it" : "the dealer wrote it";
  return {
    rate: z
      .string()
      .max(20)
      .describe(`The annual percentage rate exactly as ${as}, such as "6.49%".`),
    term: z
      .string()
      .max(10)
      .describe(`The loan's length as a number exactly as ${as}, such as "60" or "5".`),
    term_unit: z
      .enum(["months", "years"])
      .describe("months when the length was given in months, years when it was given in years."),
    amount: z
      .string()
      .max(40)
      .optional()
      .describe(
        `The amount financed exactly as ${as}, such as "$28,500". Null when none was given.`,
      ),
    monthly_payment: z
      .string()
      .max(40)
      .optional()
      .describe(
        `The monthly payment exactly as ${as}, such as "$557.50". Null when none was given.`,
      ),
  };
};

/** The most attachments one stored email lists that terms may name. */
const ATTACHMENT_NUMBER_MAX = 50;

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function financingTools(kit: ToolKit): ToolDef<any>[] {
  const saveOffer: ToolDef<SaveArgs> = {
    name: "save_financing_offer",
    description:
      "Save a loan offer the buyer already has, as they stated it: the lender, the rate and the length, and the amount and monthly payment when they gave them, each copied exactly as the buyer wrote it. Code reads every figure and saves the offer only when it finds it stated in the buyer's own message. Write any number in a lender's name in words. It takes nothing about the buyer: no credit score, income or anything a loan application asks. It contacts no lender and sends nothing.",
    args: z.strictObject({
      lender: z
        .string()
        .max(200)
        .describe("The lender's name as the buyer gave it, such as a bank or a credit union."),
      ...FIGURE_ARGS("buyer"),
    }),
    trust: ["customer"],
    label: "shopping",
    async run(ctx, args) {
      const financing = ctx.financing;
      const claim = ctx.scope.claim;
      if (!financing || !claim || ctx.trust !== "customer") {
        return NOT_HERE;
      }
      // The lender's name is the one free-text field: what a credit application asks is refused
      // by the one list of it, and anything but a name by its letters, before anything is stored.
      if (namesCreditDetail(args.lender)) {
        return CREDIT_DETAILS_NOT_KEPT;
      }
      if (!isLenderName(args.lender)) {
        return LENDER_NOT_A_NAME;
      }
      const read = readFigures(args);
      if ("refused" in read) {
        return read.refused;
      }
      const answer = await financing.saveBuyerOffer({
        customerId: ctx.scope.customerId,
        claim,
        conversationId: ctx.conversationId,
        lender: args.lender,
        figures: read.figures,
      });
      return savedAnswer(answer, "buyer");
    },
  };

  const recordDealerFinancing: ToolDef<DealerArgs> = {
    name: "record_dealer_financing",
    description:
      "Record the financing terms a dealer wrote in one of this thread's emails: the rate and the length, and the amount and monthly payment when it gave them, each copied exactly as the dealer wrote them. Code reads every figure, holds them to the email's own words, and saves them under the dealer's name. It sends nothing to anyone.",
    args: z.strictObject({
      email_id: z
        .uuid()
        .describe("The stored email from the dealer that holds the terms, in this run's thread."),
      attachment: z
        .number()
        .int()
        .min(1)
        .max(ATTACHMENT_NUMBER_MAX)
        .optional()
        .describe(
          "The attachment's number in the email's list of attachments, 1 for the first, when the terms are in an attachment. Null when they are in the email's own words.",
        ),
      ...FIGURE_ARGS("dealer"),
    }),
    trust: ["dealer"],
    label: "shopping",
    async run(ctx, args) {
      const financing = ctx.financing;
      const claim = ctx.scope.claim;
      if (!financing || !claim || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      const read = readFigures(args);
      if ("refused" in read) {
        return read.refused;
      }
      const answer = await financing.recordDealerOffer({
        customerId: ctx.scope.customerId,
        claim,
        emailId: args.email_id,
        attachmentNumber: args.attachment ?? null,
        figures: read.figures,
      });
      return savedAnswer(answer, "dealer");
    },
  };

  const compareFinancing: ToolDef<CompareArgs> = {
    name: "compare_financing",
    description:
      "Text the buyer how the loan offers they have saved compare: what each costs a month and in interest on the same amount, in words code writes. Use it when the buyer asks how their loan offers compare, or which costs less. Code works out every figure, so do not repeat them or add a view of your own.",
    args: z.strictObject({
      down_payment: z
        .string()
        .max(40)
        .optional()
        .describe(
          'The down payment exactly as the buyer wrote it, such as "$3,000", when they have told you one. Null otherwise.',
        ),
    }),
    trust: ["customer"],
    label: "shopping",
    async run(ctx, args) {
      // The comparison reads only stored rows, but is offered only where the store that saves
      // them is connected: without it there can be nothing to compare.
      if (!ctx.financing || ctx.trust !== "customer") {
        return NOT_HERE;
      }
      // One comparison per event: a second call, or a try of the event again, finds the text by
      // this key and sends it if it is unsent.
      const key = comparisonKey(ctx.eventId);
      const earlier = await ctx.scope.run((tx) => ctx.outbox.findByKey(tx, key));
      if (earlier) {
        return alreadyTexted(ctx, kit, earlier);
      }
      if (!kit.mayText(ctx)) {
        return NO_TEXTS_LEFT;
      }
      let downCents: number | null = null;
      if (args.down_payment !== undefined) {
        const read = parseQuoteAmount(args.down_payment);
        if (read === undefined || read < 0) {
          return DOWN_UNREADABLE;
        }
        if (!ctx.buyerWords.some((words) => statesDownPayment(words, read))) {
          return DOWN_NOT_IN_WORDS;
        }
        downCents = read === 0 ? null : read;
      }
      // Under the buyer's lock, as every tool that reads earlier rows before it writes a text.
      const done = await ctx.scope.run(
        async (
          tx,
        ): Promise<
          { action: ActionRow; told: ToolOutput } | { earlier: ActionRow } | { refused: ToolOutput }
        > => {
          await lockCustomer(tx, ctx.scope.customerId);
          const again = await ctx.outbox.findByKey(tx, key);
          if (again) {
            return { earlier: again };
          }
          // The pass is decided here, in the transaction that writes, after its lock.
          if (!(await passLiveNow(tx, ctx.scope.customerId, ctx.planSettings))) {
            return { refused: NO_LIVE_PASS };
          }
          const offers = await currentOffers(tx, ctx.scope.customerId);
          if (offers.length === 0) {
            return { refused: NO_OFFERS };
          }
          let basis: ComparisonBasis;
          const quote = await latestPassingQuote(tx, ctx.scope.customerId);
          const total = quote?.quote.statedTotalCents ?? null;
          if (total !== null) {
            if (downCents !== null && downCents >= total) {
              return { refused: DOWN_TOO_LARGE };
            }
            basis = { kind: "quote", amountCents: total - (downCents ?? 0), downCents };
          } else {
            // No written quote that adds up: the amount of the buyer's own latest offer that
            // states one. A down payment is not taken from it: that amount is already financed.
            const stated = [...offers]
              .reverse()
              .find((offer) => offer.source === "buyer" && offer.amountCents !== null);
            if (!stated?.amountCents) {
              return { refused: NO_AMOUNT };
            }
            basis = { kind: "buyer", amountCents: stated.amountCents };
          }
          const { action } = await kit.recordText(ctx, tx, key, comparisonText(basis, offers));
          const terms = new Set(offers.map((offer) => offer.termMonths));
          return {
            action,
            told: {
              offers: offers.length,
              amount_from: basis.kind === "quote" ? "written_quote" : "buyer_offer",
              down_payment_used: basis.kind === "quote" && basis.downCents !== null,
              ranked: offers.length > terms.size,
              note: "Code has texted the buyer the comparison in fixed words. Do not repeat or work out any figure of it, and do not say which loan to take, that one is good, or what rate the buyer could get.",
            },
          };
        },
      );
      if ("refused" in done) {
        return done.refused;
      }
      if ("earlier" in done) {
        return alreadyTexted(ctx, kit, done.earlier);
      }
      return reported(await kit.dispatchText(ctx, done.action), done.told);
    },
  };

  return [saveOffer, compareFinancing, recordDealerFinancing];
}
