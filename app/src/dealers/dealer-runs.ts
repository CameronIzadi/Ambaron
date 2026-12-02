// What code decides about a dealer's run, as the owner role (docs/dealers.md, "A dealer's run"):
// whether a dealer's email starts one, what the email was (its class) and what the thread's class
// follows from its emails. The run role may change no email and no thread, so these writes are
// here, on the architecture test's list of systemRun users. Every decision is from stored rows:
// nothing a model or a dealer wrote decides whether a run starts. Each step takes the buyer's lock
// and renews the event's claim first, so a run that has lost its event writes nothing.

import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  type DealerEmailClass,
  type DealerReply,
  dealerEmails,
  dealers as dealerRows,
  dealerThreads,
  passes as passRows,
} from "../db/schema/pass.js";
import { type Claim, renewClaim, systemRun } from "../db/scope.js";
import {
  applyOptOutPhrase,
  futureQuestionDue,
  recordDealerNo,
  recordThreadOptInIn,
} from "./directory.js";
import { lockDealerKeys } from "./locks.js";
import { type DealerEmailRecord, recordDealerEmail } from "./outgoing.js";
import type { DealerOutreach } from "./outreach.js";
import { passes } from "./quote-facts.js";
import { threadQuotes } from "./quote-store.js";
import { type DealerReplyKind, dealerReplyText, type ReplyFacts } from "./reply-wording.js";
import { isDealershipSender } from "./sender.js";

/** Why a dealer's email started no model run, in fixed words stored on the email. */
export const DEALER_RUN_NOT_STARTED = {
  noEmail: "the email is not stored in a thread of the buyer's",
  closed: "the thread is closed",
  notDealer: "the thread is not with a dealer",
  notListed: "the thread's dealer is not on Ambaron's list",
  notDealership: "the sender is not the dealership's own authenticated address",
  virus: "the email's virus verdict did not pass",
  noPass: "the buyer's Buying Pass does not allow dealer outreach now",
  notThisPass: "the thread is not of the buyer's live Buying Pass",
  dayCap: "the thread has started as many runs as it may in a day",
} as const;

export type DealerRunGate =
  | { start: true; threadId: string; emailId: string }
  | { start: false; reason: (typeof DEALER_RUN_NOT_STARTED)[keyof typeof DEALER_RUN_NOT_STARTED] };

/**
 * The classes a dealer's run may record (record_dealer_reply): never "full_quote", which is code's.
 * An email with a price is classed partial_price, and code raises it once a quote of it passes.
 */
export const RUN_CLASSES = [
  "partial_price",
  "quote_in_attachment",
  "asked_for_phone_or_call",
  "asked_to_text",
  "visit_required",
  "car_gone",
  "wrong_car",
  "needs_free_text",
  "asked_about_ambaron",
  "opt_out",
  "other",
] as const satisfies readonly DealerEmailClass[];
export type RunClass = (typeof RUN_CLASSES)[number];

/**
 * The thread's classes, most informative first: the thread's reply is the highest of its emails'
 * classes and of what it had. A no ends the thread; a sold car ends what can be asked of it; a
 * full written quote is the goal; a partial price is part of it, and a price only in an attachment
 * may be one; then what says the dealer will not quote in writing, most definite first; then an
 * email none of the fixed replies answers; then a dealer who only asked who Ambaron is, which
 * carries no price and no request of its own. "no_reply" (piece 9's) is the least: any answer
 * outranks it. "other" is an email's only, never a thread's.
 */
export const THREAD_REPLY_ORDER: readonly DealerReply[] = [
  "opt_out",
  "car_gone",
  "full_quote",
  "partial_price",
  "quote_in_attachment",
  "wrong_car",
  "visit_required",
  "asked_for_phone_or_call",
  "asked_to_text",
  "needs_free_text",
  "asked_about_ambaron",
  "no_reply",
];

const rank = (reply: DealerReply | null | undefined) =>
  reply ? THREAD_REPLY_ORDER.length - THREAD_REPLY_ORDER.indexOf(reply) : 0;

/** The thread's reply from what it had and its emails' classes: the most informative. */
export function threadReplyOf(
  had: DealerReply | null,
  classes: readonly (DealerEmailClass | null)[],
): DealerReply | null {
  let best: DealerReply | null = had;
  for (const found of classes) {
    if (found === null || found === "other") {
      continue;
    }
    if (rank(found) > rank(best)) {
      best = found;
    }
  }
  return best;
}

/**
 * Recomputes a thread's reply from its emails, as the owner, in the transaction it is given: the
 * email of each of the thread's quotes that passes checkQuote, read from the email's own words, is
 * raised to "full_quote" (code's class) unless it is a dealer's no or a sold car; and the thread's
 * reply becomes the most informative of what it had and its emails' classes. It only ever moves
 * up the order. A quote read from an attachment never makes a full quote: no model is shown one.
 */
export async function settleThreadReply(tx: Tx, customerId: string, threadId: string) {
  const quotes = await threadQuotes(tx, threadId);
  const full = new Set(
    quotes
      .filter((quote) => passes(quote) && quote.sourceCheck === "amounts_in_text")
      .map((quote) => quote.emailId),
  );
  if (full.size > 0) {
    await tx
      .update(dealerEmails)
      .set({ replyClass: "full_quote" })
      .where(
        and(
          eq(dealerEmails.customerId, customerId),
          eq(dealerEmails.threadId, threadId),
          inArray(dealerEmails.id, [...full]),
          sql`coalesce(${dealerEmails.replyClass}, '') not in ('opt_out', 'car_gone')`,
        ),
      );
  }
  const [thread] = await tx
    .select({ reply: dealerThreads.reply })
    .from(dealerThreads)
    .where(and(eq(dealerThreads.id, threadId), eq(dealerThreads.customerId, customerId)))
    .limit(1);
  if (!thread) {
    return;
  }
  const classes = await tx
    .select({ replyClass: dealerEmails.replyClass })
    .from(dealerEmails)
    .where(and(eq(dealerEmails.threadId, threadId), eq(dealerEmails.direction, "in")));
  const next = threadReplyOf(
    thread.reply,
    classes.map((row) => row.replyClass),
  );
  if (next !== thread.reply) {
    await tx
      .update(dealerThreads)
      .set({ reply: next })
      .where(and(eq(dealerThreads.id, threadId), eq(dealerThreads.customerId, customerId)));
  }
}

export type ClassAnswer =
  /** Recorded now; `ended` when it was the dealer's no, which ends the run. */
  | { status: "recorded"; ended: boolean }
  /** The email was classed already, by this run or an earlier try: what is stored stands. */
  | { status: "kept"; stored: DealerEmailClass }
  | { status: "no_email" };

/** The run's own inbound email and its thread, read under the buyer's lock. */
async function runEmail(tx: Tx, customerId: string, eventId: string) {
  const [found] = await tx
    .select({ email: dealerEmails, thread: dealerThreads })
    .from(dealerEmails)
    .innerJoin(
      dealerThreads,
      and(
        eq(dealerThreads.id, dealerEmails.threadId),
        eq(dealerThreads.customerId, dealerEmails.customerId),
      ),
    )
    .where(
      and(
        eq(dealerEmails.eventId, eventId),
        eq(dealerEmails.customerId, customerId),
        eq(dealerEmails.direction, "in"),
      ),
    )
    .limit(1);
  return found;
}

/** The owner's side of a dealer's run: its gate, its email's class and the thread's. */
export class DealerRuns {
  constructor(
    private readonly deps: {
      db: Db;
      outreach: DealerOutreach;
      /** DEALER_RUNS_PER_THREAD_PER_DAY. */
      runsPerDay: number;
    },
  ) {}

  /**
   * Whether this dealer's email starts a model run, decided and reserved in one step under the
   * buyer's lock and the event's claim: its thread is the buyer's, open, with a dealer on Ambaron's
   * list; its sender is the dealership's own authenticated address; its virus verdict passed; the
   * buyer's pass allows outreach now and is the pass the thread was opened under; and the thread
   * has reserved fewer than runsPerDay runs in the last 24 hours. An email whose run was reserved
   * by an earlier try of its event keeps its reservation and uses no more of the day's. When it
   * does not start, the reason is stored on the email, in fixed words, once; the email stays in
   * the thread for the next run that does start.
   */
  gate(input: { customerId: string; claim: Claim; now: Date }): Promise<DealerRunGate> {
    return systemRun(this.deps.db, async (tx): Promise<DealerRunGate> => {
      await lockCustomer(tx, input.customerId);
      await renewClaim(tx, input.claim);
      const found = await runEmail(tx, input.customerId, input.claim.eventId);
      if (!found) {
        return { start: false, reason: DEALER_RUN_NOT_STARTED.noEmail };
      }
      const { email, thread } = found;
      const reason =
        thread.status !== "open" || email.afterClose === true
          ? DEALER_RUN_NOT_STARTED.closed
          : thread.counterparty !== "dealer"
            ? DEALER_RUN_NOT_STARTED.notDealer
            : thread.dealerId === null
              ? DEALER_RUN_NOT_STARTED.notListed
              : !isDealershipSender(email, { theirAddress: thread.theirAddress })
                ? DEALER_RUN_NOT_STARTED.notDealership
                : email.verdicts?.virus !== "pass"
                  ? DEALER_RUN_NOT_STARTED.virus
                  : !(await this.deps.outreach.mayContact(tx, input.customerId))
                    ? DEALER_RUN_NOT_STARTED.noPass
                    : thread.passId === null ||
                        thread.passId !== (await livePassId(tx, input.customerId))
                      ? DEALER_RUN_NOT_STARTED.notThisPass
                      : email.runAt === null &&
                          (await reservedInDay(tx, thread.id, input.now)) >= this.deps.runsPerDay
                        ? DEALER_RUN_NOT_STARTED.dayCap
                        : undefined;
      if (reason) {
        await tx
          .update(dealerEmails)
          .set({ noRunReason: reason })
          .where(and(eq(dealerEmails.id, email.id), isNull(dealerEmails.noRunReason)));
        return { start: false, reason };
      }
      if (email.runAt === null) {
        await tx
          .update(dealerEmails)
          .set({ runAt: input.now })
          .where(and(eq(dealerEmails.id, email.id), isNull(dealerEmails.runAt)));
      }
      return { start: true, threadId: thread.id, emailId: email.id };
    });
  }

  /**
   * For an email that starts no run: a dealer's no in a few plain phrases, from the dealership's own
   * authenticated sender, recorded by piece 4's rule (applyOptOutPhrase). A no in other words is
   * missed here.
   */
  readNoWhenNoRun(input: { customerId: string; eventId: string }): Promise<"none" | "suppressed"> {
    return applyOptOutPhrase(this.deps.db, input);
  }

  /**
   * Records what the run's own email was, once, under the buyer's lock and the run's claim, and
   * settles the thread's reply. An email already classed keeps its class, whatever is asked: the
   * answer says what is stored. A dealer's no is recorded in the same step as its class: the
   * dealer, its addresses and every open thread with it, for every buyer (recordDealerNo, piece 4's
   * rule, under the dealer's locks after the buyer's); no moment exists in which the thread is
   * closed and the dealer not suppressed. The gate let the run start only for the dealership's own
   * authenticated sender, and that is asked again here.
   */
  recordClass(input: { customerId: string; claim: Claim; kind: RunClass }): Promise<ClassAnswer> {
    return systemRun(this.deps.db, async (tx): Promise<ClassAnswer> => {
      await lockCustomer(tx, input.customerId);
      await renewClaim(tx, input.claim);
      const found = await runEmail(tx, input.customerId, input.claim.eventId);
      if (!found) {
        return { status: "no_email" };
      }
      const { email, thread } = found;
      if (email.replyClass !== null) {
        return { status: "kept", stored: email.replyClass };
      }
      await tx
        .update(dealerEmails)
        .set({ replyClass: input.kind })
        .where(and(eq(dealerEmails.id, email.id), isNull(dealerEmails.replyClass)));
      if (input.kind === "opt_out") {
        if (isDealershipSender(email, { theirAddress: thread.theirAddress })) {
          await recordDealerNo(tx, {
            customerId: input.customerId,
            eventId: input.claim.eventId,
            thread,
            sender: email.fromAddress,
          });
        } else {
          await tx
            .update(dealerThreads)
            .set({ status: "closed", closedAt: sql`now()`, closeReason: "stop_unverified" })
            .where(and(eq(dealerThreads.id, thread.id), eq(dealerThreads.status, "open")));
        }
      }
      await settleThreadReply(tx, input.customerId, thread.id);
      return { status: "recorded", ended: input.kind === "opt_out" };
    });
  }

  /**
   * Records the run's one fixed reply (reply_to_dealer) as approved, when policy grants it, under
   * the buyer's lock and the run's claim, as the owner: whether it also asks the dealer about future
   * requests is code's, decided in the same step under the dealer's lock (futureQuestionDue), and
   * the facts that decide it (another buyer's email to that dealer, the dealer's opt-ins and when it
   * was asked) are ones the run role may not read. The text is code's (dealerReplyText), with the
   * paragraph when it asks; everything else is recordDealerEmail's, as for any reply.
   */
  recordReply(input: {
    customerId: string;
    claim: Claim;
    deps: Parameters<typeof recordDealerEmail>[1];
    reply: {
      runId?: string | undefined;
      idempotencyKey: string;
      threadId: string;
      subject: string;
      answers: string;
      kind: DealerReplyKind;
      facts: ReplyFacts;
      unfit: string | undefined;
    };
  }): Promise<DealerEmailRecord> {
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, input.customerId);
      await renewClaim(tx, input.claim);
      const { reply } = input;
      // Asked only of a reply that may go: one that does not fit its email is refused below.
      const asksFuture =
        reply.unfit === undefined &&
        (await futureQuestionDue(tx, { customerId: input.customerId, threadId: reply.threadId }));
      return recordDealerEmail(tx, input.deps, {
        customerId: input.customerId,
        runId: reply.runId,
        idempotencyKey: reply.idempotencyKey,
        threadId: reply.threadId,
        subject: reply.subject,
        text: dealerReplyText(reply.kind, reply.facts, asksFuture),
        answers: reply.answers,
        replyKind: reply.kind,
        unfit: reply.unfit,
        asksFuture,
      });
    });
  }

  /**
   * The dealer's answer to the one question about future requests, as the run read it from its own
   * email (record_future_answer). Code decides whether it counts, by piece 4's rule
   * (recordThreadOptInIn): only the run's own email, under its claim; a yes only from the
   * dealership's own authenticated sender, after the question was asked in this thread, for the
   * address the email came from and no other, once for that email; a no records nothing at all,
   * neither an opt-in nor a suppression. A dealer that already has an agreed address is not
   * recorded again: a yes said twice changes nothing. "recorded" only when a yes was recorded now.
   */
  async recordFutureAnswer(input: {
    customerId: string;
    claim: Claim;
    emailId: string;
    saidYes: boolean;
  }): Promise<"recorded" | "not_recorded"> {
    if (!input.saidYes) {
      return "not_recorded";
    }
    // One transaction: the claim's renewal, the checks and the write, so a run that was replaced
    // records nothing, and no agreed address can be confirmed between the check and the write.
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, input.customerId);
      await renewClaim(tx, input.claim);
      const found = await runEmail(tx, input.customerId, input.claim.eventId);
      if (found?.email.id !== input.emailId || found.thread.dealerId === null) {
        return "not_recorded";
      }
      // The dealer's lock before its agreed address is read, in the one order (the buyer's first).
      await lockDealerKeys(tx, { dealerIds: [found.thread.dealerId] });
      const [dealer] = await tx
        .select({ agreedAddress: dealerRows.agreedAddress })
        .from(dealerRows)
        .where(eq(dealerRows.id, found.thread.dealerId))
        .limit(1);
      if (dealer?.agreedAddress !== null) {
        return "not_recorded";
      }
      const outcome = await recordThreadOptInIn(tx, {
        customerId: input.customerId,
        emailId: input.emailId,
        saidYes: true,
      });
      return outcome.status === "confirmed" ? "recorded" : "not_recorded";
    });
  }

  /**
   * Settles a run's email and thread after the run, under the buyer's lock and the run's claim: an
   * email the run left unclassed is recorded "other", by code, and the thread's reply follows its
   * emails (a quote recorded in the run may pass). Returns the email's class as it now stands.
   */
  settle(input: {
    customerId: string;
    claim: Claim;
    threadId: string;
    emailId: string;
  }): Promise<DealerEmailClass | null> {
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, input.customerId);
      await renewClaim(tx, input.claim);
      await tx
        .update(dealerEmails)
        .set({ replyClass: "other" })
        .where(
          and(
            eq(dealerEmails.id, input.emailId),
            eq(dealerEmails.customerId, input.customerId),
            eq(dealerEmails.direction, "in"),
            isNull(dealerEmails.replyClass),
          ),
        );
      await settleThreadReply(tx, input.customerId, input.threadId);
      const [email] = await tx
        .select({ replyClass: dealerEmails.replyClass })
        .from(dealerEmails)
        .where(eq(dealerEmails.id, input.emailId))
        .limit(1);
      return email?.replyClass ?? null;
    });
  }
}

/** The id of the buyer's live Buying Pass, or undefined. */
async function livePassId(tx: Tx, customerId: string): Promise<string | undefined> {
  const [live] = await tx
    .select({ id: passRows.id })
    .from(passRows)
    .where(and(eq(passRows.customerId, customerId), eq(passRows.status, "live")))
    .limit(1);
  return live?.id;
}

/** How many of a thread's emails had a run reserved in the 24 hours before `now`. */
async function reservedInDay(tx: Tx, threadId: string, now: Date): Promise<number> {
  const since = new Date(now.getTime() - 86_400_000);
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(dealerEmails)
    .where(and(eq(dealerEmails.threadId, threadId), gt(dealerEmails.runAt, since)));
  return Number(row?.count ?? 0);
}
