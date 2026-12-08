// The tools of a run a dealer's email starts (docs/dealers.md, "A dealer's run"), offered to a run
// of trust "dealer" and to no other, beside piece 8's record_quote. A tool added here is registered
// by this list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New tool": this
// folder imports only types from src/agent/tools.ts.
//
// The run chooses and code writes: no word a model types reaches a dealer or the buyer unread. A
// draft's words reach a dealer only after the buyer has read them and said yes.
// - record_dealer_reply records what the run's own email is, once; nothing else may be done first.
// - reply_to_dealer chooses one of code's fixed replies (src/dealers/reply-wording.ts), written
//   from the stored car and the buyer's ZIP code. It acts, so it is marked `acts` and calls
//   mustBeActing itself, and code decides (decideDealerReply in src/agent/policy.ts, through
//   recordDealerEmail, which the owner's side of the run calls: DealerRuns.recordReply), allow or
//   deny and never the buyer's tap in this build. One a run. Whether the reply also asks the
//   dealer once about future requests is code's alone, decided in that same step.
// - draft_reply, for an email none of the fixed replies answers, takes a body in the model's own
//   words with slots for every figure and fact (src/dealers/draft.ts). Code checks it, fills the
//   slots from stored rows and wraps it, and never sends it: it waits for the buyer's YES to the
//   exact words. It is the run's one reply, as reply_to_dealer's is, and it is never the answer
//   to a dealer's no or to a question who Ambaron is, whose fixed replies are the only ones.
// - note_for_buyer chooses a kind of news, and for a question only the buyer can answer a topic;
//   code writes the text (src/dealers/news-wording.ts).
// - record_future_answer passes on the dealer's yes or no to the one question about future
//   requests; code decides whether it counts and which address a yes is for (recordThreadOptIn).
// - finish ends the run with nothing more.
//
// Nothing here speaks of financing, a contract, or pickup or delivery: those wait until after
// launch (Cameron, 2026-11-30), and a dealer's question about one is the buyer's to answer.

import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { passZipOf } from "../billing/pass-florida.js";
import { idempotencyKey } from "../core/ids.js";
import type { DealerEmailClass, DealerNewsKind, DealerNewsTopic } from "../db/schema/pass.js";
import { dealerEmails, dealerNews, dealerThreads } from "../db/schema/pass.js";
import { actions, listings } from "../db/schema.js";
import { carName } from "../listings/wording.js";
import type { DealerRuns, RunClass } from "./dealer-runs.js";
import { RUN_CLASSES } from "./dealer-runs.js";
import {
  checkDraft,
  DRAFT_MAX_CHARS_DEFAULT,
  DRAFT_REFUSALS,
  draftEmailText,
  draftQuoteIds,
  draftSlots,
} from "./draft.js";
import { draftBannedNames, draftFactsOf } from "./draft-facts.js";
import type { DealerNewsDesk } from "./news.js";
import { NEWS_REFUSED } from "./news.js";
import { NEWS_TOPICS } from "./news-wording.js";
import { DEALER_EMAIL_REFUSED } from "./outgoing.js";
import type { DealerOutreach } from "./outreach.js";
import { passes } from "./quote-facts.js";
import { threadQuotes } from "./quote-store.js";
import type { ReplyAskRefusal, ReplyAsks } from "./reply-asks.js";
import {
  DEALER_REPLY_KINDS,
  type DealerReplyKind,
  replyFits,
  replySubject,
} from "./reply-wording.js";

/** What a dealer's run is handed by the runner: its thread and email, and the owner's desks. */
export interface DealerRunState {
  threadId: string;
  emailId: string;
  /** Set once this run recorded a reply to the dealer. */
  replied: boolean;
  /** The email's class once this run recorded it, or found it recorded: null until then. */
  classed: DealerEmailClass | null;
  /** Set once this run called record_future_answer: one answer a run. */
  futureAnswered?: boolean;
  deps: {
    runs: Pick<DealerRuns, "recordClass" | "recordReply" | "recordFutureAnswer">;
    news: Pick<DealerNewsDesk, "record" | "recordAfterRun" | "settle">;
    /** Whether the dealer channel is on (DEALER_EMAIL is not off). */
    channelOn: boolean;
    outreach: DealerOutreach;
    /** DEALER_EMAILS_PER_THREAD_PER_DAY. */
    emailsPerDay: number;
    /**
     * The emails that wait for the buyer's YES, where draft_reply stores a draft (src/dealers/
     * reply-asks.ts). Left out (the dealer channel off), draft_reply stores nothing.
     */
    asks?: Pick<ReplyAsks, "create"> | undefined;
    /** DEALER_DRAFT_MAX_CHARS. Left out, DRAFT_MAX_CHARS_DEFAULT. */
    draftMaxChars?: number | undefined;
  };
}

/** The kinds of news a run may choose. quote_arrived is code's alone. */
const NEWS_KINDS = [
  "asked_to_talk",
  "car_gone",
  "wrong_car",
  "visit_required",
  "quote_in_attachment",
  "needs_buyer",
] as const satisfies readonly Exclude<DealerNewsKind, "quote_arrived">[];

const refused = (error: string): ToolOutput => ({ ok: false, error });

const NOT_HERE = refused("this tool cannot be used in this run. Nothing was done.");
const CLASS_FIRST = refused(
  "record what this email is with record_dealer_reply first. Nothing was done.",
);
const ONE_REPLY = refused(
  "this run has already written to the dealer. One reply a run: nothing more was sent.",
);
const AFTER_NO = refused(
  "this dealer asked not to be written to. Nothing was sent, and nothing will be.",
);
const FIXED_ONLY = refused(
  "an email of this class is answered by code's fixed reply or by none, never by a draft. Nothing was stored.",
);
/**
 * A quote email is never answered with a draft (the lead's decision of 2026-12-05): in a real-model
 * run every first itemised quote drew a draft asking the dealer to confirm the VIN, which texted
 * the buyer a needless question and kept the quote's offer line back.
 */
export const DRAFT_AFTER_QUOTE = refused(
  "this email holds a quote recorded with record_quote, and a quote is never answered with a draft. Reply quote_received when code found it itemised and adding up, ask_again when it did not, or send nothing. Code matches the quote to the car itself: never ask the dealer to confirm a VIN or which car the quote is for. Nothing was stored.",
);
const UNCONFIRMED = refused(
  "a text to the buyer could not be confirmed, so nothing more is started for this email. Nothing was sent.",
);

/** What the model is told when a reply is not sent, in fixed words, by the reason code gave. */
const REPLY_REFUSALS: Record<string, string> = {
  [DEALER_EMAIL_REFUSED.unfit]:
    "that reply does not answer this email, as code reads its class and what the buyer was told. Nothing was sent. Choose another only if it answers the email; otherwise send nothing.",
  [DEALER_EMAIL_REFUSED.closed]:
    "the thread is closed, so nothing can be written to this dealer. Do not try again.",
  [DEALER_EMAIL_REFUSED.suppressed]:
    "this dealer asked not to be written to, so nothing was sent. Do not try again.",
  [DEALER_EMAIL_REFUSED.outreach]:
    "the buyer's Buying Pass does not allow writing to dealers now, so nothing was sent. Do not try again.",
  [DEALER_EMAIL_REFUSED.dailyCap]:
    "this thread has sent as many emails as it may today, so nothing was sent. Do not try again in this run.",
  [DEALER_EMAIL_REFUSED.off]: "the dealer channel is off, so nothing was sent.",
};

/** What the model is told when a draft is not stored for the buyer, in fixed words, by the reason. */
const DRAFT_STORE_REFUSALS: Record<ReplyAskRefusal, string> = {
  off: "the dealer channel is off, so nothing was stored or sent.",
  thread: "this thread cannot be written to. Nothing was stored or sent.",
  closed:
    "the thread is closed, so nothing can be written to this dealer. Nothing was stored. Do not try again.",
  suppressed: "this dealer asked not to be written to, so nothing was stored. Do not try again.",
  outreach:
    "the buyer's Buying Pass does not allow writing to dealers now, so nothing was stored. Do not try again.",
  dailyCap:
    "this thread has sent as many emails as it may today, so nothing was stored. Do not try again in this run.",
  shape: "code could not store this draft. Nothing was stored or sent. Do not try again.",
  otherWaiting:
    "the buyer is already being asked about an email to another dealer, so this draft was not stored and nothing was sent. If the dealer asked something only the buyer can answer, use note_for_buyer.",
};

/** What the model is told of a refused piece of news, by the reason code gave. */
const NEWS_REFUSALS: Record<string, string> = {
  [NEWS_REFUSED.unclassed]: CLASS_FIRST.error as string,
  [NEWS_REFUSED.noFact]:
    "this email's recorded class does not say that, so the buyer was not told it. Nothing was sent.",
};

/** What a reply is written from and judged by, every fact from a stored row. */
async function replyBasis(ctx: ToolContext, state: DealerRunState) {
  return ctx.scope.run(async (tx) => {
    const [car] = await tx
      .select({
        year: listings.year,
        make: listings.make,
        model: listings.model,
        trim: listings.trim,
        vin: listings.vin,
      })
      .from(dealerThreads)
      .innerJoin(listings, eq(listings.id, dealerThreads.listingId))
      .where(eq(dealerThreads.id, state.threadId))
      .limit(1);
    // The thread's first email of ours: a reply's subject is its subject, never a dealer's.
    const [first] = await tx
      .select({ subject: dealerEmails.subject })
      .from(dealerEmails)
      .where(and(eq(dealerEmails.threadId, state.threadId), eq(dealerEmails.direction, "out")))
      .orderBy(asc(dealerEmails.seq))
      .limit(1);
    const [email] = await tx
      .select({ replyClass: dealerEmails.replyClass })
      .from(dealerEmails)
      .where(eq(dealerEmails.id, state.emailId))
      .limit(1);
    const [told] = await tx
      .select({ id: dealerNews.id })
      .from(dealerNews)
      .where(and(eq(dealerNews.emailId, state.emailId), eq(dealerNews.kind, "needs_buyer")))
      .limit(1);
    const checked = (await threadQuotes(tx, state.threadId)).some(
      (quote) =>
        quote.emailId === state.emailId && passes(quote) && quote.sourceCheck === "amounts_in_text",
    );
    const zip = (await passZipOf(tx, ctx.scope.customerId)) ?? null;
    const name = car?.year && car.make && car.model ? carName(car) : null;
    return {
      facts: name && car?.vin && zip ? { car: name, vin: car.vin, zip } : undefined,
      subject: replySubject(first?.subject ?? null, name ?? "the car"),
      fit: {
        emailClass: email?.replyClass ?? null,
        passedToBuyer: told !== undefined,
        checkedQuote: checked,
      },
    };
  });
}

/** An action's status as stored now, for a send the outbox reported as already handled. */
async function storedStatus(ctx: ToolContext, actionId: string): Promise<string> {
  const [row] = await ctx.scope.run((tx) =>
    tx.select({ status: actions.status }).from(actions).where(eq(actions.id, actionId)).limit(1),
  );
  return row?.status ?? "unknown";
}

type ReplyArgs = { kind: DealerReplyKind };
type DraftArgs = { body: string };
type ClassArgs = { kind: RunClass };
type NoteArgs = {
  kind: (typeof NEWS_KINDS)[number];
  topic?: DealerNewsTopic | undefined;
};
type FutureArgs = { answer: "yes" | "no" };
type FinishArgs = { reason: string };

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function dealerRunTools(kit: ToolKit): ToolDef<any>[] {
  const recordDealerReply: ToolDef<ClassArgs> = {
    name: "record_dealer_reply",
    description:
      "Record what the dealer's email that started this run is: first, before anything else, once. partial_price: a price, whole or in part, in the email's own words (code raises it to a full quote when it is itemised and adds up); quote_in_attachment: a price only in an attachment; asked_for_phone_or_call; asked_to_text; visit_required: a price only in person; car_gone: the car has sold; wrong_car: an answer about a different car; asked_about_ambaron: it asks who or what Ambaron is, whether the buyer is real, who pays, or whether the dealership is charged; needs_free_text: it asks or says something none of the fixed replies answers; opt_out: the dealer asks not to be written to again, in any words; other: anything else. A class once recorded stands.",
    args: z.strictObject({ kind: z.enum(RUN_CLASSES).describe("What the email is.") }),
    trust: ["dealer"],
    label: "shopping",
    async run(ctx, args) {
      const state = ctx.dealerRun;
      const claim = ctx.scope.claim;
      if (!state || !claim || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      const answer = await state.deps.runs.recordClass({
        customerId: ctx.scope.customerId,
        claim,
        kind: args.kind,
      });
      if (answer.status === "no_email") {
        return NOT_HERE;
      }
      const stands = answer.status === "kept" ? answer.stored : args.kind;
      state.classed = stands;
      if (stands === "opt_out") {
        // The dealer's no holds for every buyer from now; the run ends here, by code.
        ctx.endRun = true;
        return {
          ok: true,
          status: answer.status,
          class: stands,
          note: "Recorded as an opt-out. Nothing more is written to this dealer, for any buyer. The run ends.",
        };
      }
      return answer.status === "kept"
        ? {
            ok: true,
            status: "kept",
            class: stands,
            note: `This email was classed already, as ${stands}. That class stands.`,
          }
        : { ok: true, status: "recorded", class: stands };
    },
  };

  const replyToDealer: ToolDef<ReplyArgs> = {
    name: "reply_to_dealer",
    description:
      "Send the dealer one of code's fixed replies, in this thread. Code writes every word from the stored car and the buyer's ZIP code, with the sign-off. ask_again: thanks, and the request for the itemized out-the-door price in writing again; email_only: thanks, the price is needed in writing to share it with the buyer, and a request to reply by email with the itemized out-the-door price; in_the_email: you cannot open attachments yet, so please put the price in the body of the reply; this_car: the buyer is asking about this car specifically, is it still available, and the request again; passed_on: the question was passed to the buyer (after note_for_buyer, needs_buyer), and the request meanwhile; quote_received: thanks, the quote is being passed to the buyer (only once a quote recorded from the email's own words is itemised and adds up); about_ambaron: who Ambaron is (an AI assistant writing for one real buyer who pays Ambaron, with no charge to the dealership), and the request again (only for an email classed asked_about_ambaron). Only after record_dealer_reply, at most once a run, and only a reply that answers the email: when none does, send nothing.",
    args: z.strictObject({
      kind: z.enum(DEALER_REPLY_KINDS).describe("Which of code's replies to send."),
    }),
    trust: ["dealer"],
    label: "shopping",
    acts: true,
    async run(ctx, args) {
      // It acts: it reaches someone other than the buyer, so it is marked and asks this itself.
      kit.mustBeActing(ctx);
      const state = ctx.dealerRun;
      if (!state || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      if (state.classed === null) {
        return CLASS_FIRST;
      }
      if (state.classed === "opt_out") {
        return AFTER_NO;
      }
      if (state.replied) {
        return ONE_REPLY;
      }
      if (ctx.textUnconfirmed) {
        return UNCONFIRMED;
      }
      const claim = ctx.scope.claim;
      if (args.kind === "quote_received" && claim) {
        // The quote's news is code's and is queued first, so the reply's words are true.
        const texts = await state.deps.news.recordAfterRun({
          customerId: ctx.scope.customerId,
          claim,
          runId: ctx.runId,
          conversationId: ctx.conversationId,
        });
        for (const text of texts) {
          if (kit.mayText(ctx)) {
            await kit.dispatchText(ctx, text);
          }
        }
        await state.deps.news.settle(ctx.scope.customerId);
      }
      const basis = await replyBasis(ctx, state);
      const facts = basis.facts;
      if (!facts) {
        return refused(
          "the car's stored listing or the buyer's ZIP code is not on file, so code cannot write a reply. Nothing was sent.",
        );
      }
      if (!claim) {
        return NOT_HERE;
      }
      // Recorded by the owner's side of the run, which also decides, by code's rule, whether the
      // reply asks the dealer about future requests (docs/dealers.md, "A dealer's run").
      const recorded = await state.deps.runs.recordReply({
        customerId: ctx.scope.customerId,
        claim,
        deps: {
          outbox: ctx.outbox,
          channelOn: state.deps.channelOn,
          outreach: state.deps.outreach,
          emailsPerDay: state.deps.emailsPerDay,
          now: ctx.clock.now(),
        },
        reply: {
          runId: ctx.runId,
          // One reply for one dealer's email, whatever try of its event records it.
          idempotencyKey: idempotencyKey("dealer_reply", ctx.eventId),
          threadId: state.threadId,
          subject: basis.subject,
          answers: state.emailId,
          kind: args.kind,
          facts,
          unfit: replyFits(args.kind, basis.fit),
        },
      });
      if (recorded.status === "refused") {
        return refused(REPLY_REFUSALS[recorded.reason] ?? "the reply was not sent.");
      }
      state.replied = true;
      if (recorded.action.status !== "approved") {
        return {
          ok: recorded.action.status === "sent",
          status: recorded.action.status,
          note: "A reply to this email was already recorded by an earlier try. Nothing more was sent.",
        };
      }
      const result = await ctx.outbox.dispatch(ctx.scope, recorded.action.id);
      const status =
        result.status === "skipped" ? await storedStatus(ctx, recorded.action.id) : result.status;
      return status === "sent"
        ? {
            ok: true,
            status: "sent",
            note: "Code sent the reply, with its sign-off, in this thread.",
          }
        : {
            ok: false,
            status,
            note:
              status === "sending"
                ? "The reply is being sent by another worker. Nothing more was sent."
                : "The reply was not confirmed as sent. It is not tried again.",
          };
    },
  };

  const draftReply: ToolDef<DraftArgs> = {
    name: "draft_reply",
    description:
      'Write the dealer a reply in your own words, only when none of code\'s fixed replies answers this email. It is not sent: code shows it to the buyer word for word, and it goes only if they say yes. Write the body alone: code adds the greeting, the stop line and the sign-off. Write as "I", never "we". Write no digit, currency sign, @, link or bracket, and name neither the buyer nor any other dealer: every amount, the car, the VIN, the stock number and the ZIP code go in only as the slots listed in known.slots, each written as its name in double braces, as {{quote_total}}. Never accept, agree to a price, promise a visit or a call, give a deadline, or say what the buyer will do or pay. Only after record_dealer_reply. It is the run\'s one reply, so never with reply_to_dealer, and never for an email classed opt_out or asked_about_ambaron.',
    args: z.strictObject({
      body: z
        .string()
        .min(1)
        .max(4000)
        .describe("The reply's paragraphs, a blank line between them: at most five, and short."),
    }),
    trust: ["dealer"],
    label: "shopping",
    async run(ctx, args) {
      const state = ctx.dealerRun;
      const claim = ctx.scope.claim;
      if (!state || !claim || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      if (state.classed === null) {
        return CLASS_FIRST;
      }
      if (state.classed === "opt_out") {
        return AFTER_NO;
      }
      if (state.classed === "asked_about_ambaron") {
        return FIXED_ONLY;
      }
      if (state.replied) {
        return ONE_REPLY;
      }
      if (ctx.textUnconfirmed) {
        return UNCONFIRMED;
      }
      // Every slot's value and every name the draft may not hold, from stored rows; and whether a
      // quote was recorded from this run's own email (by this try or an earlier one), whatever
      // code made of it: such an email is answered by a fixed reply or by none.
      const { facts, banned, quoted } = await ctx.scope.run(async (tx) => ({
        facts: await draftFactsOf(tx, {
          customerId: ctx.scope.customerId,
          threadId: state.threadId,
          withZip: true,
        }),
        banned: await draftBannedNames(tx, { threadId: state.threadId }),
        quoted: (await threadQuotes(tx, state.threadId)).some(
          (quote) => quote.emailId === state.emailId,
        ),
      }));
      if (quoted) {
        return DRAFT_AFTER_QUOTE;
      }
      const checked = checkDraft(args.body, draftSlots(facts), banned, {
        maxChars: state.deps.draftMaxChars ?? DRAFT_MAX_CHARS_DEFAULT,
      });
      if (!checked.ok) {
        const words = DRAFT_REFUSALS[checked.reason];
        return refused(checked.slot ? `slot ${checked.slot}: ${words}` : words);
      }
      const asks = state.deps.asks;
      if (!asks) {
        return refused(DRAFT_STORE_REFUSALS.off);
      }
      // Stored by the owner's side, under the buyer's lock with the run's claim renewed: the email
      // waits for the buyer's YES to its exact words, and is never sent from this run. Its question
      // is news, which code records after the run (recordAfterRun) and sends alone.
      const stored = await asks.create({
        customerId: ctx.scope.customerId,
        claim,
        runId: ctx.runId,
        threadId: state.threadId,
        kind: "draft",
        // One draft for one dealer's email, whatever try of its event stores it.
        emailKey: idempotencyKey("dealer_draft", ctx.eventId),
        text: draftEmailText(checked.paragraphs),
        quoteIds: draftQuoteIds(args.body, facts),
        question: { by: "news" },
        basisEmailId: state.emailId,
      });
      if (stored.status === "refused") {
        return refused(DRAFT_STORE_REFUSALS[stored.reason]);
      }
      state.replied = true;
      return {
        ok: true,
        status: "stored_for_buyer",
        note: stored.again
          ? "A draft for this email was already stored by an earlier try. Nothing more was stored, and nothing was sent."
          : "Code stored the draft. Nothing was sent: code shows it to the buyer word for word, and it goes only on their YES. Do not tell the buyer about it.",
      };
    },
  };

  const noteForBuyer: ToolDef<NoteArgs> = {
    name: "note_for_buyer",
    description:
      "Tell the buyer about this dealer's email, in words code writes from the stored car and dealer. Only after record_dealer_reply, and only what the recorded class says: asked_to_talk (classed asked_for_phone_or_call or asked_to_text), car_gone, wrong_car, visit_required, quote_in_attachment, each for an email of that class; needs_buyer for a question only the buyer can answer, with its topic. A quote's news is code's, never this tool's. The only way this run reaches the buyer.",
    args: z.strictObject({
      kind: z.enum(NEWS_KINDS).describe("What the buyer is told."),
      topic: z
        .enum(NEWS_TOPICS)
        .optional()
        .describe(
          "For needs_buyer: what the dealer asked about. payment: how the buyer will pay or finance; trade_in; contact: the buyer's name, phone or email; visit: a visit, a test drive or an appointment; deposit: a deposit or a hold; car_choice: color, options or another car; program: whether the buyer qualifies for a program, such as a military, recent-graduate or loyalty offer; other: anything else only the buyer can answer. Null for any other kind.",
        ),
    }),
    trust: ["dealer"],
    label: "shopping",
    async run(ctx, args) {
      const state = ctx.dealerRun;
      const claim = ctx.scope.claim;
      if (!state || !claim || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      if (state.classed === null) {
        return CLASS_FIRST;
      }
      const answer = await state.deps.news.record({
        customerId: ctx.scope.customerId,
        claim,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
        kind: args.kind,
        topic: args.kind === "needs_buyer" ? (args.topic ?? "other") : undefined,
      });
      switch (answer.status) {
        case "no_email":
          return NOT_HERE;
        case "refused":
          return refused(NEWS_REFUSALS[answer.reason] ?? "the buyer was not told this.");
        case "held":
          return {
            ok: true,
            status: "queued_for_later",
            note: "Code kept this for the buyer and will text it when it may. Do not tell the buyer again.",
          };
        case "already":
          return {
            ok: true,
            status: "already",
            note: "This was already recorded for the buyer. Nothing more was done.",
          };
        default: {
          if (!kit.mayText(ctx)) {
            return {
              ok: true,
              status: "queued_for_later",
              note: "Code recorded the text and will send it later. Do not tell the buyer again.",
            };
          }
          const sent = await kit.dispatchText(ctx, answer.action);
          await state.deps.news.settle(ctx.scope.customerId);
          return sent === "sent"
            ? { ok: true, status: "sent", note: "Code has texted the buyer in its own words." }
            : {
                ok: sent !== "unknown",
                status: sent === "failed" ? "queued_for_later" : sent,
                note:
                  sent === "failed"
                    ? "The text could not be sent now. Code keeps the news and offers it again when it may."
                    : "The text was not confirmed as sent. It is not sent again.",
              };
        }
      }
    },
  };

  const recordFutureAnswer: ToolDef<FutureArgs> = {
    name: "record_future_answer",
    description:
      "Record the dealer's answer, in this email, to Ambaron's earlier question whether out-the-door price requests from Ambaron's other buyers may be sent to this address: yes or no. Code decides whether it counts (the question was asked earlier in this thread, and this email is from the dealership's own address) and which address a yes is for. It changes nothing else the run does. Only after record_dealer_reply, at most once a run.",
    args: z.strictObject({
      answer: z.enum(["yes", "no"]).describe("The dealer's answer to that question."),
    }),
    trust: ["dealer"],
    label: "shopping",
    async run(ctx, args) {
      const state = ctx.dealerRun;
      const claim = ctx.scope.claim;
      if (!state || !claim || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      if (state.classed === null) {
        return CLASS_FIRST;
      }
      if (state.futureAnswered) {
        return refused(
          "the dealer's answer was already recorded in this run. Nothing more was done.",
        );
      }
      state.futureAnswered = true;
      const outcome = await state.deps.runs.recordFutureAnswer({
        customerId: ctx.scope.customerId,
        claim,
        emailId: state.emailId,
        saidYes: args.answer === "yes",
      });
      return outcome === "recorded"
        ? {
            ok: true,
            status: "recorded",
            note: "Code recorded the dealer's yes for the address this email came from. Nothing else changes.",
          }
        : {
            ok: true,
            status: "not_recorded",
            note: "Code recorded nothing from this answer. Nothing else changes.",
          };
    },
  };

  const finish: ToolDef<FinishArgs> = {
    name: "finish",
    description:
      "End this run with nothing more to do: nothing more is written to the dealer or the buyer. Only after record_dealer_reply. Give a short reason; nobody but the record sees it.",
    args: z.strictObject({
      reason: z.string().max(300).describe("Why the run ends, in a few words."),
    }),
    trust: ["dealer"],
    label: "shopping",
    endsRun: true,
    async run(ctx) {
      const state = ctx.dealerRun;
      if (!state || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      if (state.classed === null) {
        return CLASS_FIRST;
      }
      return { ok: true, status: "finished" };
    },
  };

  return [recordDealerReply, replyToDealer, draftReply, noteForBuyer, recordFutureAnswer, finish];
}
