// News for the buyer from a dealer's run (docs/dealers.md, "A dealer's run", rule 9), as the owner
// role: a row for each piece of news, the text that carries it recorded in the same transaction
// when it may go now, and housekeeping's sending of what waited. A text from a dealer's run is one
// the buyer did not ask for at that moment, so it keeps the limits on unasked texts: never to a
// buyer who said STOP, never in quiet hours or the ten minutes before them, and at most
// PASS_NEWS_PER_DAY a calendar day of the buyer's, apart from the alerts' cap. What cannot go now
// waits, with no text recorded, and is never lost.
//
// The run role may read news and write none: every write is here, on the architecture test's list
// of systemRun users.

import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  type DealerNewsKind,
  type DealerReply,
  dealerEmails,
  dealerNews,
  dealers,
  dealerThreads,
  passes,
} from "../db/schema/pass.js";
import { actions, customers, listings, messages } from "../db/schema.js";
import { type Claim, customerScope, renewClaim, systemRun } from "../db/scope.js";
import { carName } from "../listings/wording.js";
import { dayStartOnClock } from "../searches/schedule.js";
import { DEFAULT_TIMEZONE, mustWait, type TimerSettings } from "../timers/settings.js";
import { guardedSentence, NEWS_PER_TEXT, type NewsFacts, newsTexts } from "./news-wording.js";
import { currentQuote } from "./quote-facts.js";
import { type StoredQuote, threadQuotes } from "./quote-store.js";
import { quoteText } from "./quote-wording.js";

/** Why news was kept to send later, in fixed words. */
export const NEWS_HELD = {
  off: "the buyer turned unasked texts off",
  quiet: "it is the buyer's quiet hours, or nearly",
  cap: "the buyer has had as many texts of news as they may today",
} as const;

export type NewsAnswer =
  /** Stored, and its text recorded to go now. */
  | { status: "texted"; action: ActionRow }
  /** Stored, and kept to send when it may. */
  | { status: "held"; reason: (typeof NEWS_HELD)[keyof typeof NEWS_HELD] }
  /** Already stored for this email and kind: nothing more. */
  | { status: "already"; action: ActionRow | undefined }
  /** The run has no email of its own in this thread. */
  | { status: "no_email" }
  /** quote_arrived with no quote of the thread's stored. */
  | { status: "no_quote" };

/** The texts of news the buyer has had on their own calendar day, by the mark they carry. */
async function newsTextsToday(tx: Tx, customerId: string, timezone: string, now: Date) {
  const since = dayStartOnClock(now, timezone);
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "message.send"),
        inArray(actions.status, ["approved", "sending", "sent", "unknown"]),
        sql`(${actions.payload}->>'passNews') = 'true'`,
        gte(sql`coalesce(${actions.sentAt}, ${actions.createdAt})`, since),
      ),
    );
  return Number(row?.count ?? 0);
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
async function threadNames(tx: Tx, customerId: string, threadId: string) {
  const [row] = await tx
    .select({
      dealerName: dealers.name,
      listingDealer: listings.dealerName,
      year: listings.year,
      make: listings.make,
      model: listings.model,
      trim: listings.trim,
      pageUrl: listings.pageUrl,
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
  };
}

/** The thread's current quote as code holds it, or undefined. */
async function threadCurrentQuote(tx: Tx, threadId: string): Promise<StoredQuote | undefined> {
  return currentQuote(await threadQuotes(tx, threadId));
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
    },
  ) {}

  /** Whether a text of news may go to the buyer now, or why not. Under the buyer's lock. */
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
    if ((await newsTextsToday(tx, customerId, timezone, now)) >= this.deps.newsPerDay) {
      return NEWS_HELD.cap;
    }
    return undefined;
  }

  /** The words of these rows of news, oldest first, each named from stored rows. */
  private async textOf(
    tx: Tx,
    customerId: string,
    rows: readonly (typeof dealerNews.$inferSelect)[],
    now: Date,
  ): Promise<string> {
    const facts: NewsFacts[] = [];
    for (const row of rows) {
      const names = await threadNames(tx, customerId, row.threadId);
      const quote =
        row.kind === "quote_arrived" ? await threadCurrentQuote(tx, row.threadId) : undefined;
      facts.push({
        kind: row.kind,
        dealer: names.dealer,
        car: names.car,
        pageUrl: names.pageUrl,
        sentence: row.sentence,
        replied: row.replied,
        ...(quote
          ? { quoteCard: quoteText({ dealer: names.dealer, car: names.car, quote }, now) }
          : {}),
      });
    }
    return newsTexts(facts);
  }

  /** Records the text that carries these rows and marks them with it. Under the buyer's lock. */
  private async textFor(
    tx: Tx,
    input: {
      customerId: string;
      conversationId: string;
      runId?: string | undefined;
      rows: readonly (typeof dealerNews.$inferSelect)[];
      now: Date;
    },
  ): Promise<ActionRow> {
    const body = await this.textOf(tx, input.customerId, input.rows, input.now);
    const { action } = await this.deps.outbox.record(tx, {
      customerId: input.customerId,
      runId: input.runId,
      kind: "message.send",
      idempotencyKey: idempotencyKey("dealer_news", ...input.rows.map((row) => row.id)),
      // Unasked, so the outbox holds it at the claim for STOP and quiet hours whoever sends it;
      // passNews, so it counts against PASS_NEWS_PER_DAY and not against the alerts' cap.
      payload: { conversationId: input.conversationId, body, unasked: true, passNews: true },
      status: "approved",
      grant: allowMessageToCustomer("news from a dealer's run, inside the limits on unasked texts"),
    });
    await tx
      .update(dealerNews)
      .set({ actionId: action.id, textedAt: input.now })
      .where(
        and(
          eq(dealerNews.customerId, input.customerId),
          inArray(
            dealerNews.id,
            input.rows.map((row) => row.id),
          ),
        ),
      );
    return action;
  }

  /**
   * Stores one piece of news about the run's own email, under the buyer's lock and the run's claim,
   * once for the email and the kind; and records the text that carries it in the same transaction
   * when it may go now. The model's sentence is kept only when guardedSentence takes it.
   */
  record(input: {
    customerId: string;
    claim: Claim;
    runId?: string | undefined;
    conversationId: string;
    kind: DealerNewsKind;
    message: string | null;
    replied: boolean;
  }): Promise<NewsAnswer> {
    return systemRun(this.deps.db, async (tx): Promise<NewsAnswer> => {
      await lockCustomer(tx, input.customerId);
      await renewClaim(tx, input.claim);
      const [email] = await tx
        .select({ id: dealerEmails.id, threadId: dealerEmails.threadId })
        .from(dealerEmails)
        .where(
          and(
            eq(dealerEmails.eventId, input.claim.eventId),
            eq(dealerEmails.customerId, input.customerId),
            eq(dealerEmails.direction, "in"),
          ),
        )
        .limit(1);
      if (!email) {
        return { status: "no_email" };
      }
      const [earlier] = await tx
        .select({ id: dealerNews.id, actionId: dealerNews.actionId })
        .from(dealerNews)
        .where(and(eq(dealerNews.emailId, email.id), eq(dealerNews.kind, input.kind)))
        .limit(1);
      if (earlier) {
        const [action] = earlier.actionId
          ? await tx.select().from(actions).where(eq(actions.id, earlier.actionId)).limit(1)
          : [];
        return { status: "already", action };
      }
      if (input.kind === "quote_arrived" && !(await threadCurrentQuote(tx, email.threadId))) {
        return { status: "no_quote" };
      }
      const [row] = await tx
        .insert(dealerNews)
        .values({
          customerId: input.customerId,
          threadId: email.threadId,
          emailId: email.id,
          kind: input.kind,
          sentence: guardedSentence(input.message),
          replied: input.replied,
        })
        .returning();
      if (!row) {
        throw new Error("the news was not stored");
      }
      const now = this.deps.clock.now();
      const held = await this.mayTextNow(tx, input.customerId, now);
      if (held) {
        return { status: "held", reason: held };
      }
      const action = await this.textFor(tx, {
        customerId: input.customerId,
        conversationId: input.conversationId,
        runId: input.runId,
        rows: [row],
        now,
      });
      return { status: "texted", action };
    });
  }

  /**
   * Housekeeping: for each buyer with news waiting, oldest first, the waiting news in one text of
   * at most NEWS_PER_TEXT, once the buyer may be texted; then sends it. A buyer who said STOP keeps
   * theirs waiting. Returns how many texts were recorded.
   */
  async sendWaiting(limit = 200): Promise<number> {
    const waiting = await systemRun(this.deps.db, (tx) =>
      tx
        .selectDistinct({ customerId: dealerNews.customerId })
        .from(dealerNews)
        .where(isNull(dealerNews.textedAt))
        .limit(limit),
    );
    let texted = 0;
    for (const { customerId } of waiting) {
      const action = await systemRun(this.deps.db, async (tx) => {
        await lockCustomer(tx, customerId);
        const now = this.deps.clock.now();
        if (await this.mayTextNow(tx, customerId, now)) {
          return undefined;
        }
        const conversationId = await buyerConversation(tx, customerId);
        if (!conversationId) {
          return undefined;
        }
        const rows = await tx
          .select()
          .from(dealerNews)
          .where(and(eq(dealerNews.customerId, customerId), isNull(dealerNews.textedAt)))
          .orderBy(asc(dealerNews.createdAt), asc(dealerNews.id))
          .limit(NEWS_PER_TEXT);
        if (rows.length === 0) {
          return undefined;
        }
        return this.textFor(tx, { customerId, conversationId, rows, now });
      });
      if (action) {
        texted += 1;
        await this.deps.outbox.dispatch(customerScope(this.deps.db, customerId), action.id);
      }
    }
    return texted;
  }
}

/** One thread of the buyer's live pass, as the buyer's own run's note will need it. */
export interface PassThreadForNote {
  threadId: string;
  dealer: string;
  car: string | null;
  /** The thread's reply class, as code keeps it (DealerReply), or null before any. */
  reply: DealerReply | null;
  status: "open" | "closed";
  /** The thread's current quote as code checked it, or null. */
  quote: {
    totalCents: number | null;
    itemised: boolean;
    addsUp: boolean;
    sourceCheck: "amounts_in_text" | "not_checked";
  } | null;
  /** News of this thread that no text has carried yet, oldest first. */
  unsentNews: { kind: DealerNewsKind; sentence: string | null }[];
}

/**
 * What the note of the buyer's own run will need of the dealers (docs/dealers.md, rule 10): each
 * thread of the buyer's live pass with its dealer's name, its reply class, its current quote's
 * total and check as code holds them, and the news not yet sent. Read in the buyer's scope (the
 * run role may read every table it touches); empty with no live pass. The note itself is piece
 * 2's, and wires this in when that piece is merged.
 */
export async function passThreadsForNote(tx: Tx, customerId: string): Promise<PassThreadForNote[]> {
  const [pass] = await tx
    .select({ id: passes.id })
    .from(passes)
    .where(and(eq(passes.customerId, customerId), eq(passes.status, "live")))
    .limit(1);
  if (!pass) {
    return [];
  }
  const threads = await tx
    .select({ id: dealerThreads.id, reply: dealerThreads.reply, status: dealerThreads.status })
    .from(dealerThreads)
    .where(and(eq(dealerThreads.customerId, customerId), eq(dealerThreads.passId, pass.id)))
    .orderBy(asc(dealerThreads.createdAt), asc(dealerThreads.id));
  const out: PassThreadForNote[] = [];
  for (const thread of threads) {
    const names = await threadNames(tx, customerId, thread.id);
    const quote = await threadCurrentQuote(tx, thread.id);
    const news = await tx
      .select({ kind: dealerNews.kind, sentence: dealerNews.sentence })
      .from(dealerNews)
      .where(and(eq(dealerNews.threadId, thread.id), isNull(dealerNews.textedAt)))
      .orderBy(asc(dealerNews.createdAt), asc(dealerNews.id));
    out.push({
      threadId: thread.id,
      dealer: names.dealer,
      car: names.car,
      reply: thread.reply,
      status: thread.status,
      quote: quote
        ? {
            totalCents: quote.statedTotalCents,
            itemised: quote.itemised,
            addsUp: quote.sums,
            sourceCheck: quote.sourceCheck,
          }
        : null,
      unsentNews: news,
    });
  }
  return out;
}
