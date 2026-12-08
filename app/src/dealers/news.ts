// News for the buyer from a dealer's run (docs/dealers.md, "A dealer's run", rule 9), as the owner
// role: a row for each piece of news, the text that carries it recorded in the same transaction
// when it may go now, and housekeeping's sending of what waited. A text from a dealer's run is one
// the buyer did not ask for at that moment, so it takes the alerts' path: it is tagged `unasked`,
// so the outbox holds it at the claim for STOP and quiet hours (docs/alerts.md, rule 11, which
// also says what that path cannot do); it is recorded only outside quiet hours and the ten minutes
// before them, as an alert is; and at most PASS_NEWS_PER_DAY go on a calendar day of the buyer's,
// apart from the alerts' cap, counted again for the day the text is sent. Pacing by the texting
// provider's word on the buyer's chat holds it as newsWaitsOnPacing says.
//
// A row knows where its text stands (waiting, queued, sent, unknown). A text held, expired or
// refused puts its rows back to waiting, offered again under a new action key; a text whose
// outcome is unknown is never offered again. News is never lost by being recorded.
//
// News of a dealer's text (dealer_texted, once a thread a UTC day) and of a call to a dealer
// (dealer_called, once a call) is recorded here too, by the texts' desk and the call's hand-on in
// their own owner transactions (docs/dealers.md, "News of a dealer's text or call"): the same
// states, holds and cap, its words written from stored rows when its text is queued.
//
// The run role may read news and write none: every write is here, on the architecture test's list
// of systemRun users.

import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type ActionRow, type Outbox, STALE_REASON, UNASKED_HELD } from "../actions/outbox.js";
import { DealerEmailPayload } from "../actions/payloads.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { END_QUESTION_HOURS } from "../billing/pass-store.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  type DealerEmailClass,
  type DealerNewsKind,
  type DealerNewsState,
  type DealerNewsTopic,
  type DealerReply,
  dealerEmails,
  dealerNews,
  dealerReplyAsks,
  dealers,
  dealerThreads,
  passes,
  passPlanDealers,
} from "../db/schema/pass.js";
import { voiceCalls } from "../db/schema/reaching.js";
import { actions, customers, listings, messages } from "../db/schema.js";
import { type Claim, customerScope, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { carName } from "../listings/wording.js";
import { DEFAULT_PACING, type PacingSettings, pacingNow, storedPacing } from "../timers/pacing.js";
import { DEFAULT_TIMEZONE, mustWait, type TimerSettings } from "../timers/settings.js";
import { passNewsToday } from "../timers/unasked.js";
import { offerLineFor } from "./moves.js";
import { askQuestionText } from "./negotiation-wording.js";
import {
  dealerCallSentence,
  NEWS_PER_TEXT,
  type NewsFacts,
  newsTexts,
  type SecondWaveNumbers,
  type StoredCall,
} from "./news-wording.js";
import { currentQuote, passes as quotePasses } from "./quote-facts.js";
import { type StoredQuote, threadQuotes } from "./quote-store.js";
import { quoteText } from "./quote-wording.js";
import type { ReplyAsks } from "./reply-asks.js";
import type { DealerReplyKind } from "./reply-wording.js";

/** Why news was kept to send later, in fixed words. */
export const NEWS_HELD = {
  off: "the buyer turned unasked texts off",
  quiet: "it is the buyer's quiet hours, or nearly",
  paced: "pacing by the texting provider's word on the buyer's chat holds it",
  cap: "the buyer has had as many texts of news as they may today",
  question: "another question waits for the buyer's YES or NO, or this one's draft no longer does",
} as const;

/** Why a run's news was refused, in fixed words. */
export const NEWS_REFUSED = {
  unclassed: "the email has no class yet",
  noFact: "the email's class does not say what this news says",
} as const;

/**
 * The classes each kind of news needs the run's email to have, so that a factual notice rests on
 * what the run recorded. needs_buyer needs only a class that is not the dealer's no and not one
 * of NEVER_FOR_THE_BUYER.
 */
const NEWS_NEEDS: Record<
  Exclude<
    DealerNewsKind,
    "quote_arrived" | "second_wave" | "reply_question" | "dealer_texted" | "dealer_called"
  >,
  readonly DealerEmailClass[] | "any"
> = {
  asked_to_talk: ["asked_for_phone_or_call", "asked_to_text"],
  car_gone: ["car_gone"],
  wrong_car: ["wrong_car"],
  visit_required: ["visit_required"],
  quote_in_attachment: ["quote_in_attachment"],
  needs_buyer: "any",
};

/**
 * Classes no question for the buyer is ever recorded for. A dealer asking who Ambaron is, whether
 * the buyer is real or who pays is answered by code's own reply (about_ambaron), and the buyer is
 * texted nothing for it (docs/dealers.md, "A dealer's run"): a rule line alone held that before.
 */
const NEVER_FOR_THE_BUYER: readonly DealerEmailClass[] = ["asked_about_ambaron"];

/** The reply to the dealer that a piece of news may say was sent, by the news's kind. */
const MATCHING_REPLY: Partial<Record<DealerNewsKind, DealerReplyKind>> = {
  asked_to_talk: "email_only",
  wrong_car: "this_car",
  visit_required: "ask_again",
  quote_in_attachment: "in_the_email",
  needs_buyer: "passed_on",
};

export type NewsAnswer =
  /** Stored, and its text recorded to go now. */
  | { status: "texted"; action: ActionRow }
  /** Stored, and kept to send when it may. */
  | { status: "held"; reason: (typeof NEWS_HELD)[keyof typeof NEWS_HELD] }
  /** Already stored for this email and kind: where it stands. */
  | { status: "already"; state: DealerNewsState }
  /** Refused: the email is not classed, or its class does not support this news. */
  | { status: "refused"; reason: (typeof NEWS_REFUSED)[keyof typeof NEWS_REFUSED] }
  /** The run has no email of its own in this thread. */
  | { status: "no_email" };

type NewsRow = typeof dealerNews.$inferSelect;

/**
 * The numbers the second wave's news states, from the plan the thread was asked under: how many
 * dealers the plan put in each wave, and the setting. Undefined when no row of a plan names the
 * thread, and the news then says it without numbers.
 */
async function secondWaveNumbers(
  tx: Tx,
  threadId: string,
  minQuotes: number,
): Promise<SecondWaveNumbers | undefined> {
  const [asked] = await tx
    .select({ planId: passPlanDealers.planId })
    .from(passPlanDealers)
    .where(eq(passPlanDealers.threadId, threadId))
    .limit(1);
  if (!asked) {
    return undefined;
  }
  const waves = await tx
    .select({ wave: passPlanDealers.wave, dealers: count() })
    .from(passPlanDealers)
    .where(eq(passPlanDealers.planId, asked.planId))
    .groupBy(passPlanDealers.wave);
  const firstCount = waves.find((one) => one.wave === 1)?.dealers ?? 0;
  const secondCount = waves.find((one) => one.wave === 2)?.dealers ?? 0;
  return firstCount > 0 && secondCount > 0 ? { minQuotes, firstCount, secondCount } : undefined;
}

/** The buyer's thread with Ambaron: the conversation of their latest message, by their id. */
async function buyerConversation(tx: Tx, customerId: string): Promise<string | undefined> {
  const [latest] = await tx
    .select({ conversationId: messages.conversationId })
    .from(messages)
    .where(and(eq(messages.customerId, customerId), eq(messages.direction, "in")))
    .orderBy(desc(messages.seq))
    .limit(1);
  return latest?.conversationId;
}

/** What names a thread's news: its dealer, its car and the car's page, from stored rows. */
export async function threadNames(tx: Tx, customerId: string, threadId: string) {
  const [row] = await tx
    .select({
      dealerName: dealers.name,
      listingDealer: listings.dealerName,
      year: listings.year,
      make: listings.make,
      model: listings.model,
      trim: listings.trim,
      pageUrl: listings.pageUrl,
      status: dealerThreads.status,
    })
    .from(dealerThreads)
    .leftJoin(dealers, eq(dealers.id, dealerThreads.dealerId))
    .leftJoin(
      listings,
      and(
        eq(listings.id, dealerThreads.listingId),
        eq(listings.customerId, dealerThreads.customerId),
      ),
    )
    .where(and(eq(dealerThreads.id, threadId), eq(dealerThreads.customerId, customerId)))
    .limit(1);
  const car =
    row?.year && row.make && row.model
      ? carName({ year: row.year, make: row.make, model: row.model, trim: row.trim })
      : null;
  return {
    dealer: row?.dealerName ?? row?.listingDealer ?? "The dealer",
    car,
    pageUrl: row?.pageUrl ?? null,
    /** Whether the thread is open now. */
    open: row?.status === "open",
  };
}

/** The offer line for a quote's news, as NewsFacts carries it, or nothing. */
async function offerOf(
  tx: Tx,
  input: { customerId: string; threadId: string; quoteId: string },
): Promise<{ offer?: string }> {
  const offer = await offerLineFor(tx, input);
  return offer ? { offer } : {};
}

/** The quote of an email that a quote's news is about: the latest reading that passes from its words. */
function newsQuoteOf(quotes: readonly StoredQuote[], emailId: string): StoredQuote | undefined {
  return quotes
    .filter(
      (quote) =>
        quote.emailId === emailId && quotePasses(quote) && quote.sourceCheck === "amounts_in_text",
    )
    .sort((a, b) => b.seq - a.seq)[0];
}

/**
 * Whether the reply of this kind to the email was recorded as sent: the run's reply action, by its
 * key, with that kind and the status "sent". Recorded, skipped, failed or unknown is not sent.
 */
async function replySent(tx: Tx, eventId: string | null, kind: DealerReplyKind | undefined) {
  if (!eventId || !kind) {
    return false;
  }
  const [reply] = await tx
    .select({ status: actions.status, payload: actions.payload })
    .from(actions)
    .where(eq(actions.idempotencyKey, idempotencyKey("dealer_reply", eventId)))
    .limit(1);
  return reply?.status === "sent" && (reply.payload as { replyKind?: unknown }).replyKind === kind;
}

/** The UTC day of an instant, as "2026-12-08": the ref of a dealer_texted row. */
export function newsDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Whether code's answer to a dealer's text in this thread, the one that asks for the price in
 * writing (a dealer_text.send of kind "answer"), was recorded as sent on the row's UTC day: an
 * answer is recorded only for a dealer's text, in the step that stores it, so one sent that day
 * followed the dealer's text. Recorded, held by the day's cap, failed or unknown is not sent.
 */
async function textAnswerSent(tx: Tx, row: NewsRow): Promise<boolean> {
  if (!row.ref) {
    return false;
  }
  const from = new Date(`${row.ref}T00:00:00.000Z`);
  if (Number.isNaN(from.getTime())) {
    return false;
  }
  const to = new Date(from.getTime() + 24 * 3_600_000);
  const [answer] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, row.customerId),
        eq(actions.kind, "dealer_text.send"),
        eq(actions.status, "sent"),
        sql`${actions.payload} ->> 'threadId' = ${row.threadId}`,
        sql`${actions.payload} ->> 'textKind' = 'answer'`,
        sql`${actions.createdAt} >= ${from.toISOString()}::timestamptz`,
        sql`${actions.createdAt} < ${to.toISOString()}::timestamptz`,
      ),
    )
    .limit(1);
  return answer !== undefined;
}

/** A dealer_called row's call, as its sentence needs it, or undefined once the call's row is gone. */
async function storedCallOf(tx: Tx, row: NewsRow): Promise<StoredCall | undefined> {
  if (row.kind !== "dealer_called" || !row.ref) {
    return undefined;
  }
  const [call] = await tx
    .select({
      status: voiceCalls.status,
      outcome: voiceCalls.outcome,
      refusal: voiceCalls.refusal,
      approvedAt: voiceCalls.approvedAt,
    })
    .from(voiceCalls)
    .where(
      and(
        sql`${voiceCalls.id}::text = ${row.ref}`,
        eq(voiceCalls.customerId, row.customerId),
        eq(voiceCalls.threadId, row.threadId),
      ),
    )
    .limit(1);
  return call
    ? {
        status: call.status,
        outcome: call.outcome as StoredCall["outcome"],
        refusal: call.refusal,
        approved: call.approvedAt !== null,
      }
    : undefined;
}

/**
 * Drops, unsent, the rows of news there is nothing true to say for: a dealer_called row whose call
 * is gone, or whose call has no sentence (dealerCallSentence). The rest, in their order.
 */
async function withoutDropped(tx: Tx, rows: readonly NewsRow[]): Promise<NewsRow[]> {
  const kept: NewsRow[] = [];
  for (const row of rows) {
    if (row.kind === "dealer_called") {
      const call = await storedCallOf(tx, row);
      if (!call || dealerCallSentence("", call, false) === undefined) {
        await tx
          .delete(dealerNews)
          .where(and(eq(dealerNews.id, row.id), eq(dealerNews.state, "waiting")));
        continue;
      }
    }
    kept.push(row);
  }
  return kept;
}

/** Why the outbox ended a text unsent before reaching the provider: its fixed words. */
const HELD_BEFORE_THE_PROVIDER = [...Object.values(UNASKED_HELD), STALE_REASON];

/**
 * Moves the news whose text has an outcome to where it now stands: sent; unknown, never offered
 * again; or back to waiting, to be offered again under a new key: at once when the outbox held
 * the text before the provider (STOP, quiet hours, the day's cap, too long waiting) or it was
 * cancelled; and only after the buyer's next text when the provider refused it (an opt-out the
 * provider holds, or any other definite refusal), so news never goes back by itself to a number
 * the provider turned away. For one buyer, or for every buyer as the owner when none is named.
 */
export async function settleQueuedNews(tx: Tx, customerId?: string): Promise<void> {
  const whose = customerId ? sql`and n.customer_id = ${customerId}` : sql``;
  const held = sql.join(
    HELD_BEFORE_THE_PROVIDER.map((reason) => sql`${reason}`),
    sql`, `,
  );
  await tx.execute(sql`update ${dealerNews} n set state = 'sent' from ${actions} a
    where a.id = n.action_id and n.state = 'queued' and a.status = 'sent' ${whose}`);
  await tx.execute(sql`update ${dealerNews} n set state = 'unknown' from ${actions} a
    where a.id = n.action_id and n.state = 'queued' and a.status = 'unknown' ${whose}`);
  await tx.execute(sql`update ${dealerNews} n set state = 'waiting', action_id = null,
      refused_at = case when a.status = 'failed' and coalesce(a.error, '') not in (${held})
        then a.updated_at else null end
    from ${actions} a
    where a.id = n.action_id and n.state = 'queued' and a.status in ('failed', 'cancelled')
      ${whose}`);
}

/**
 * Whether a waiting row may be offered now: it was never refused by the provider, or the buyer
 * has texted since it was.
 */
const offerable = sql`(${dealerNews.refusedAt} is null or exists (select 1 from ${messages} m
  where m.customer_id = ${dealerNews.customerId} and m.direction = 'in'
    and m.created_at > ${dealerNews.refusedAt}))`;

/**
 * Whether a waiting row is live as far as its kind goes: every kind is but a drafted reply's
 * question, which is live only while its draft's ask waits and its question has not gone (a
 * buyer's YES or NO before it went is the model's, and sends nothing). A question whose ask
 * expired, was voided or was answered stays waiting, never offered, and a text recorded for it
 * and not yet sent is cancelled with the ask (ReplyAsks.settle).
 */
const questionLive = sql`(${dealerNews.kind} <> 'reply_question' or exists (
  select 1 from ${dealerReplyAsks} q left join ${actions} qa on qa.id = q.question_action_id
  where q.customer_id = ${dealerNews.customerId} and q.basis_email_id = ${dealerNews.emailId}
    and q.kind = 'draft' and q.state = 'waiting'
    and (q.question_action_id is null or qa.status in ('failed', 'cancelled'))))`;

/** The waiting ask of a draft whose question this row is, while the row is live (questionLive). */
async function liveDraftAsk(tx: Tx, row: NewsRow) {
  if (row.kind !== "reply_question" || !row.emailId) {
    return undefined;
  }
  const [ask] = await tx
    .select()
    .from(dealerReplyAsks)
    .leftJoin(actions, eq(actions.id, dealerReplyAsks.questionActionId))
    .where(
      and(
        eq(dealerReplyAsks.customerId, row.customerId),
        eq(dealerReplyAsks.basisEmailId, row.emailId),
        eq(dealerReplyAsks.kind, "draft"),
        eq(dealerReplyAsks.state, "waiting"),
        sql`(${dealerReplyAsks.questionActionId} is null or ${actions.status} in ('failed', 'cancelled'))`,
      ),
    )
    .limit(1);
  return ask?.dealer_reply_asks;
}

/**
 * Whether another question waits for the buyer's whole-message YES or NO, so that a drafted
 * reply's question must wait: the pass's question whether to end it (end_buying_pass), while it can
 * still be answered, which the gates read before a reply's. Another reply's question cannot wait
 * beside this one's ask: one ask waits for a buyer at a time (dealer_reply_asks_one_waiting).
 */
async function otherQuestionOpen(tx: Tx, customerId: string, now: Date): Promise<boolean> {
  const [asked] = await tx
    .select({ at: passes.endAskedAt })
    .from(passes)
    .where(
      and(
        eq(passes.customerId, customerId),
        eq(passes.status, "live"),
        sql`${passes.endAskedReason} is not null`,
      ),
    )
    .limit(1);
  return (
    asked !== undefined &&
    (asked.at === null || now.getTime() - asked.at.getTime() < END_QUESTION_HOURS * 3_600_000)
  );
}

/** The words of a drafted reply's question, written now from its stored email (askQuestionText). */
async function draftQuestionText(
  tx: Tx,
  ask: typeof dealerReplyAsks.$inferSelect,
): Promise<string> {
  const [email] = await tx
    .select({ payload: actions.payload })
    .from(actions)
    .where(and(eq(actions.id, ask.actionId), eq(actions.customerId, ask.customerId)))
    .limit(1);
  const text = DealerEmailPayload.safeParse(email?.payload).data?.text ?? "";
  const names = await threadNames(tx, ask.customerId, ask.threadId);
  return askQuestionText({ dealer: names.dealer, car: names.car, emailText: text });
}

/**
 * Whether pacing (docs/alerts.md, rule 13) holds a text of news from a dealer's run now, from the
 * buyer's stored rows, read under their lock.
 *
 * THE CHOICE HERE IS WAITING FOR CAMERON: whether a paying buyer's news from dealers is paced like
 * an alert has been put to him. Until he answers, this is the lead's recommendation: such news
 * does not wait on the ladder's rungs (the wait before a follow-up, the "still looking?" question,
 * the silence after it), because the buyer paid for it and asked for it; it is held only while the
 * stored status of the buyer's chat is critical or opted_out, the two statuses that hold every
 * unasked text. The ladder still counts it among the buyer's unasked texts (pacingNow counts every
 * sent text tagged unasked), so alerts slow down for a buyer who answers none of it. Held news goes
 * back to waiting, as for STOP and quiet hours, and goes once a later reading lifts the status,
 * which the answer to the buyer's next text brings. The outbox's claim holds the same two statuses
 * for every unasked text (holdUnasked, UNASKED_HELD.paced).
 *
 * To pace such news like an alert instead, the one line marked below becomes:
 *   return pacing.state !== "open" || status === "critical";
 * (a critical status already makes the ladder silent, so the second half changes nothing then).
 */
export async function newsWaitsOnPacing(
  tx: Tx,
  input: { customerId: string; timezone: string; now: Date },
  settings: PacingSettings,
): Promise<boolean> {
  const pacing = await pacingNow(tx, input, settings);
  const { status } = await storedPacing(tx, input.customerId);
  // The owner's choice, one line: see above.
  return pacing.state === "opted_out" || status === "critical";
}

/** Records and sends the buyer's news from dealers' runs, as the owner. */
export class DealerNewsDesk {
  constructor(
    private readonly deps: {
      db: Db;
      clock: Clock;
      outbox: Outbox;
      timerSettings: TimerSettings;
      /** PASS_NEWS_PER_DAY. */
      newsPerDay: number;
      /** PASS_SECOND_WAVE_MIN_QUOTES, which the second wave's news states. */
      secondWaveMinQuotes: number;
      /** PACING_FIRST_DAYS and the rest, for newsWaitsOnPacing. Left out, their defaults. */
      pacing?: PacingSettings | undefined;
      /**
       * The drafted replies' asks, which a reply_question's text is bound to as it is recorded.
       * Left out (the dealer channel off, so no draft is stored), no such question is sent.
       */
      asks?: Pick<ReplyAsks, "bindQuestion"> | undefined;
    },
  ) {}

  /**
   * Whether a text of news may be recorded for the buyer now, or why not, by the same tests an
   * alert is recorded under: unasked texts on, not quiet hours nor the ten minutes before them,
   * pacing as newsWaitsOnPacing says, and the day's news under its cap. Under the buyer's lock.
   */
  private async mayTextNow(tx: Tx, customerId: string, now: Date) {
    const [buyer] = await tx
      .select({ unaskedOffAt: customers.unaskedOffAt, timezone: customers.timezone })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    if (!buyer || buyer.unaskedOffAt) {
      return NEWS_HELD.off;
    }
    const timezone = buyer.timezone ?? DEFAULT_TIMEZONE;
    if (mustWait(now, timezone, this.deps.timerSettings)) {
      return NEWS_HELD.quiet;
    }
    if (
      await newsWaitsOnPacing(tx, { customerId, timezone, now }, this.deps.pacing ?? DEFAULT_PACING)
    ) {
      return NEWS_HELD.paced;
    }
    if ((await passNewsToday(tx, { customerId, timezone, now })) >= this.deps.newsPerDay) {
      return NEWS_HELD.cap;
    }
    return undefined;
  }

  /**
   * The ask a drafted reply's question row is for, when the question may go now besides
   * mayTextNow: its ask still waits with no question gone another way, no other question waits for
   * the buyer (otherQuestionOpen), and asks are wired here. Under the buyer's lock.
   */
  private async questionMayGo(tx: Tx, row: NewsRow, now: Date) {
    if (!this.deps.asks || row.kind !== "reply_question") {
      return undefined;
    }
    const ask = await liveDraftAsk(tx, row);
    if (!ask || (await otherQuestionOpen(tx, row.customerId, now))) {
      return undefined;
    }
    return ask;
  }

  /** The words of these rows of news, oldest first, each named from stored rows. */
  private async textOf(
    tx: Tx,
    customerId: string,
    rows: readonly NewsRow[],
    now: Date,
  ): Promise<string> {
    const facts: NewsFacts[] = [];
    for (const row of rows) {
      const names = await threadNames(tx, customerId, row.threadId);
      // The second wave's news is about no email: only the other kinds read theirs.
      const [email] = row.emailId
        ? await tx
            .select({ eventId: dealerEmails.eventId, replyClass: dealerEmails.replyClass })
            .from(dealerEmails)
            .where(eq(dealerEmails.id, row.emailId))
            .limit(1)
        : [];
      const secondWave =
        row.kind === "second_wave"
          ? await secondWaveNumbers(tx, row.threadId, this.deps.secondWaveMinQuotes)
          : undefined;
      const quote =
        row.kind === "quote_arrived" && row.quoteId
          ? (await threadQuotes(tx, row.threadId)).find((one) => one.id === row.quoteId)
          : undefined;
      // A drafted reply's question: the whole question, from its ask's stored email.
      const ask = await liveDraftAsk(tx, row);
      const question = ask ? await draftQuestionText(tx, ask) : undefined;
      facts.push({
        ...(question !== undefined ? { question } : {}),
        kind: row.kind,
        topic: row.topic,
        dealer: names.dealer,
        car: names.car,
        pageUrl: names.pageUrl,
        byText: email?.replyClass === "asked_to_text",
        replySent:
          row.kind === "dealer_texted"
            ? await textAnswerSent(tx, row)
            : await replySent(tx, email?.eventId ?? null, MATCHING_REPLY[row.kind]),
        ...(row.kind === "dealer_called"
          ? { call: await storedCallOf(tx, row), threadOpen: names.open }
          : {}),
        ...(quote
          ? { quoteCard: quoteText({ dealer: names.dealer, car: names.car, quote }, now) }
          : {}),
        // "Ambaron offers, buyer says go": the one move the stored quotes support, if any.
        ...(quote && row.kind === "quote_arrived"
          ? await offerOf(tx, { customerId, threadId: row.threadId, quoteId: quote.id })
          : {}),
        ...(secondWave ? { secondWave } : {}),
      });
    }
    return newsTexts(facts);
  }

  /**
   * Records the text that carries these rows and marks them queued with it, under a key of the
   * rows and their tries, so a text offered again after one was held is a new action. Under the
   * buyer's lock.
   */
  private async queue(
    tx: Tx,
    input: {
      customerId: string;
      conversationId: string;
      runId?: string | undefined;
      rows: readonly NewsRow[];
      now: Date;
    },
  ): Promise<ActionRow> {
    const body = await this.textOf(tx, input.customerId, input.rows, input.now);
    // A drafted reply's question is sent alone, and only once its ask is read live (questionMayGo).
    const asks = input.rows.flatMap((row) => (row.kind === "reply_question" ? [row] : []));
    if (asks.length > 0 && input.rows.length !== 1) {
      throw new Error("a drafted reply's question is sent alone");
    }
    const ask = asks[0] ? await liveDraftAsk(tx, asks[0]) : undefined;
    if (asks[0] && (!ask || !this.deps.asks)) {
      throw new Error("a drafted reply's question is sent only while its ask waits");
    }
    const { action } = await this.deps.outbox.record(tx, {
      customerId: input.customerId,
      runId: input.runId,
      kind: "message.send",
      idempotencyKey: idempotencyKey(
        "dealer_news",
        ...input.rows.map((row) => `${row.id}:${row.tries + 1}`),
      ),
      // Unasked, so the outbox holds it at the claim for STOP and quiet hours whoever sends it;
      // passNews, so it counts against PASS_NEWS_PER_DAY and not against the alerts' cap.
      payload: { conversationId: input.conversationId, body, unasked: true, passNews: true },
      status: "approved",
      grant: allowMessageToCustomer("news from a dealer's run, inside the limits on unasked texts"),
    });
    await tx
      .update(dealerNews)
      .set({
        state: "queued",
        actionId: action.id,
        tries: sql`${dealerNews.tries} + 1`,
        refusedAt: null,
      })
      .where(
        and(
          eq(dealerNews.customerId, input.customerId),
          eq(dealerNews.state, "waiting"),
          inArray(
            dealerNews.id,
            input.rows.map((row) => row.id),
          ),
        ),
      );
    if (ask && this.deps.asks) {
      // The text that carries the question is the one the buyer's YES or NO must follow.
      await this.deps.asks.bindQuestion(tx, {
        customerId: input.customerId,
        askId: ask.id,
        questionActionId: action.id,
      });
    }
    return action;
  }

  /** Stores one row of news, once for its email and kind, and queues its text when it may go now. */
  private async store(
    tx: Tx,
    input: {
      customerId: string;
      conversationId: string;
      runId?: string | undefined;
      threadId: string;
      /** The inbound email it is about; null for the kinds about none. */
      emailId: string | null;
      kind: DealerNewsKind;
      topic?: DealerNewsTopic | undefined;
      quoteId?: string | undefined;
      /** For dealer_texted and dealer_called: what it is recorded once for (dealerNews.ref). */
      ref?: string | undefined;
    },
  ): Promise<NewsAnswer> {
    const earlier = await this.earlier(tx, input);
    if (earlier) {
      return { status: "already", state: earlier.state };
    }
    const [row] = await tx
      .insert(dealerNews)
      .values({
        customerId: input.customerId,
        threadId: input.threadId,
        emailId: input.emailId,
        kind: input.kind,
        topic: input.kind === "needs_buyer" ? (input.topic ?? "other") : null,
        quoteId: input.kind === "quote_arrived" ? (input.quoteId ?? null) : null,
        ref: input.ref ?? null,
      })
      .returning();
    if (!row) {
      throw new Error("the news was not stored");
    }
    return this.queueIfMay(tx, { ...input, row });
  }

  /** The row already stored for this news, once for its email and kind, or its thread and ref. */
  private async earlier(
    tx: Tx,
    input: {
      threadId: string;
      emailId: string | null;
      kind: DealerNewsKind;
      ref?: string | undefined;
    },
  ) {
    const [earlier] = await tx
      .select({ state: dealerNews.state })
      .from(dealerNews)
      .where(
        and(
          input.emailId !== null
            ? eq(dealerNews.emailId, input.emailId)
            : input.ref !== undefined
              ? and(eq(dealerNews.threadId, input.threadId), eq(dealerNews.ref, input.ref))
              : eq(dealerNews.threadId, input.threadId),
          eq(dealerNews.kind, input.kind),
        ),
      )
      .limit(1);
    return earlier;
  }

  /** Queues the text of one stored row when it may go now, or says why it waits. Under the lock. */
  private async queueIfMay(
    tx: Tx,
    input: {
      customerId: string;
      conversationId: string;
      runId?: string | undefined;
      row: NewsRow;
    },
  ): Promise<NewsAnswer> {
    const { row } = input;
    const now = this.deps.clock.now();
    const held = await this.mayTextNow(tx, input.customerId, now);
    if (held) {
      return { status: "held", reason: held };
    }
    if (row.kind === "reply_question" && !(await this.questionMayGo(tx, row, now))) {
      return { status: "held", reason: NEWS_HELD.question };
    }
    const action = await this.queue(tx, {
      customerId: input.customerId,
      conversationId: input.conversationId,
      runId: input.runId,
      rows: [row],
      now,
    });
    return { status: "texted", action };
  }

  /**
   * Stores one piece of news about the run's own email, chosen by the run, under the buyer's lock
   * and the run's claim: refused until the email is classed, and for a factual kind unless its
   * class says so (a sold car only for an email classed car_gone, and so on). Never quote_arrived,
   * which is code's (recordAfterRun).
   */
  record(input: {
    customerId: string;
    claim: Claim;
    runId?: string | undefined;
    conversationId: string;
    kind: keyof typeof NEWS_NEEDS;
    topic?: DealerNewsTopic | undefined;
  }): Promise<NewsAnswer> {
    return systemRun(this.deps.db, async (tx): Promise<NewsAnswer> => {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
      const email = await runEmailOf(tx, input.customerId, input.claim.eventId);
      if (!email) {
        return { status: "no_email" };
      }
      if (email.replyClass === null) {
        return { status: "refused", reason: NEWS_REFUSED.unclassed };
      }
      const needs = NEWS_NEEDS[input.kind];
      if (
        email.replyClass === "opt_out" ||
        (needs !== "any" && !needs.includes(email.replyClass)) ||
        (input.kind === "needs_buyer" && NEVER_FOR_THE_BUYER.includes(email.replyClass))
      ) {
        return { status: "refused", reason: NEWS_REFUSED.noFact };
      }
      return this.store(tx, {
        customerId: input.customerId,
        conversationId: input.conversationId,
        runId: input.runId,
        threadId: email.threadId,
        emailId: email.id,
        kind: input.kind,
        topic: input.topic,
      });
    });
  }

  /**
   * Code's own news about the run's email, after the run (or before a reply that says the quote was
   * passed on): a quote of the email that passes, read from its own words, is told once, bound to
   * that quote, with its card; and an email classed needs_free_text that the run told the buyer
   * nothing of is told as a question only the buyer can answer, topic "other". Under the buyer's
   * lock and the run's claim. Returns the texts recorded to go now, for the caller to send.
   */
  recordAfterRun(input: {
    customerId: string;
    claim: Claim;
    runId?: string | undefined;
    conversationId: string;
  }): Promise<ActionRow[]> {
    return systemRun(this.deps.db, async (tx) => {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
      const email = await runEmailOf(tx, input.customerId, input.claim.eventId);
      if (!email || email.replyClass === "opt_out") {
        return [];
      }
      const texts: ActionRow[] = [];
      const quote = newsQuoteOf(await threadQuotes(tx, email.threadId), email.id);
      if (quote && email.replyClass !== "car_gone") {
        const told = await this.store(tx, {
          ...input,
          threadId: email.threadId,
          emailId: email.id,
          kind: "quote_arrived",
          quoteId: quote.id,
        });
        if (told.status === "texted") {
          texts.push(told.action);
        }
      }
      // A reply the run drafted (draft_reply) answers the email: its question is the buyer's news,
      // sent alone, and no question with topic "other" is added for it.
      const [draft] = await tx
        .select({ state: dealerReplyAsks.state })
        .from(dealerReplyAsks)
        .where(
          and(
            eq(dealerReplyAsks.customerId, input.customerId),
            eq(dealerReplyAsks.basisEmailId, email.id),
            eq(dealerReplyAsks.kind, "draft"),
          ),
        )
        .limit(1);
      if (email.replyClass === "needs_free_text" && !draft) {
        const told = await this.store(tx, {
          ...input,
          threadId: email.threadId,
          emailId: email.id,
          kind: "needs_buyer",
          topic: "other",
        });
        if (told.status === "texted") {
          texts.push(told.action);
        }
      }
      if (draft?.state === "waiting") {
        const told = await this.store(tx, {
          ...input,
          threadId: email.threadId,
          emailId: email.id,
          kind: "reply_question",
        });
        if (told.status === "texted") {
          texts.push(told.action);
        }
      }
      return texts;
    });
  }

  /**
   * Code's news that the second group of dealers the buyer approved is now being emailed
   * (docs/dealers.md, "Sending the first emails"), recorded with the pass's first thread of the
   * second wave, once for the pass, in the caller's owner-role transaction under the buyer's lock,
   * once a first email of the second wave has gone out (PassSending). It is news like any other: tagged unasked and
   * passNews, under the opt-out, quiet hours, pacing and the day's cap, and kept to send when it may.
   * Returns the text recorded to go now, for the caller to send once it has committed.
   */
  async recordSecondWave(
    tx: Tx,
    input: { customerId: string; passId: string; threadId: string },
  ): Promise<ActionRow | undefined> {
    const [told] = await tx
      .select({ id: dealerNews.id })
      .from(dealerNews)
      .innerJoin(
        dealerThreads,
        and(
          eq(dealerThreads.id, dealerNews.threadId),
          eq(dealerThreads.customerId, dealerNews.customerId),
        ),
      )
      .where(
        and(
          eq(dealerNews.customerId, input.customerId),
          eq(dealerNews.kind, "second_wave"),
          eq(dealerThreads.passId, input.passId),
        ),
      )
      .limit(1);
    if (told) {
      return undefined;
    }
    const conversationId = await buyerConversation(tx, input.customerId);
    if (!conversationId) {
      // Kept waiting; housekeeping offers it once the buyer has a thread with Ambaron.
      await tx.insert(dealerNews).values({
        customerId: input.customerId,
        threadId: input.threadId,
        emailId: null,
        kind: "second_wave",
      });
      return undefined;
    }
    const answer = await this.store(tx, {
      customerId: input.customerId,
      conversationId,
      threadId: input.threadId,
      emailId: null,
      kind: "second_wave",
    });
    return answer.status === "texted" ? answer.action : undefined;
  }

  /**
   * Code's news of a quote the dealership typed on the thread's Desk page (docs/desk.md), told as a
   * quote read from an email's own words is after its run (recordAfterRun): once for the Desk row,
   * bound to its quote, only when that quote passes and its amounts were found in the row's words
   * (a Desk row is never classed car_gone, so that test of recordAfterRun has nothing to hold
   * here). Recorded in the caller's owner-role transaction under the buyer's lock; with no thread of the buyer's with Ambaron yet it is kept waiting, and
   * housekeeping offers it once there is one. Returns the text recorded to go now, for the caller
   * to send once it has committed (dispatchNow).
   */
  async recordDeskQuote(
    tx: Tx,
    input: { customerId: string; threadId: string; emailId: string },
  ): Promise<ActionRow | undefined> {
    const quote = newsQuoteOf(await threadQuotes(tx, input.threadId), input.emailId);
    if (!quote) {
      return undefined;
    }
    const conversationId = await buyerConversation(tx, input.customerId);
    if (!conversationId) {
      await tx.insert(dealerNews).values({
        customerId: input.customerId,
        threadId: input.threadId,
        emailId: input.emailId,
        kind: "quote_arrived",
        quoteId: quote.id,
      });
      return undefined;
    }
    const answer = await this.store(tx, {
      customerId: input.customerId,
      conversationId,
      threadId: input.threadId,
      emailId: input.emailId,
      kind: "quote_arrived",
      quoteId: quote.id,
    });
    return answer.status === "texted" ? answer.action : undefined;
  }

  /**
   * Code's news that the thread's dealer texted Ambaron's number (docs/dealers.md, "News of a
   * dealer's text or call"): one row of kind dealer_texted, once for the thread and the UTC day of
   * `at`, in the caller's owner-role transaction (the texts' desk's, src/reaching/texts.ts), under
   * the buyer's lock. It is only stored here, waiting: its words say whether code's answer to the
   * dealer was sent, so the caller offers it (offerWaiting) once that answer has been sent, and
   * housekeeping offers whatever waits. A repeat records nothing.
   */
  async recordDealerTexted(
    tx: Tx,
    input: { customerId: string; threadId: string; at: Date },
  ): Promise<void> {
    await lockCustomer(tx, input.customerId);
    const ref = newsDay(input.at);
    if (await this.earlier(tx, { ...input, emailId: null, kind: "dealer_texted", ref })) {
      return;
    }
    await tx
      .insert(dealerNews)
      .values({
        customerId: input.customerId,
        threadId: input.threadId,
        emailId: null,
        kind: "dealer_texted",
        ref,
      })
      .onConflictDoNothing();
  }

  /**
   * Code's news of what a call to the thread's dealer came to (docs/dealers.md, "News of a dealer's
   * text or call"): one row of kind dealer_called, once for the call, in the caller's owner-role
   * transaction (the call's hand-on, src/reaching/first-call.ts), under the buyer's lock, after the
   * call's outcome is committed. Its words are written from the call's stored row when its text is
   * queued; a call the buyer never approved has nothing to tell (dealerCallSentence) and records
   * nothing. Kept waiting when it may not go now or the buyer has no thread with Ambaron yet; a
   * second hand-on of the same call records nothing. Returns the text recorded to go now, for the
   * caller to send once it has committed (dispatchNow).
   */
  async recordDealerCalled(
    tx: Tx,
    input: { customerId: string; threadId: string; callId: string },
  ): Promise<ActionRow | undefined> {
    await lockCustomer(tx, input.customerId);
    const ref = input.callId;
    if (await this.earlier(tx, { ...input, emailId: null, kind: "dealer_called", ref })) {
      return undefined;
    }
    const [row] = await tx
      .insert(dealerNews)
      .values({
        customerId: input.customerId,
        threadId: input.threadId,
        emailId: null,
        kind: "dealer_called",
        ref,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) {
      return undefined;
    }
    if ((await withoutDropped(tx, [row])).length === 0) {
      return undefined;
    }
    const conversationId = await buyerConversation(tx, input.customerId);
    if (!conversationId) {
      return undefined;
    }
    const answer = await this.queueIfMay(tx, { customerId: input.customerId, conversationId, row });
    return answer.status === "texted" ? answer.action : undefined;
  }

  /** Sends texts of news recorded in a transaction that has committed, then settles the buyer's news. */
  async dispatchNow(customerId: string, texts: readonly ActionRow[]): Promise<void> {
    if (texts.length === 0) {
      return;
    }
    const scope = customerScope(this.deps.db, customerId);
    for (const text of texts) {
      await this.deps.outbox.dispatch(scope, text.id);
    }
    await this.settle(customerId);
  }

  /** Moves the buyer's news whose text has an outcome to where it stands (settleQueuedNews). */
  settle(customerId: string): Promise<void> {
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, customerId);
      await settleQueuedNews(tx, customerId);
    });
  }

  /**
   * Offers one buyer's waiting news now, as housekeeping does for each buyer it picks: under the
   * buyer's lock, only when a text of news may go now (mayTextNow), oldest first, at most
   * NEWS_PER_TEXT in one text (a drafted reply's question alone), with any row there is nothing true
   * to say for dropped unsent (withoutDropped); then sent and the buyer's news settled. Answers
   * whether a text was recorded. The texts' desk calls it once its own answer to the dealer has
   * been sent, so that the news can say whether it was.
   */
  async offerWaiting(customerId: string): Promise<boolean> {
    const action = await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, customerId);
      const at = this.deps.clock.now();
      if (await this.mayTextNow(tx, customerId, at)) {
        return undefined;
      }
      const conversationId = await buyerConversation(tx, customerId);
      if (!conversationId) {
        return undefined;
      }
      const rows = await withoutDropped(
        tx,
        await tx
          .select()
          .from(dealerNews)
          .where(
            and(
              eq(dealerNews.customerId, customerId),
              eq(dealerNews.state, "waiting"),
              offerable,
              questionLive,
            ),
          )
          .orderBy(asc(dealerNews.createdAt), asc(dealerNews.id))
          .limit(NEWS_PER_TEXT),
      );
      const [first] = rows;
      if (!first) {
        return undefined;
      }
      // A drafted reply's question goes alone, when it is the oldest and may go now; while
      // another question waits, the other news behind it goes without it.
      if (first.kind === "reply_question" && (await this.questionMayGo(tx, first, at))) {
        return this.queue(tx, { customerId, conversationId, rows: [first], now: at });
      }
      const plain = rows.filter((row) => row.kind !== "reply_question");
      if (plain.length === 0) {
        return undefined;
      }
      return this.queue(tx, { customerId, conversationId, rows: plain, now: at });
    });
    if (!action) {
      return false;
    }
    await this.deps.outbox.dispatch(customerScope(this.deps.db, customerId), action.id);
    await this.settle(customerId);
    return true;
  }

  /**
   * Housekeeping: first, every queued row whose text has an outcome is moved to where it stands.
   * Then, for each buyer whose waiting news may go now (unasked texts on, outside quiet hours and
   * the ten minutes before them), oldest news first, the waiting news in one text of at most
   * NEWS_PER_TEXT, under the buyer's lock with the day's cap asked there; then it is sent. A buyer
   * who said STOP is not picked, so such buyers never fill the batch. Returns how many texts were
   * recorded.
   */
  async sendWaiting(limit = 200): Promise<number> {
    const now = this.deps.clock.now();
    const candidates = await systemRun(this.deps.db, async (tx) => {
      await settleQueuedNews(tx);
      return tx
        .select({
          customerId: dealerNews.customerId,
          timezone: customers.timezone,
          oldest: sql<Date>`min(${dealerNews.createdAt})`,
        })
        .from(dealerNews)
        .innerJoin(customers, eq(customers.id, dealerNews.customerId))
        .where(
          and(
            eq(dealerNews.state, "waiting"),
            isNull(customers.unaskedOffAt),
            offerable,
            questionLive,
          ),
        )
        .groupBy(dealerNews.customerId, customers.timezone)
        .orderBy(asc(sql`min(${dealerNews.createdAt})`))
        .limit(limit * 4);
    });
    const awake = candidates
      .filter((row) => !mustWait(now, row.timezone ?? DEFAULT_TIMEZONE, this.deps.timerSettings))
      .slice(0, limit);
    let texted = 0;
    for (const { customerId } of awake) {
      if (await this.offerWaiting(customerId)) {
        texted += 1;
      }
    }
    return texted;
  }
}

/** The run's own inbound email, by its event, read in the transaction it is given. */
async function runEmailOf(tx: Tx, customerId: string, eventId: string) {
  const [email] = await tx
    .select({
      id: dealerEmails.id,
      threadId: dealerEmails.threadId,
      replyClass: dealerEmails.replyClass,
    })
    .from(dealerEmails)
    .where(
      and(
        eq(dealerEmails.eventId, eventId),
        eq(dealerEmails.customerId, customerId),
        eq(dealerEmails.direction, "in"),
      ),
    )
    .limit(1);
  return email;
}

/** One of the buyer's dealer threads, as the buyer's own run's note will need it. */
export interface PassThreadForNote {
  threadId: string;
  dealer: string;
  car: string | null;
  /** The thread's reply class, as code keeps it (DealerReply), or null before any. */
  reply: DealerReply | null;
  status: "open" | "closed";
  /** Whether the thread is of the buyer's live pass; false for one of a pass that has ended. */
  livePass: boolean;
  /** The thread's current quote as code checked it, or null. */
  quote: {
    totalCents: number | null;
    itemised: boolean;
    addsUp: boolean;
    sourceCheck: "amounts_in_text" | "not_checked";
  } | null;
  /**
   * News of this thread not yet known to have reached the buyer, oldest first: waiting, queued
   * (its text not yet recorded as sent), or unknown (its text could not be confirmed).
   */
  unsentNews: {
    kind: DealerNewsKind;
    topic: DealerNewsTopic | null;
    state: Exclude<DealerNewsState, "sent">;
  }[];
}

/**
 * What the note of the buyer's own run will need of the dealers (docs/dealers.md, rule 10): each
 * thread of the buyer's live pass, and each thread of an ended pass that still has news not sent,
 * with its dealer's name, its reply class, its current quote's total and check as code holds them,
 * and every piece of its news not yet recorded as sent, so the buyer who asks is told. Read in the
 * buyer's scope (the run role may read every table it touches). The note itself is piece 2's, and
 * wires this in when that piece is merged.
 */
export async function passThreadsForNote(tx: Tx, customerId: string): Promise<PassThreadForNote[]> {
  const [live] = await tx
    .select({ id: passes.id })
    .from(passes)
    .where(and(eq(passes.customerId, customerId), eq(passes.status, "live")))
    .limit(1);
  const unsent = await tx
    .select({
      threadId: dealerNews.threadId,
      kind: dealerNews.kind,
      topic: dealerNews.topic,
      state: dealerNews.state,
      sent: sql<boolean>`coalesce(${actions.status} = 'sent', false)`,
    })
    .from(dealerNews)
    .leftJoin(actions, eq(actions.id, dealerNews.actionId))
    .where(and(eq(dealerNews.customerId, customerId), sql`${dealerNews.state} <> 'sent'`))
    .orderBy(asc(dealerNews.createdAt), asc(dealerNews.id));
  const news = unsent.filter((row) => !row.sent);
  const threads = await tx
    .select({
      id: dealerThreads.id,
      reply: dealerThreads.reply,
      status: dealerThreads.status,
      passId: dealerThreads.passId,
    })
    .from(dealerThreads)
    .where(eq(dealerThreads.customerId, customerId))
    .orderBy(asc(dealerThreads.createdAt), asc(dealerThreads.id));
  const out: PassThreadForNote[] = [];
  for (const thread of threads) {
    const livePass = live !== undefined && thread.passId === live.id;
    const own = news.filter((row) => row.threadId === thread.id);
    if (!livePass && own.length === 0) {
      continue;
    }
    const names = await threadNames(tx, customerId, thread.id);
    const quotes = await threadQuotes(tx, thread.id);
    const quote = currentQuote(quotes);
    out.push({
      threadId: thread.id,
      dealer: names.dealer,
      car: names.car,
      reply: thread.reply,
      status: thread.status,
      livePass,
      quote: quote
        ? {
            totalCents: quote.statedTotalCents,
            itemised: quote.itemised,
            addsUp: quote.sums,
            sourceCheck: quote.sourceCheck,
          }
        : null,
      unsentNews: own.map((row) => ({
        kind: row.kind,
        topic: row.topic,
        state: row.state as Exclude<DealerNewsState, "sent">,
      })),
    });
  }
  return out;
}
