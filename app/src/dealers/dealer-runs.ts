// What code decides about a dealer's run, as the owner role (docs/dealers.md, "A dealer's run"):
// whether a dealer's email starts one, what the email was (its class) and what the thread's class
// follows from its emails. The run role may change no email and no thread, so these writes are
// here, on the architecture test's list of systemRun users. Every decision is from stored rows:
// nothing a model or a dealer wrote decides whether a run starts.

import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  type DealerEmailClass,
  type DealerReply,
  dealerEmails,
  dealerThreads,
} from "../db/schema/pass.js";
import { runs } from "../db/schema.js";
import { type Claim, renewClaim, systemRun } from "../db/scope.js";
import { addDealerNo } from "./directory.js";
import type { DealerOutreach } from "./outreach.js";
import { currentQuote, passes } from "./quote-facts.js";
import { threadQuotes } from "./quote-store.js";
import { isDealershipSender } from "./sender.js";

/** Why a dealer's email started no model run, in fixed words stored on the email. */
export const DEALER_RUN_NOT_STARTED = {
  noEmail: "the email is not stored in a thread of the buyer's",
  closed: "the thread is closed",
  notDealer: "the thread is not with a dealer",
  notDealership: "the sender is not the dealership's own authenticated address",
  virus: "the email's virus verdict did not pass",
  noPass: "the buyer's Buying Pass does not allow dealer outreach now",
  dayCap: "the thread has started as many runs as it may in a day",
} as const;

export type DealerRunGate =
  | { start: true; threadId: string; emailId: string }
  | { start: false; reason: (typeof DEALER_RUN_NOT_STARTED)[keyof typeof DEALER_RUN_NOT_STARTED] };

/** The classes a dealer's run may record (record_dealer_reply): never "full_quote", which is code's. */
export const RUN_CLASSES = [
  "partial_price",
  "asked_for_phone_or_call",
  "asked_to_text",
  "visit_required",
  "car_gone",
  "wrong_car",
  "opt_out",
  "other",
] as const satisfies readonly DealerEmailClass[];
export type RunClass = (typeof RUN_CLASSES)[number];

/**
 * The thread's classes, most informative first: the thread's reply is the highest of its emails'
 * classes and of what it had. A no ends the thread; a sold car ends what can be asked of it; a
 * full written quote is the goal; a partial price is part of it; then what says the dealer will
 * not quote in writing, most definite first. "no_reply" (piece 9's) is the least: any answer
 * outranks it. "other" is an email's only, never a thread's.
 */
export const THREAD_REPLY_ORDER: readonly DealerReply[] = [
  "opt_out",
  "car_gone",
  "full_quote",
  "partial_price",
  "wrong_car",
  "visit_required",
  "asked_for_phone_or_call",
  "asked_to_text",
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
 * email of each of the thread's quotes that pass checkQuote is classed "full_quote" (code's class,
 * over any the run gave it), and the thread's reply becomes the most informative of what it had
 * and its emails' classes. It only ever moves up the order.
 */
export async function settleThreadReply(tx: Tx, customerId: string, threadId: string) {
  const quotes = await threadQuotes(tx, threadId);
  const passing = quotes.filter(passes).map((quote) => quote.emailId);
  const current = currentQuote(quotes);
  // Every email with a passing reading, and the current quote's email when it passes.
  const full = new Set(passing);
  if (current && passes(current)) {
    full.add(current.emailId);
  }
  if (full.size > 0) {
    await tx
      .update(dealerEmails)
      .set({ replyClass: "full_quote" })
      .where(
        and(
          eq(dealerEmails.customerId, customerId),
          eq(dealerEmails.threadId, threadId),
          inArray(dealerEmails.id, [...full]),
          sql`${dealerEmails.replyClass} is distinct from 'opt_out'`,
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
  | { status: "recorded"; ended: boolean }
  | { status: "no_email" }
  | { status: "kept_full_quote" };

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
   * Whether this dealer's email starts a model run: its thread is the buyer's, open and with a
   * dealer; its sender is the dealership's own authenticated address; its virus verdict passed;
   * the buyer's pass allows outreach now; and the thread has started fewer than runsPerDay runs
   * in the last 24 hours. When it does not, the reason is stored on the email, in fixed words,
   * once.
   */
  gate(input: { customerId: string; eventId: string; now: Date }): Promise<DealerRunGate> {
    return systemRun(this.deps.db, async (tx): Promise<DealerRunGate> => {
      await lockCustomer(tx, input.customerId);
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
            eq(dealerEmails.eventId, input.eventId),
            eq(dealerEmails.customerId, input.customerId),
            eq(dealerEmails.direction, "in"),
          ),
        )
        .limit(1);
      if (!found) {
        return { start: false, reason: DEALER_RUN_NOT_STARTED.noEmail };
      }
      const { email, thread } = found;
      const reason =
        thread.status !== "open" || email.afterClose === true
          ? DEALER_RUN_NOT_STARTED.closed
          : thread.counterparty !== "dealer"
            ? DEALER_RUN_NOT_STARTED.notDealer
            : !isDealershipSender(email, { theirAddress: thread.theirAddress })
              ? DEALER_RUN_NOT_STARTED.notDealership
              : email.verdicts?.virus !== "pass"
                ? DEALER_RUN_NOT_STARTED.virus
                : !(await this.deps.outreach.mayContact(tx, input.customerId))
                  ? DEALER_RUN_NOT_STARTED.noPass
                  : (await runsInDay(tx, thread.id, input.now)) >= this.deps.runsPerDay
                    ? DEALER_RUN_NOT_STARTED.dayCap
                    : undefined;
      if (reason) {
        await tx
          .update(dealerEmails)
          .set({ noRunReason: reason })
          .where(and(eq(dealerEmails.id, email.id), isNull(dealerEmails.noRunReason)));
        return { start: false, reason };
      }
      return { start: true, threadId: thread.id, emailId: email.id };
    });
  }

  /**
   * Records what the run's own email was, under the buyer's lock and the run's claim, and settles
   * the thread's reply. A class the run gives never overwrites "full_quote", which is code's. An
   * opt-out adds the dealer's no for every buyer (addDealerNo, piece 4's function that only ever
   * adds a suppression: the gate let the run start only for the dealership's own authenticated
   * sender) and closes this thread; the run then ends.
   */
  async recordClass(input: {
    customerId: string;
    claim: Claim;
    kind: RunClass;
  }): Promise<ClassAnswer> {
    const recorded = await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, input.customerId);
      await renewClaim(tx, input.claim);
      const [email] = await tx
        .select({
          id: dealerEmails.id,
          threadId: dealerEmails.threadId,
          fromAddress: dealerEmails.fromAddress,
          replyClass: dealerEmails.replyClass,
          dealerId: dealerThreads.dealerId,
          theirAddress: dealerThreads.theirAddress,
        })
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
            eq(dealerEmails.eventId, input.claim.eventId),
            eq(dealerEmails.customerId, input.customerId),
            eq(dealerEmails.direction, "in"),
          ),
        )
        .limit(1);
      if (!email) {
        return { status: "no_email" as const };
      }
      if (email.replyClass === "full_quote" && input.kind !== "opt_out") {
        return { status: "kept_full_quote" as const };
      }
      await tx
        .update(dealerEmails)
        .set({ replyClass: input.kind })
        .where(eq(dealerEmails.id, email.id));
      if (input.kind === "opt_out") {
        await tx
          .update(dealerThreads)
          .set({ status: "closed", closedAt: sql`now()`, closeReason: "opt_out" })
          .where(and(eq(dealerThreads.id, email.threadId), eq(dealerThreads.status, "open")));
      }
      await settleThreadReply(tx, input.customerId, email.threadId);
      return { status: "recorded" as const, email };
    });
    if (recorded.status !== "recorded") {
      return recorded;
    }
    if (input.kind === "opt_out") {
      // The no for every buyer, by piece 4's one function, after this thread's own write.
      await addDealerNo(this.deps.db, {
        dealerId: recorded.email.dealerId ?? undefined,
        address: recorded.email.theirAddress,
        reason: "opt_out",
        source: { customerId: input.customerId, emailId: recorded.email.id },
      });
    }
    return { status: "recorded", ended: input.kind === "opt_out" };
  }

  /** Settles a thread's reply after a run, as the owner (a quote recorded in it may pass). */
  settle(input: { customerId: string; threadId: string }): Promise<void> {
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, input.customerId);
      await settleThreadReply(tx, input.customerId, input.threadId);
    });
  }
}

/** How many dealer runs a thread's emails started in the 24 hours before `now`. */
async function runsInDay(tx: Tx, threadId: string, now: Date): Promise<number> {
  const since = new Date(now.getTime() - 86_400_000);
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(runs)
    .innerJoin(
      dealerEmails,
      and(eq(dealerEmails.eventId, runs.eventId), eq(dealerEmails.customerId, runs.customerId)),
    )
    .where(
      and(eq(dealerEmails.threadId, threadId), eq(runs.trust, "dealer"), gt(runs.startedAt, since)),
    );
  return Number(row?.count ?? 0);
}
