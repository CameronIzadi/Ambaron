// The tools of a run a dealer's email starts (docs/dealers.md, "A dealer's run"), offered to a run
// of trust "dealer" and to no other, beside piece 8's record_quote. A tool added here is registered
// by this list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New tool": this
// folder imports only types from src/agent/tools.ts.
//
// - reply_to_dealer writes to the dealer, into the run's own thread and nowhere else: it acts, so
//   it is marked `acts` and calls mustBeActing itself, and code decides (decideDealerReply in
//   src/agent/policy.ts, through recordDealerEmail), allow or deny and never the buyer's tap in
//   this build. Code adds the sign-off and the threading; the model gives words alone. One a run.
// - record_dealer_reply records what the run's own email was; code alone sets "full_quote".
// - note_for_buyer is the only way a dealer's run tells the buyer anything: code writes the text.
// - finish ends the run with nothing more.
//
// Nothing here speaks of financing, a contract, or pickup or delivery: those wait until after
// launch (Cameron, 2026-11-30), and a dealer's question about one is the buyer's to answer.

import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { passZipOf } from "../billing/pass-florida.js";
import { idempotencyKey } from "../core/ids.js";
import type { DealerNewsKind } from "../db/schema/pass.js";
import { dealerEmails, dealerThreads } from "../db/schema/pass.js";
import { listings } from "../db/schema.js";
import type { DealerRuns, RunClass } from "./dealer-runs.js";
import { RUN_CLASSES } from "./dealer-runs.js";
import type { DealerNewsDesk } from "./news.js";
import { NEWS_SENTENCE_MAX } from "./news-wording.js";
import { DEALER_EMAIL_REFUSED, recordDealerEmail } from "./outgoing.js";
import type { DealerOutreach } from "./outreach.js";
import { dealerReplyFault, REPLY_MAX, replyWithSignOff } from "./reply-guard.js";

/** What a dealer's run is handed by the runner: its thread and email, and the owner's desks. */
export interface DealerRunState {
  threadId: string;
  emailId: string;
  /** Set once this run recorded a reply to the dealer. */
  replied: boolean;
  deps: {
    runs: Pick<DealerRuns, "recordClass">;
    news: Pick<DealerNewsDesk, "record">;
    /** Whether the dealer channel is on (DEALER_EMAIL is not off). */
    channelOn: boolean;
    outreach: DealerOutreach;
    /** DEALER_EMAILS_PER_THREAD_PER_DAY. */
    emailsPerDay: number;
  };
}

const NEWS_KINDS = [
  "asked_to_talk",
  "car_gone",
  "wrong_car",
  "visit_required",
  "quote_arrived",
  "needs_buyer",
] as const satisfies readonly DealerNewsKind[];

const refused = (error: string): ToolOutput => ({ ok: false, error });

const NOT_HERE = refused("this tool cannot be used in this run. Nothing was done.");
const ONE_REPLY = refused(
  "this run has already written to the dealer. One reply a run: nothing more was sent.",
);

/** What the model is told when a reply is not sent, in fixed words, by the reason code gave. */
const REPLY_REFUSALS: Record<string, string> = {
  [DEALER_EMAIL_REFUSED.guard]:
    "the reply was not sent: it holds a figure, an amount, a phone number, an address, words of agreement or a sign-off, or it is too short or too long. Write a short plain reply with no figure, no agreement and no sign-off, or send nothing.",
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

/** The car's own figures, which a reply may hold: its year and VIN, and the buyer's ZIP code. */
async function replyFacts(ctx: ToolContext, threadId: string) {
  return ctx.scope.run(async (tx) => {
    const [car] = await tx
      .select({ year: listings.year, vin: listings.vin })
      .from(dealerThreads)
      .innerJoin(listings, eq(listings.id, dealerThreads.listingId))
      .where(eq(dealerThreads.id, threadId))
      .limit(1);
    const [latest] = await tx
      .select({ subject: dealerEmails.subject })
      .from(dealerEmails)
      .where(and(eq(dealerEmails.threadId, threadId), eq(dealerEmails.direction, "in")))
      .orderBy(desc(dealerEmails.seq))
      .limit(1);
    return {
      facts: {
        year: car?.year ?? null,
        vin: car?.vin ?? null,
        zip: (await passZipOf(tx, ctx.scope.customerId)) ?? null,
      },
      subject: latest?.subject ?? "",
    };
  });
}

/** The reply's subject: the dealer's latest, as "Re:" once, on one line, within its length. */
function replySubject(theirs: string): string {
  const plain = theirs.replace(/\s+/g, " ").trim();
  const subject = /^re:/i.test(plain) ? plain : `Re: ${plain || "Your car"}`;
  return Array.from(subject).slice(0, 200).join("");
}

type ReplyArgs = { text: string };
type ClassArgs = { kind: RunClass };
type NoteArgs = { kind: DealerNewsKind; message?: string | undefined };
type FinishArgs = { reason: string };

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function dealerRunTools(kit: ToolKit): ToolDef<any>[] {
  const replyToDealer: ToolDef<ReplyArgs> = {
    name: "reply_to_dealer",
    description:
      "Write to the dealer, in this thread: short, plain and polite. Use it to ask again for the itemised out-the-door price in writing, or to say you work by email only. No figure, no agreement, no phone number, no address and no sign-off: code adds the sign-off and refuses any reply that holds the others. At most once a run.",
    args: z.strictObject({
      text: z
        .string()
        .max(REPLY_MAX * 2)
        .describe("The words of the reply, with no greeting line of a name and no sign-off."),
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
      if (state.replied) {
        return ONE_REPLY;
      }
      const { facts, subject } = await replyFacts(ctx, state.threadId);
      const fault = dealerReplyFault(args.text, facts);
      const recorded = await ctx.scope.run((tx) =>
        recordDealerEmail(
          tx,
          {
            outbox: ctx.outbox,
            channelOn: state.deps.channelOn,
            outreach: state.deps.outreach,
            emailsPerDay: state.deps.emailsPerDay,
            now: ctx.clock.now(),
          },
          {
            customerId: ctx.scope.customerId,
            runId: ctx.runId,
            // One reply for one dealer's email, whatever try of its event records it.
            idempotencyKey: idempotencyKey("dealer_reply", ctx.eventId),
            threadId: state.threadId,
            subject: replySubject(subject),
            text: replyWithSignOff(args.text),
            answers: state.emailId,
            fault,
          },
        ),
      );
      if (recorded.status === "refused") {
        return refused(REPLY_REFUSALS[recorded.reason] ?? "the reply was not sent.");
      }
      state.replied = true;
      if (recorded.action.status !== "approved") {
        return {
          ok: true,
          status: "already_recorded",
          note: "A reply to this email was already recorded. Nothing more was sent.",
        };
      }
      const result = await ctx.outbox.dispatch(ctx.scope, recorded.action.id);
      return result.status === "sent" || result.status === "skipped"
        ? {
            ok: true,
            status: "sent",
            note: "Code sent the reply, with its sign-off, in this thread.",
          }
        : {
            ok: false,
            status: result.status,
            note: "The reply could not be confirmed as sent. It is not tried again.",
          };
    },
  };

  const recordDealerReply: ToolDef<ClassArgs> = {
    name: "record_dealer_reply",
    description:
      "Record what the dealer's email that started this run is, once, every time. partial_price: a price without every line; asked_for_phone_or_call; asked_to_text; visit_required: a price only in person; car_gone: the car has sold; wrong_car: an answer about a different car; opt_out: the dealer asks not to be written to again, in any words; other: anything else. A full written quote is code's to record, not yours.",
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
      if (answer.status === "kept_full_quote") {
        return {
          ok: true,
          status: "kept",
          note: "Code already found a full written quote in this email, which stands.",
        };
      }
      if (answer.ended) {
        // The dealer's no holds for every buyer from now; the run ends here, by code.
        ctx.endRun = true;
        return {
          ok: true,
          status: "recorded",
          note: "Recorded as an opt-out. Nothing more is written to this dealer, for any buyer. The run ends.",
        };
      }
      return { ok: true, status: "recorded" };
    },
  };

  const noteForBuyer: ToolDef<NoteArgs> = {
    name: "note_for_buyer",
    description:
      "Tell the buyer about this dealer's email, in words code writes from the stored car and dealer: asked_to_talk (the dealer asked to talk or text), car_gone, wrong_car, visit_required, quote_arrived (after record_quote), or needs_buyer (the dealer asked something only the buyer can answer). The only way this run reaches the buyer.",
    args: z.strictObject({
      kind: z.enum(NEWS_KINDS).describe("What the buyer is told."),
      message: z
        .string()
        .max(NEWS_SENTENCE_MAX * 3)
        .optional()
        .describe(
          "For needs_buyer: one short plain sentence saying what the dealer asked, with no figure, no phone number and no link. Null otherwise.",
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
      const answer = await state.deps.news.record({
        customerId: ctx.scope.customerId,
        claim,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
        kind: args.kind,
        message: args.message ?? null,
        replied: state.replied,
      });
      switch (answer.status) {
        case "no_email":
          return NOT_HERE;
        case "no_quote":
          return refused(
            "there is no recorded quote in this thread, so the buyer was not told of one. Record the quote with record_quote first.",
          );
        case "held":
          return {
            ok: true,
            status: "kept",
            note: "Code kept this for the buyer and will text it when it may. Do not tell the buyer again.",
          };
        case "already":
          return { ok: true, status: "already", note: "The buyer was already told this." };
        default: {
          if (kit.mayText(ctx)) {
            await kit.dispatchText(ctx, answer.action);
          }
          return { ok: true, status: "told", note: "Code has told the buyer in its own words." };
        }
      }
    },
  };

  const finish: ToolDef<FinishArgs> = {
    name: "finish",
    description:
      "End this run with nothing more to do: nothing more is written to the dealer or the buyer. Give a short reason; nobody but the record sees it.",
    args: z.strictObject({
      reason: z.string().max(300).describe("Why the run ends, in a few words."),
    }),
    trust: ["dealer"],
    label: "shopping",
    endsRun: true,
    async run(ctx) {
      if (!ctx.dealerRun || ctx.trust !== "dealer") {
        return NOT_HERE;
      }
      return { ok: true, status: "finished" };
    },
  };

  return [replyToDealer, recordDealerReply, noteForBuyer, finish];
}
