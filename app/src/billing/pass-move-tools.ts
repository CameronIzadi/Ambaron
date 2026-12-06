// The buyer's own moves in a negotiation (docs/dealers.md, "Negotiation"): ask_dealer,
// answer_dealer and accept_quote, and deal_fell_through. For a run the buyer's own message started
// (trust ["customer"]), and not marked `acts`: none sends anything to a dealer. Each is a choice
// from a fixed list; code writes the email from stored rows (src/dealers/negotiation-wording.ts),
// stores it waiting for the buyer's YES beside its ask (ReplyAsks.create), and texts the buyer that
// email word for word with one fixed question. The email goes only when the buyer replies YES by
// itself (the reply-ask gate). deal_fell_through texts one fixed question, and the same gate takes
// its answer.
//
// Which asks the stored quotes support is code's (supportedAsks): a call for one they do not
// support is refused with the ones they do. No figure is ever an argument: every amount the email
// names is a stored quote's or a stored line's. accept_quote's email is the one that carries the
// buyer's name and phone number, read here from the buyer's card and their phone row: no other
// email, text to a dealer or note does, and nothing logs them.

import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { cleanLabel } from "../core/clean.js";
import { dealerEmails } from "../db/schema/pass.js";
import { customerCards, customerIdentities, listings } from "../db/schema.js";
import { lockOf } from "../dealers/acceptances.js";
import { checkedQuote, movesOfThread } from "../dealers/moves.js";
import {
  ACCEPT_NAME_MOST,
  ACCEPT_WORDS,
  DEALER_ASK_MOVES,
  type DealerAskMove,
  type NegotiationEmail,
  negotiationEmailText,
  PAYMENT_ANSWERS,
  PROGRAM_ANSWERS,
  TRADE_IN_ANSWERS,
} from "../dealers/negotiation-wording.js";
import { threadNames } from "../dealers/news.js";
import { vinsIn } from "../dealers/quote-store.js";
import { REPLY_ASK_REFUSED, type ReplyAskResult } from "../dealers/reply-asks.js";

/** What the model is told when no more texts may go in the run. */
const NO_MORE_TEXTS: ToolOutput = {
  ok: false,
  error: "no more texts can go to the buyer in this run. Stop here.",
};

/** What the model is told when nothing can be written to dealers from here. */
export const MOVE_CHANNEL_OFF: ToolOutput = {
  ok: false,
  error:
    "no email can be written to a dealer right now, so nothing was sent. Tell the buyer you can't send that to the dealer just now, and never say it was sent, passed on or agreed.",
};

/** What the model is told when the thread named is not one the buyer may write to now. */
export const MOVE_NOT_A_THREAD: ToolOutput = {
  ok: false,
  error:
    "that is not one of the buyer's open dealer threads of their live Buying Pass, so nothing was sent. Use a thread id from dealers in buyer_pass.",
};

/** What the model is told when answer_dealer was given nothing to answer. */
export const ANSWER_NOTHING_GIVEN: ToolOutput = {
  ok: false,
  error:
    "nothing to answer was given, so nothing was sent. Give payment, trade_in or programs from what the buyer said in their own words.",
};

/** What the model is told when the stored quotes do not support the ask it chose. */
export function askNotSupported(supported: readonly DealerAskMove[]): ToolOutput {
  return {
    ok: false,
    error:
      supported.length === 0
        ? "the dealer's stored quote supports no request yet, so nothing was sent. Tell the buyer, and do not offer one."
        : `the dealer's stored quotes do not support that request, so nothing was sent. The ones they support: ${supported.join(", ")}. Offer only those.`,
  };
}

/** What a refusal of ReplyAsks.create tells the model, in fixed words. */
export function askRefused(result: Extract<ReplyAskResult, { status: "refused" }>): ToolOutput {
  if (result.reason === "otherWaiting") {
    return {
      ok: false,
      error: `a question about ${result.dealer ?? "another dealer"} is waiting for the buyer's YES or NO, so nothing was sent. Tell the buyer to answer that one first, with YES or NO by itself.`,
    };
  }
  return {
    ok: false,
    error: `${REPLY_ASK_REFUSED[result.reason]}, so nothing was sent. Tell the buyer briefly, and never say it was sent, passed on or agreed.`,
  };
}

/** What the model is told once the question with the email went out. */
const ASK_SENT: ToolOutput = {
  ok: true,
  status: "sent",
  note: "Code has texted the buyer the email word for word and asked them to reply YES or NO. Nothing has gone to the dealer: it goes only if they reply YES by itself. Do not repeat the email or say it was sent.",
};

function reportAsk(status: Awaited<ReturnType<ToolKit["dispatchText"]>>): ToolOutput {
  switch (status) {
    case "sent":
    case "already_sent":
      return ASK_SENT;
    case "in_progress":
      return {
        ok: true,
        status: "in_progress",
        note: "Code's text with the email is going out. Do not repeat it or say it was sent.",
      };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "Code's text with the email could not be confirmed. Do not send it again or say what it says.",
      };
    default:
      return {
        ok: false,
        status: "not_sent",
        note: "Code's text with the email did not go out. Tell the buyer briefly that you could not show it just now, and never say anything was sent to the dealer.",
      };
  }
}

/** The email a move writes and every stored quote it names, or what the model is told instead. */
type Chosen =
  | { kind: "written"; email: NegotiationEmail; quoteIds: string[] }
  | { kind: "refused"; output: ToolOutput };

const refused = (output: ToolOutput): Chosen => ({ kind: "refused", output });

export function passMoveTools(kit: ToolKit): ToolDef<never>[] {
  /** The shared steps of both tools once the email's words are chosen. */
  const ask = async (
    ctx: Parameters<ToolDef<unknown>["run"]>[0],
    input: {
      threadId: string;
      kind: "counter" | "answer";
      /** For a counter: the buyer's move, kept on the email (askMove) for the offer line. */
      move?: DealerAskMove | undefined;
      write: (moves: NonNullable<Awaited<ReturnType<typeof movesOfThread>>>, car: string) => Chosen;
      label: string;
    },
  ): Promise<ToolOutput> => {
    if (!kit.mayText(ctx)) {
      return NO_MORE_TEXTS;
    }
    const asks = ctx.passes?.replyAsks;
    if (!asks) {
      return MOVE_CHANNEL_OFF;
    }
    const customerId = ctx.scope.customerId;
    const chosen = await ctx.scope.run(async (tx): Promise<Chosen> => {
      const moves = await movesOfThread(tx, customerId, input.threadId);
      if (!moves?.thread.passId || moves.thread.status !== "open") {
        return refused(MOVE_NOT_A_THREAD);
      }
      const names = await threadNames(tx, customerId, moves.thread.id);
      return input.write(moves, names.car ?? "");
    });
    if (chosen.kind === "refused") {
      return chosen.output;
    }
    const result = await asks.create({
      customerId,
      claim: ctx.scope.claim,
      runId: ctx.runId,
      threadId: input.threadId,
      kind: input.kind,
      move: input.move,
      emailKey: ctx.nextKey(`${input.label}_email`),
      text: negotiationEmailText(chosen.email),
      quoteIds: chosen.quoteIds,
      question: {
        by: "reply",
        key: ctx.nextKey(input.label),
        conversationId: ctx.conversationId,
      },
    });
    if (result.status === "refused") {
      return askRefused(result);
    }
    if (!result.question) {
      return MOVE_CHANNEL_OFF;
    }
    return reportAsk(await kit.dispatchText(ctx, result.question));
  };

  const askDealer: ToolDef<{ thread: string; ask: DealerAskMove }> = {
    name: "ask_dealer",
    description:
      "Ask one dealer, by email, for one of four things, in words code writes from the stored quotes: beat_best_quote (beat the lowest written out-the-door price another dealer of the pass sent, by its amount and never the other dealer's name), remove_add_ons (take off the add-ons their quote lists), lower_dealer_fee (lower their dealer fee), best_price (whether this is their best out-the-door price). Use only when the buyer asks for one of these, or says yes to the one code offered, and only one listed in can_ask for that dealer in buyer_pass. Code texts the buyer the email word for word and it goes only if they reply YES by itself.",
    args: z.strictObject({
      thread: z.uuid().describe("The dealer's thread, as its thread id in dealers in buyer_pass."),
      ask: z.enum(DEALER_ASK_MOVES).describe("Which request, one of can_ask for that dealer."),
    }),
    trust: ["customer"],
    label: "plan",
    // Code's question is the buyer's next step: a text of the run's after it would come between
    // the question and the YES, and the YES would then approve nothing.
    endsRun: true,
    run: (ctx, args) =>
      ask(ctx, {
        threadId: args.thread,
        kind: "counter",
        move: args.ask,
        label: "ask_dealer",
        write: (moves, car) => {
          const support = moves.support;
          const current = moves.current;
          if (current && !checkedQuote(current)) {
            return refused(QUOTE_NOT_CHECKED);
          }
          if (!support.asks.includes(args.ask) || !current) {
            return refused(askNotSupported(support.asks));
          }
          switch (args.ask) {
            case "beat_best_quote":
              return support.beat
                ? {
                    kind: "written",
                    email: { kind: args.ask, car, otherTotalCents: support.beat.totalCents },
                    quoteIds: [current.id, support.beat.quoteId],
                  }
                : refused(askNotSupported(support.asks));
            case "remove_add_ons":
              return {
                kind: "written",
                email: { kind: args.ask, car, addOns: support.addOns },
                quoteIds: [current.id],
              };
            case "lower_dealer_fee":
              return {
                kind: "written",
                email: { kind: args.ask, car, fees: support.fees },
                quoteIds: [current.id],
              };
            case "best_price":
              return { kind: "written", email: { kind: args.ask, car }, quoteIds: [current.id] };
          }
        },
      }),
  };

  const answerDealer: ToolDef<{
    thread: string;
    payment?: (typeof PAYMENT_ANSWERS)[number] | undefined;
    trade_in?: (typeof TRADE_IN_ANSWERS)[number] | undefined;
    programs?: (typeof PROGRAM_ANSWERS)[number][] | undefined;
  }> = {
    name: "answer_dealer",
    description:
      "Answer a dealer's question about the buyer, by email, in words code writes: how they plan to pay, whether they have a trade-in (yes or no; its details stay between buyer and dealer), and programs they may qualify for. Use only with what the buyer said in their own words in this conversation; give at least one, and leave out what they did not say. Code texts the buyer the email word for word and it goes only if they reply YES by itself. Never for their name, phone, email, address or budget: those are never sent.",
    args: z.strictObject({
      thread: z.uuid().describe("The dealer's thread, as its thread id in dealers in buyer_pass."),
      payment: z
        .enum(PAYMENT_ANSWERS)
        .optional()
        .describe("How the buyer plans to pay, in their own words. Null when they did not say."),
      trade_in: z
        .enum(TRADE_IN_ANSWERS)
        .optional()
        .describe("Whether the buyer has a trade-in. Null when they did not say."),
      programs: z
        .array(z.enum(PROGRAM_ANSWERS))
        .max(PROGRAM_ANSWERS.length)
        .optional()
        .describe("Programs the buyer said they may qualify for. Null when they named none."),
    }),
    trust: ["customer"],
    label: "plan",
    endsRun: true,
    run: (ctx, args) =>
      args.payment === undefined &&
      args.trade_in === undefined &&
      (args.programs ?? []).length === 0
        ? Promise.resolve(ANSWER_NOTHING_GIVEN)
        : ask(ctx, {
            threadId: args.thread,
            kind: "answer",
            label: "answer_dealer",
            write: (_moves, car) => ({
              kind: "written",
              email: {
                kind: "answer",
                car,
                payment: args.payment,
                tradeIn: args.trade_in,
                programs: args.programs,
              },
              quoteIds: [],
            }),
          }),
  };

  const acceptQuote: ToolDef<{ thread: string }> = {
    name: "accept_quote",
    description:
      "Accept one dealer's current written quote for the buyer, by email in words code writes: the price as quoted, the buyer's name and phone number so the dealer can contact them, and that it is not a signed contract. Use only when the buyer says in their own words that they accept a named dealer's quote. Code texts the buyer the email word for word and it goes only if they reply YES by itself. After it, no new dealer is contacted for them.",
    args: z.strictObject({
      thread: z.uuid().describe("The dealer's thread, as its thread id in dealers in buyer_pass."),
    }),
    trust: ["customer"],
    label: "plan",
    // Code's question is the buyer's next step, as for ask_dealer.
    endsRun: true,
    async run(ctx, args) {
      if (!kit.mayText(ctx)) {
        return NO_MORE_TEXTS;
      }
      const asks = ctx.passes?.replyAsks;
      if (!asks) {
        return MOVE_CHANNEL_OFF;
      }
      const customerId = ctx.scope.customerId;
      const chosen = await ctx.scope.run(async (tx): Promise<Accepting> => {
        const moves = await movesOfThread(tx, customerId, args.thread);
        if (!moves?.thread.passId || moves.thread.status !== "open") {
          return { kind: "refused", output: MOVE_NOT_A_THREAD };
        }
        // A row, or an acceptance email the buyer said YES to that is on its way, locks it.
        const lock = await lockOf(tx, customerId, moves.thread.passId);
        if (lock) {
          return {
            kind: "refused",
            output: acceptedAlready(
              (await threadNames(tx, customerId, lock.threadId)).dealer,
              lock.ordinal === 1,
            ),
          };
        }
        const quote = moves.current;
        if (!quote || quote.statedTotalCents === null) {
          return { kind: "refused", output: ACCEPT_NO_QUOTE };
        }
        if (!checkedQuote(quote)) {
          return { kind: "refused", output: QUOTE_NOT_CHECKED };
        }
        const [source] = await tx
          .select({ at: dealerEmails.createdAt, text: dealerEmails.text })
          .from(dealerEmails)
          .where(and(eq(dealerEmails.id, quote.emailId), eq(dealerEmails.customerId, customerId)))
          .limit(1);
        // A thread is about one car: its first email asked by stock number and VIN, and the
        // acceptance itself states the car and VIN. A quote code matched to another stored car is
        // refused. One with no car is taken as the thread's only when its email's own words, the
        // text the store matched the car from, hold no VIN at all: a VIN there named a car code
        // could not match to the thread's (another dealer car, one not stored, or several).
        if (quote.listingId !== null && quote.listingId !== moves.thread.listingId) {
          return { kind: "refused", output: ACCEPT_OTHER_CAR };
        }
        if (quote.listingId === null && source && vinsIn(source.text).size > 0) {
          return { kind: "refused", output: ACCEPT_OTHER_CAR };
        }
        const [card] = await tx
          .select({ data: customerCards.data })
          .from(customerCards)
          .where(eq(customerCards.customerId, customerId))
          .limit(1);
        const name = cleanLabel(card?.data.name, ACCEPT_NAME_MOST);
        if (name === "") {
          return { kind: "refused", output: ACCEPT_NO_NAME };
        }
        const [phone] = await tx
          .select({ value: customerIdentities.value })
          .from(customerIdentities)
          .where(
            and(
              eq(customerIdentities.customerId, customerId),
              eq(customerIdentities.kind, "phone"),
            ),
          )
          .orderBy(asc(customerIdentities.createdAt))
          .limit(1);
        const [car] = moves.thread.listingId
          ? await tx
              .select({ vin: listings.vin })
              .from(listings)
              .where(
                and(eq(listings.id, moves.thread.listingId), eq(listings.customerId, customerId)),
              )
              .limit(1)
          : [];
        const names = await threadNames(tx, customerId, moves.thread.id);
        if (!phone || !car?.vin || !source || !names.car) {
          return { kind: "refused", output: ACCEPT_NO_QUOTE };
        }
        return {
          kind: "written",
          quoteId: quote.id,
          dealer: names.dealer,
          email: {
            kind: "accept",
            car: names.car,
            vin: car.vin,
            totalCents: quote.statedTotalCents,
            quotedAt: source.at,
            name,
            phone: phone.value,
          },
        };
      });
      if (chosen.kind === "refused") {
        return chosen.output;
      }
      const result = await asks.create({
        customerId,
        claim: ctx.scope.claim,
        runId: ctx.runId,
        threadId: args.thread,
        kind: "accept",
        emailKey: ctx.nextKey("accept_quote_email"),
        text: negotiationEmailText(chosen.email),
        quoteIds: [chosen.quoteId],
        question: {
          by: "reply",
          key: ctx.nextKey("accept_quote"),
          conversationId: ctx.conversationId,
          closing: ACCEPT_WORDS.closing(chosen.dealer),
        },
      });
      if (result.status === "refused") {
        return askRefused(result);
      }
      if (!result.question) {
        return MOVE_CHANNEL_OFF;
      }
      return reportAsk(await kit.dispatchText(ctx, result.question));
    },
  };

  const dealFellThrough: ToolDef<Record<string, never>> = {
    name: "deal_fell_through",
    description:
      "Text the buyer one fixed question whether the deal with the dealer whose quote they accepted fell through, which they answer YES or NO. Use only when the buyer says in their own words that that deal fell through, was cancelled or is off. Their YES reopens the Buying Pass to other dealers, once for a pass.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "plan",
    // The question must be the buyer's latest text from Ambaron for their YES to count.
    endsRun: true,
    async run(ctx) {
      if (!kit.mayText(ctx)) {
        return NO_MORE_TEXTS;
      }
      const asks = ctx.passes?.replyAsks;
      if (!asks) {
        return MOVE_CHANNEL_OFF;
      }
      const asked = await asks.askFellThrough({
        customerId: ctx.scope.customerId,
        claim: ctx.scope.claim,
        runId: ctx.runId,
        key: ctx.nextKey("deal_fell_through"),
        conversationId: ctx.conversationId,
      });
      if (asked.status === "refused") {
        return asked.reason === "none" ? FELL_NONE_ACCEPTED : FELL_REOPENED_ONCE;
      }
      const status = await kit.dispatchText(ctx, asked.question);
      return status === "sent" || status === "already_sent" ? FELL_ASKED : reportAsk(status);
    },
  };

  return [askDealer, answerDealer, acceptQuote, dealFellThrough] as ToolDef<never>[];
}

/** What accept_quote writes from, or what the model is told instead. */
type Accepting =
  | { kind: "written"; quoteId: string; dealer: string; email: NegotiationEmail }
  | { kind: "refused"; output: ToolOutput };

/** What the model is told when the thread has no current written quote with a total to accept. */
export const ACCEPT_NO_QUOTE: ToolOutput = {
  ok: false,
  error:
    "that dealer has no written out-the-door quote with a total that code can accept for the car, so nothing was sent. Tell the buyer, and never say a quote was accepted.",
};

/**
 * What the model is told when the dealer's current quote was not checked against the dealer's own
 * email (not every amount found there): it supports no request and cannot be accepted.
 */
export const QUOTE_NOT_CHECKED: ToolOutput = {
  ok: false,
  error:
    "code could not find every amount of that dealer's quote in the dealer's own email, so it makes no request or acceptance on it and nothing was sent. Tell the buyer, and do not offer one.",
};

/**
 * What the model is told when the dealer's current quote names another car, or a VIN code could
 * not match to the thread's car.
 */
export const ACCEPT_OTHER_CAR: ToolOutput = {
  ok: false,
  error:
    "that dealer's current quote names a different car from the one the buyer's thread with them is about, or a VIN code could not match to it, so nothing was sent. Tell the buyer, and never say a quote was accepted.",
};

/** What the model is told when the buyer's card has no name to give the dealer. */
export const ACCEPT_NO_NAME: ToolOutput = {
  ok: false,
  error:
    "the dealer needs the buyer's name, and buyer_card has none, so nothing was sent. Ask the buyer what name to give the dealer, save it with update_card, field name, and then call accept_quote again.",
};

/** What the model is told when the pass already has an acceptance that locks it. */
export function acceptedAlready(dealer: string, reopenable: boolean): ToolOutput {
  return {
    ok: false,
    error: reopenable
      ? `the buyer already accepted ${dealer}'s quote, so nothing was sent. Tell the buyer; if that deal fell through, they should say so.`
      : `the buyer already accepted ${dealer}'s quote after their Buying Pass was reopened once, so nothing was sent and no other quote can be accepted with it. Tell the buyer.`,
  };
}

/** What deal_fell_through tells the model when no accepted quote locks the pass. */
export const FELL_NONE_ACCEPTED: ToolOutput = {
  ok: false,
  error:
    "the buyer has no accepted quote on a live Buying Pass, so nothing was sent. Answer from buyer_pass.",
};

/** What deal_fell_through tells the model when the pass was already reopened once. */
export const FELL_REOPENED_ONCE: ToolOutput = {
  ok: false,
  error:
    "the buyer's Buying Pass was already reopened once after an accepted quote, and it cannot be reopened again, so nothing was sent. Tell the buyer briefly.",
};

/** What deal_fell_through tells the model once its question went out. */
const FELL_ASKED: ToolOutput = {
  ok: true,
  status: "sent",
  note: "Code has texted the buyer whether the deal fell through, to reply YES or NO. Nothing has changed yet: do not say the pass was reopened, and do not repeat the question.",
};
