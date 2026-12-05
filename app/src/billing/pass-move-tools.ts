// The buyer's own moves in a negotiation (docs/dealers.md, "Negotiation"): ask_dealer and
// answer_dealer. For a run the buyer's own message started (trust ["customer"]), and not marked
// `acts`: neither sends anything to a dealer. Each is a choice from a fixed list; code writes the
// email from stored rows (src/dealers/negotiation-wording.ts), stores it waiting for the buyer's
// YES beside its ask (ReplyAsks.create), and texts the buyer that email word for word with one
// fixed question. The email goes only when the buyer replies YES by itself (the reply-ask gate).
//
// Which asks the stored quotes support is code's (supportedAsks): a call for one they do not
// support is refused with the ones they do. No figure is ever an argument: every amount the email
// names is a stored quote's or a stored line's.

import { z } from "zod";
import type { ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { movesOfThread, movesOpenFor } from "../dealers/moves.js";
import {
  DEALER_ASK_MOVES,
  type DealerAskMove,
  type NegotiationEmail,
  negotiationEmailText,
  PAYMENT_ANSWERS,
  PROGRAM_ANSWERS,
  TRADE_IN_ANSWERS,
} from "../dealers/negotiation-wording.js";
import { threadNames } from "../dealers/news.js";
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

/** What the model is told when moves are closed for the pass. */
export const MOVES_CLOSED: ToolOutput = {
  ok: false,
  error:
    "the buyer's Buying Pass takes no new request to a dealer right now, so nothing was sent. Tell the buyer, and never say anything was sent.",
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
      if (!(await movesOpenFor(tx, { customerId, passId: moves.thread.passId }))) {
        return refused(MOVES_CLOSED);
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
        label: "ask_dealer",
        write: (moves, car) => {
          const support = moves.support;
          const current = moves.current;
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

  return [askDealer, answerDealer] as ToolDef<never>[];
}
