// An email to a dealer or a shipper as an action (docs/dealers.md, "The email as an action"):
// recorded once, approved only with the grant from policy, and sent once by the outbox. No
// address is ever taken from a payload, a tool or a model: the outbox writes From, To and the
// threading headers from the thread's row and its stored emails, here.

import { and, asc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { DealerEmailPayload } from "../actions/payloads.js";
import {
  allowClosingNote,
  type allowDealerEmail,
  allowDealerFollowUp,
  allowFirstDealerEmail,
  decideDealerReply,
} from "../agent/policy.js";
import { DefiniteFailure } from "../channels/types.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { type DealerReply, dealerEmails, dealerThreads, passes } from "../db/schema/pass.js";
import { actions, listings } from "../db/schema.js";
import { carName } from "../listings/wording.js";
import type { DealerOutreach } from "./outreach.js";
import { closingNote, type OutreachCar } from "./outreach-wording.js";
import { isSuppressed } from "./reach.js";
import { DEALER_DESK_MARKER, DEALER_STOP_MARKER, type DealerReplyKind } from "./reply-wording.js";
import { threadById } from "./threads.js";
import { type OutboundEmail, REFERENCES_MAX } from "./types.js";

/** Why an email to a dealer was not recorded. Fixed words, for the tool that asks (a later piece). */
export const DEALER_EMAIL_REFUSED = {
  off: "the dealer channel is off",
  thread: "the thread is not one of the buyer's",
  closed: "the thread is closed",
  outreach: "the Buying Pass does not allow dealer outreach for the buyer now",
  answers: "the email it answers is not in this thread",
  shape: "the email's subject or text is not in the form code sends",
  suppressed: "the dealer or its address asked not to be contacted",
  dailyCap: "the thread has had as many emails as it may in a day",
  unfit: "the chosen reply does not fit the email it answers",
} as const;

/** DEALER_EMAILS_PER_THREAD_PER_DAY's default, for a caller that does not pass the setting. */
export const DEALER_EMAILS_PER_DAY_DEFAULT = 3;

const DAY_MS = 86_400_000;

/**
 * How many emails of a thread are sent or being sent in the 24 hours before `now`, by their
 * actions: sending, sent, and unknown (which may have gone out), each by when it last moved, a
 * sent one by when it was sent. With `approved`, those approved and waiting count too, as the grant
 * counts them, so it cannot approve more than a day may send. `except` leaves one action out.
 */
export async function emailsInDay(
  tx: Tx,
  input: { threadId: string; now: Date; approved: boolean; except?: string | undefined },
): Promise<number> {
  const since = new Date(input.now.getTime() - DAY_MS);
  const statuses = input.approved
    ? (["approved", "sending", "sent", "unknown"] as const)
    : (["sending", "sent", "unknown"] as const);
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "email.send"),
        sql`${actions.payload} ->> 'threadId' = ${input.threadId}`,
        inArray(actions.status, [...statuses]),
        gt(sql`coalesce(${actions.sentAt}, ${actions.updatedAt})`, since),
        ...(input.except ? [ne(actions.id, input.except)] : []),
      ),
    );
  return Number(row?.count ?? 0);
}

export type DealerEmailRecord =
  | { status: "recorded"; action: ActionRow; created: boolean }
  | { status: "refused"; reason: (typeof DEALER_EMAIL_REFUSED)[keyof typeof DEALER_EMAIL_REFUSED] };

/**
 * Records one email in one of the buyer's threads as approved, when policy grants it: the channel
 * is on, the thread is the buyer's own and open, and outreach is allowed now. Call it in the
 * buyer's scope; it takes the buyer's lock first. The same key records one action.
 */
export async function recordDealerEmail(
  tx: Tx,
  deps: {
    outbox: Outbox;
    channelOn: boolean;
    outreach: DealerOutreach;
    /** DEALER_EMAILS_PER_THREAD_PER_DAY; DEALER_EMAILS_PER_DAY_DEFAULT when left out. */
    emailsPerDay?: number | undefined;
    /** The clock the day is counted on: the outbox's own when left out. */
    now?: Date | undefined;
  },
  input: {
    customerId: string;
    runId?: string | undefined;
    idempotencyKey: string;
    threadId: string;
    subject: string;
    text: string;
    answers?: string | undefined;
    /** For a dealer's run's reply: which of code's fixed replies it is. */
    replyKind?: DealerReplyKind | undefined;
    /** For a dealer's run's reply: why code found it does not fit the email, if it does not. */
    unfit?: string | undefined;
    /**
     * For a dealer's run's reply: true when code decided the reply asks the dealer about future
     * requests (futureQuestionDue in src/dealers/directory.ts), and the text carries the paragraph.
     */
    asksFuture?: boolean | undefined;
  },
): Promise<DealerEmailRecord> {
  await lockCustomer(tx, input.customerId);
  // A run's reply is never one of code's own emails: a first email, a follow-up and a closing
  // note each have a grant of their own (src/agent/policy.ts), and none is recorded here. The
  // input has no such field; this refuses one smuggled in past the type all the same.
  if ("codeKind" in input || "planDealerId" in input) {
    return { status: "refused", reason: DEALER_EMAIL_REFUSED.shape };
  }
  const payload = DealerEmailPayload.safeParse({
    threadId: input.threadId,
    subject: input.subject,
    text: input.text,
    ...(input.answers ? { answers: input.answers } : {}),
    ...(input.replyKind ? { replyKind: input.replyKind } : {}),
    ...(input.asksFuture === true ? { asksFuture: true } : {}),
  });
  if (!payload.success) {
    return { status: "refused", reason: DEALER_EMAIL_REFUSED.shape };
  }
  const thread = await threadById(tx, payload.data.threadId);
  const ownThread = thread !== undefined && thread.customerId === input.customerId;
  const outreachAllowed = ownThread && (await deps.outreach.mayContact(tx, input.customerId));
  // The dealer list's two facts, established by code: the dealer's no, and the day's count.
  const notSuppressed =
    ownThread &&
    !(await isSuppressed(tx, { dealerId: thread.dealerId, address: thread.theirAddress }));
  // The same key asked again is the same email, which the count must not hold against itself.
  const again = await deps.outbox.findByKey(tx, input.idempotencyKey);
  const underDailyCap =
    ownThread &&
    (await emailsInDay(tx, {
      threadId: thread.id,
      now: deps.now ?? deps.outbox.now(),
      approved: true,
      except: again?.id,
    })) < (deps.emailsPerDay ?? DEALER_EMAILS_PER_DAY_DEFAULT);
  // Policy decides (decideDealerReply): a dealer's run's reply that does not fit its email is
  // denied whatever the facts; otherwise the facts alone, as for any email to a dealer.
  const decision = decideDealerReply({
    unfit: input.unfit,
    facts: {
      channelOn: deps.channelOn,
      ownThread,
      threadOpen: thread?.status === "open",
      outreachAllowed,
      notSuppressed,
      underDailyCap,
    },
  });
  const grant = decision.decision === "allow" ? decision.grant : undefined;
  if (!grant) {
    return {
      status: "refused",
      reason:
        input.unfit !== undefined
          ? DEALER_EMAIL_REFUSED.unfit
          : !deps.channelOn
            ? DEALER_EMAIL_REFUSED.off
            : !ownThread
              ? DEALER_EMAIL_REFUSED.thread
              : thread?.status !== "open"
                ? DEALER_EMAIL_REFUSED.closed
                : !notSuppressed
                  ? DEALER_EMAIL_REFUSED.suppressed
                  : !outreachAllowed
                    ? DEALER_EMAIL_REFUSED.outreach
                    : DEALER_EMAIL_REFUSED.dailyCap,
    };
  }
  if (
    payload.data.answers &&
    !(await emailOfThread(tx, payload.data.threadId, payload.data.answers))
  ) {
    return { status: "refused", reason: DEALER_EMAIL_REFUSED.answers };
  }
  const { action, created } = await deps.outbox.record(tx, {
    customerId: input.customerId,
    runId: input.runId,
    kind: "email.send",
    idempotencyKey: input.idempotencyKey,
    payload: payload.data,
    status: "approved",
    grant,
  });
  return { status: "recorded", action, created };
}

async function emailOfThread(tx: Tx, threadId: string, emailId: string) {
  const [email] = await tx
    .select({ id: dealerEmails.id, messageId: dealerEmails.messageId })
    .from(dealerEmails)
    .where(and(eq(dealerEmails.id, emailId), eq(dealerEmails.threadId, threadId)))
    .limit(1);
  return email;
}

/**
 * The email an email.send action sends, written by code from the stored rows: From is the
 * thread's address, To the other side's, In-Reply-To the Message-ID of the email it answers (or,
 * when it names none, the thread's latest), and References the thread's Message-IDs, oldest
 * first: the first and the latest, REFERENCES_MAX in all. The stop link's marker in the text
 * (DEALER_STOP_MARKER) is replaced by the link of the thread's dealer that `stopLink` makes, which
 * is also the email's unsubscribeUrl; the payload, and so the stored email, keep the marker. An
 * email with the marker and no way to write its link (no `stopLink`, or a thread with no dealer) is
 * never sent with the marker in it. The Desk link's marker (DEALER_DESK_MARKER) is replaced the
 * same way by the thread's link that `deskLink` makes, and returned as deskUrl so the caller can
 * keep it out of an error. Anything that cannot be written is a DefiniteFailure, since
 * nothing has been offered to a provider. Call it in the buyer's scope.
 */
export async function dealerEmailFor(
  tx: Tx,
  payload: DealerEmailPayload,
  options: {
    stopLink?: ((dealerId: string) => string) | undefined;
    /** Makes the thread's Desk link (deskUrl in src/dealers/desk-link.ts), for its marker. */
    deskLink?: ((threadId: string) => string) | undefined;
  } = {},
): Promise<{
  email: OutboundEmail;
  thread: typeof dealerThreads.$inferSelect;
  /** The Desk link written into the email's words, when its marker was there. */
  deskUrl?: string | undefined;
}> {
  const thread = await threadById(tx, payload.threadId);
  if (!thread) {
    throw new DefiniteFailure("the email's thread is not one of the buyer's");
  }
  // The closing note alone goes into a closed thread: the end of the pass closed it in the same
  // transaction that recorded the note, and the outbox's claim held it to that (docs/dealers.md,
  // "The closing note").
  if (thread.status !== "open" && payload.codeKind !== "closing") {
    throw new DefiniteFailure("the email's thread was closed before it was sent");
  }
  const ids = await tx
    .select({ id: dealerEmails.id, messageId: dealerEmails.messageId })
    .from(dealerEmails)
    .where(and(eq(dealerEmails.threadId, thread.id), isNotNull(dealerEmails.messageId)))
    .orderBy(asc(dealerEmails.seq));
  let inReplyTo: string | undefined;
  if (payload.answers) {
    const answered = await emailOfThread(tx, thread.id, payload.answers);
    if (!answered) {
      throw new DefiniteFailure("the email it answers is not in its thread");
    }
    inReplyTo = answered.messageId ?? undefined;
  } else {
    inReplyTo = ids.at(-1)?.messageId ?? undefined;
  }
  const all = [...new Set(ids.map((row) => row.messageId as string))];
  const references =
    all.length <= REFERENCES_MAX ? all : [all[0] as string, ...all.slice(-(REFERENCES_MAX - 1))];
  let text = payload.text;
  let unsubscribeUrl: string | undefined;
  if (text.includes(DEALER_STOP_MARKER)) {
    if (!options.stopLink || !thread.dealerId) {
      throw new DefiniteFailure("the email's stop link cannot be written");
    }
    unsubscribeUrl = options.stopLink(thread.dealerId);
    text = text.replaceAll(DEALER_STOP_MARKER, unsubscribeUrl);
  }
  // The Desk link's marker (docs/desk.md), held as the stop link's is: an email that carries it
  // and has no way to write the link is never sent with the marker in it.
  let deskUrl: string | undefined;
  if (text.includes(DEALER_DESK_MARKER)) {
    if (!options.deskLink || thread.counterparty !== "dealer") {
      throw new DefiniteFailure("the email's quote form link cannot be written");
    }
    deskUrl = options.deskLink(thread.id);
    text = text.replaceAll(DEALER_DESK_MARKER, deskUrl);
  }
  return {
    deskUrl,
    thread,
    email: {
      from: thread.ourAddress,
      to: thread.theirAddress,
      counterparty: thread.counterparty,
      subject: payload.subject,
      text,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references.length > 0 ? { references } : {}),
      ...(unsubscribeUrl ? { unsubscribeUrl } : {}),
    },
  };
}

// Code's own emails (docs/dealers.md, "Sending the first emails", "Following up and no reply" and
// "The closing note"): the first email of a plan the buyer approved, a follow-up, and the closing
// note when a pass ends. Each is written in code's fixed words (src/dealers/outreach-wording.ts),
// carries its codeKind, and is recorded as approved only with the grant of its own kind, from the
// facts the caller found under the buyer's lock. Nothing a model wrote is among them.

type ThreadRow = typeof dealerThreads.$inferSelect;

/** The six facts every email to a dealer in an open thread of a live pass rests on. */
export type OpenThreadFacts = Parameters<typeof allowDealerEmail>[0];

/**
 * The six facts of an email in one of the buyer's threads, as recordDealerEmail finds them: the
 * channel is on, the thread is the buyer's own dealer thread and open, the pass allows outreach now,
 * neither the dealer nor its address said no, and the thread is under the day's cap (the same key
 * asked again not counted against itself). Call it under the buyer's lock.
 */
export async function openThreadFacts(
  tx: Tx,
  deps: {
    outbox: Outbox;
    channelOn: boolean;
    outreach: DealerOutreach;
    emailsPerDay?: number | undefined;
    now: Date;
  },
  input: { customerId: string; thread: ThreadRow | undefined; idempotencyKey: string },
): Promise<OpenThreadFacts> {
  const thread = input.thread;
  const ownThread =
    thread !== undefined &&
    thread.customerId === input.customerId &&
    thread.counterparty === "dealer";
  const outreachAllowed = ownThread && (await deps.outreach.mayContact(tx, input.customerId));
  const notSuppressed =
    ownThread &&
    !(await isSuppressed(tx, { dealerId: thread.dealerId, address: thread.theirAddress }));
  const again = await deps.outbox.findByKey(tx, input.idempotencyKey);
  const underDailyCap =
    ownThread &&
    (await emailsInDay(tx, {
      threadId: thread.id,
      now: deps.now,
      approved: true,
      except: again?.id,
    })) < (deps.emailsPerDay ?? DEALER_EMAILS_PER_DAY_DEFAULT);
  return {
    channelOn: deps.channelOn,
    ownThread,
    threadOpen: ownThread && thread.status === "open",
    outreachAllowed,
    notSuppressed,
    underDailyCap,
  };
}

/** One of code's own emails, with the facts its kind's grant is decided from. */
export type CodeEmail =
  | {
      codeKind: "first";
      /** The row of the buyer's approved plan it is recorded for (pass_plan_dealers). */
      planDealerId: string;
      facts: Parameters<typeof allowFirstDealerEmail>[0];
    }
  | { codeKind: "follow_up"; facts: Parameters<typeof allowDealerFollowUp>[0] }
  | { codeKind: "closing"; facts: Parameters<typeof allowClosingNote>[0] };

export type CodeEmailRecord =
  | { status: "recorded"; action: ActionRow; created: boolean }
  | { status: "refused"; reason: "denied" | "shape" };

/**
 * Records one of code's own emails in one of the buyer's threads, as approved, only with the grant
 * of its kind: allowFirstDealerEmail, allowDealerFollowUp or allowClosingNote, each decided from
 * the facts given. The subject and text are code's fixed words, held to DealerEmailPayload. The
 * same key records one action. Call it in the transaction that found the facts, which holds the
 * buyer's lock; it writes only the action.
 */
export async function recordCodeEmail(
  tx: Tx,
  outbox: Outbox,
  input: {
    customerId: string;
    idempotencyKey: string;
    threadId: string;
    subject: string;
    text: string;
  } & CodeEmail,
): Promise<CodeEmailRecord> {
  const grant =
    input.codeKind === "first"
      ? allowFirstDealerEmail(input.facts)
      : input.codeKind === "follow_up"
        ? allowDealerFollowUp(input.facts)
        : allowClosingNote(input.facts);
  if (!grant) {
    return { status: "refused", reason: "denied" };
  }
  const payload = DealerEmailPayload.safeParse({
    threadId: input.threadId,
    subject: input.subject,
    text: input.text,
    codeKind: input.codeKind,
    ...(input.codeKind === "first" ? { planDealerId: input.planDealerId } : {}),
  });
  if (!payload.success) {
    return { status: "refused", reason: "shape" };
  }
  const { action, created } = await outbox.record(tx, {
    customerId: input.customerId,
    kind: "email.send",
    idempotencyKey: input.idempotencyKey,
    payload: payload.data,
    status: "approved",
    grant,
  });
  return { status: "recorded", action, created };
}

/** The key of the first email to one dealer of a plan: one for the plan's row, ever. */
export function firstEmailKey(planDealerId: string): string {
  return idempotencyKey("pass-first-email", planDealerId);
}

/** The key of a thread's follow-up, by its number from 1. */
export function followUpKey(threadId: string, number: number): string {
  return idempotencyKey("pass-follow-up", threadId, number);
}

/** The key of a thread's one closing note. */
export function closingNoteKey(threadId: string): string {
  return idempotencyKey("pass-closing-note", threadId);
}

/**
 * The replies that mean a dealer is in conversation when its pass ends (docs/dealers.md, "The
 * closing note"): every class a dealer's answer gives a thread but a no and a sold car. A thread
 * with no reply (never answered, or only mail no run classed), "no_reply", "opt_out" and "car_gone"
 * gets no note.
 */
export const IN_CONVERSATION: readonly DealerReply[] = [
  "full_quote",
  "partial_price",
  "asked_for_phone_or_call",
  "asked_to_text",
  "visit_required",
  "wrong_car",
  "quote_in_attachment",
  "needs_free_text",
  "asked_about_ambaron",
];

/**
 * The car an email code writes names, from the buyer's stored row: carName's words, the stock
 * number and the VIN, and whether it is for sale as the check reads one (isForSale in
 * src/searches/check.ts) and not marked gone. Undefined when the row is gone or not the buyer's.
 */
export async function outreachCarOf(
  tx: Tx,
  customerId: string,
  listingId: string | null,
): Promise<(OutreachCar & { forSale: boolean }) | undefined> {
  if (!listingId) {
    return undefined;
  }
  const [row] = await tx
    .select({
      year: listings.year,
      make: listings.make,
      model: listings.model,
      trim: listings.trim,
      stockNumber: listings.stockNumber,
      vin: listings.vin,
      status: listings.status,
      inventoryStatus: listings.inventoryStatus,
    })
    .from(listings)
    .where(and(eq(listings.id, listingId), eq(listings.customerId, customerId)))
    .limit(1);
  if (!row) {
    return undefined;
  }
  const inventory = row.inventoryStatus?.toLowerCase();
  return {
    car: carName(row),
    stockNumber: row.stockNumber,
    vin: row.vin,
    forSale: row.status !== "gone" && (inventory === undefined || inventory === "active"),
  };
}

/**
 * The subject of a thread's first email, as code recorded it from the approved plan, or "" when the
 * thread has none (replySubject then writes the request's own words with the car).
 */
export async function firstSubjectOf(
  tx: Tx,
  customerId: string,
  threadId: string,
): Promise<string> {
  const [first] = await tx
    .select({ payload: actions.payload })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "email.send"),
        sql`${actions.payload} ->> 'threadId' = ${threadId}`,
        sql`${actions.payload} ->> 'codeKind' = 'first'`,
      ),
    )
    .orderBy(asc(actions.createdAt))
    .limit(1);
  const subject = (first?.payload as { subject?: unknown } | undefined)?.subject;
  return typeof subject === "string" ? subject : "";
}

/** What records the dealers' closing notes when a pass ends (recordClosingNotes in pass-store.ts). */
export type ClosingNoteRecorder = (
  tx: Tx,
  input: { customerId: string; passId: string; threadIds: readonly string[] },
) => Promise<void>;

/**
 * The closing notes of a pass that ends (docs/dealers.md, "The closing note"), recorded in the
 * owner-role transaction that ended it, after every open thread of the buyer's was closed: for each
 * thread it closed that is a dealer's and in conversation, one email.send with codeKind "closing",
 * as approved with allowClosingNote's grant, keyed from the thread. Nothing dispatches it: the
 * outbox's sweep of approved actions sends it within minutes, at any hour, through the claim's one
 * exception for a closed thread of a pass just ended. No dealer's or address's lock is taken here:
 * this transaction already holds the buyer's closed threads, which a dealer's no may be waiting to
 * close, so the no is read here and again at the claim, under the locks.
 */
export function closingNoteRecorder(deps: {
  outbox: Outbox;
  channelOn: boolean;
}): ClosingNoteRecorder {
  return async (tx, input) => {
    const [ended] = await tx
      .select({ endedJustNow: sql<boolean>`${passes.endedAt} = now()` })
      .from(passes)
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.customerId, input.customerId),
          eq(passes.status, "ended"),
        ),
      )
      .limit(1);
    for (const threadId of input.threadIds) {
      const [found] = await tx
        .select({
          row: dealerThreads,
          // Set from now() in this same transaction by endLivePass, as the pass's end was.
          closedJustNow: sql<boolean>`${dealerThreads.closedAt} = now()`,
        })
        .from(dealerThreads)
        .where(and(eq(dealerThreads.id, threadId), eq(dealerThreads.customerId, input.customerId)))
        .limit(1);
      const thread = found?.row;
      if (thread?.counterparty !== "dealer") {
        continue;
      }
      const car = await outreachCarOf(tx, input.customerId, thread.listingId);
      if (!car) {
        // No stored car to name, and so no note (the listings sweep keeps a live pass's cars).
        continue;
      }
      const note = closingNote({
        ...car,
        firstSubject: await firstSubjectOf(tx, input.customerId, thread.id),
      });
      await recordCodeEmail(tx, deps.outbox, {
        customerId: input.customerId,
        idempotencyKey: closingNoteKey(thread.id),
        threadId: thread.id,
        subject: note.subject,
        text: note.text,
        codeKind: "closing",
        facts: {
          channelOn: deps.channelOn,
          ownThread: thread.dealerId !== null,
          passEndedJustNow: ended?.endedJustNow === true,
          closedByThePassEnd:
            thread.status === "closed" &&
            thread.closeReason === null &&
            thread.passId === input.passId &&
            found?.closedJustNow === true,
          inConversation: thread.reply !== null && IN_CONVERSATION.includes(thread.reply),
          notSuppressed: !(await isSuppressed(tx, {
            dealerId: thread.dealerId,
            address: thread.theirAddress,
          })),
        },
      });
    }
  };
}
