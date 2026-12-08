// Texts to dealers (docs/reaching.md): the door the outbox sends them through, the first text that
// waits for the buyer's YES, a dealer's own text, and the provider's delivery reports.
//
// A text to a dealer is an action of kind dealer_text.send (AGENTS.md, rule 3): recorded before it
// is sent, sent once, never again after an unknown outcome. Its payload has no number: it goes from
// the thread's live line, one of Ambaron's numbers lent to that thread alone, to the dealership's
// own published number the line was lent for. Every word is code's (src/reaching/wording.ts).
//
// The first text in a thread waits for the buyer's whole-message YES to a question that shows it to
// them word for word, with the number it goes to (src/reaching/asks.ts). Code's answers to a dealer's
// own text go without asking, at most DEALER_TEXTS_PER_THREAD_PER_DAY texts a thread in a day. A
// first text goes only once the thread's first email has gone, and not when the dealership has
// written since the buyer was shown it. A dealer's STOP holds for every buyer from the moment it
// arrives: the router suppresses the number for texts and releases every line to it, and a retired
// number's lines are released when it is retired, so the claim of any text still waiting finds its
// line released and says why (DEALER_TEXT_HELD.stopped, .retired).
//
// Owner-role code, but for hold(), which the outbox's claim calls in its own transaction in the
// buyer's scope, and the finalize of send(), which runs in the transaction that marks the text sent.

import { and, desc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowDealerTextAnswer, type DealerTextFacts } from "../agent/policy.js";
import { DefiniteFailure } from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { dealerEmails, dealerThreads } from "../db/schema/pass.js";
import { dealerTextLines, dealerTexts, reachAsks } from "../db/schema/reaching.js";
import { type ActionStatus, actions } from "../db/schema.js";
import { type Claim, renewClaimForBuyer, type Scope, systemRun } from "../db/scope.js";
import { passLocked } from "../dealers/acceptances.js";
import { lockDealerKeys } from "../dealers/locks.js";
import type { DealerNewsDesk } from "../dealers/news.js";
import type { DealerOutreach } from "../dealers/outreach.js";
import { isSuppressed } from "../dealers/reach.js";
import type { DealerText } from "../events/types.js";
import type { ClaimedDealerText, DealerTextDoor } from "./door.js";
import { isTextStop, lockTextStop, recordTextStop } from "./lines.js";
import { lockPool, releaseIdleLines, releaseLinesTo } from "./numbers.js";
import { DealerTextPayload } from "./payloads.js";
import { type DealerTextProvider, DealerTextStopped } from "./provider.js";
import {
  DEALER_TEXT_HELP,
  dealerTextAnswer,
  TEXT_ADDRESS_MARKER,
  TEXT_DESK_MARKER,
  TEXT_HELP_WORDS,
} from "./wording.js";

/** Why the claim held a text to a dealer: fixed words, stored as the action's error. */
export const DEALER_TEXT_HELD = {
  off: "texts to dealers are off",
  thread: "the thread is not the buyer's dealer thread of a Buying Pass",
  closed: "the thread is closed",
  noLine: "the thread has no live line",
  stopped: "the dealer's number said stop to texts",
  retired: "the number the text would go from was retired",
  suppressed: "the dealer asked not to be contacted",
  outreach: "the Buying Pass does not allow dealer outreach for the buyer now",
  dailyCap: "the thread has had as many texts as it may in a day",
  accepted: "an accepted quote locks the pass, and a first text is new contact",
  noEmail: "Ambaron's first email in the thread has not gone out",
  dealerWrote: "the dealer wrote in the thread after the buyer was shown the text",
  shape: "the text is not in the form code sends",
} as const;

/** What the outbox is told when a text needs the Desk link and none is connected. */
export const DESK_LINK_MISSING =
  "the Desk link is not connected, so a text that carries it is not sent";

/** DEALER_TEXTS_PER_THREAD_PER_DAY's default, for a caller that passes no setting. */
export const DEALER_TEXTS_PER_DAY_DEFAULT = 3;

export interface DealerTextSettings {
  /** DEALER_TEXTS_PER_THREAD_PER_DAY. */
  textsPerThreadPerDay: number;
  /** DESK_LINK is on: texts point to the Desk link as well as the thread's address. */
  deskLink: boolean;
}

export interface DealerTextDeskDeps {
  db: Db;
  clock: Clock;
  outbox: Outbox;
  /** The texting provider for dealers. Left out, the channel is off: nothing is recorded or sent. */
  provider?: DealerTextProvider | undefined;
  outreach: DealerOutreach;
  /** The thread's Desk link, written at send time (src/dealers/desk-link.ts). Left out, none. */
  deskLinkOf?: ((threadId: string) => string) | undefined;
  settings: DealerTextSettings;
  /**
   * The news desk, through which the buyer hears that a dealer texted (src/dealers/news.ts). The
   * app always gives it; left out (a test of the desk alone), no news is recorded.
   */
  news?: Pick<DealerNewsDesk, "recordDealerTexted" | "offerWaiting"> | undefined;
}

type ThreadRow = typeof dealerThreads.$inferSelect;
type LineRow = typeof dealerTextLines.$inferSelect;

/** The thread's live line, or undefined. Read in whatever role the caller's transaction has. */
export async function liveLineOf(tx: Tx, threadId: string): Promise<LineRow | undefined> {
  const [line] = await tx
    .select()
    .from(dealerTextLines)
    .where(and(eq(dealerTextLines.threadId, threadId), isNull(dealerTextLines.releasedAt)))
    .limit(1);
  return line;
}

/** The thread's live line, else the one released last, or undefined when it never had one. */
async function newestLineOf(tx: Tx, threadId: string): Promise<LineRow | undefined> {
  const [line] = await tx
    .select()
    .from(dealerTextLines)
    .where(eq(dealerTextLines.threadId, threadId))
    .orderBy(sql`${dealerTextLines.releasedAt} is null desc`, desc(dealerTextLines.releasedAt))
    .limit(1);
  return line;
}

/**
 * Why a thread has no live line, from its newest line's release: a stop and a retirement each
 * release the lines in the transaction that records them (the router, retireTextNumber), so the
 * claim reads them here, in the buyer's scope, which may not read the stops or the numbers.
 */
function releasedBy(line: LineRow | undefined): string {
  return line?.releaseReason === "stopped"
    ? DEALER_TEXT_HELD.stopped
    : line?.releaseReason === "number_retired"
      ? DEALER_TEXT_HELD.retired
      : DEALER_TEXT_HELD.noLine;
}

/**
 * Whether Ambaron's first email in the thread has gone: an email.send of the thread recorded as
 * sent, as a first call asks (src/reaching/first-call.ts). A text follows that email and never
 * stands in for it, and outreach has begun (outreachBegun) before any text can go.
 */
export async function threadEmailSent(
  tx: Tx,
  customerId: string,
  threadId: string,
): Promise<boolean> {
  const [emailed] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "email.send"),
        eq(actions.status, "sent"),
        sql`${actions.payload} ->> 'threadId' = ${threadId}`,
      ),
    )
    .limit(1);
  return emailed !== undefined;
}

/**
 * How many times the dealership has written in the thread: its emails and Desk quotes (inbound
 * rows of dealer_emails) and its texts (inbound rows of dealer_texts). A count and not a time,
 * because the rows' times are the database's and the app's clocks in turn; rows are never deleted
 * while the buyer is.
 */
export async function dealerRowsIn(tx: Tx, customerId: string, threadId: string): Promise<number> {
  const [emails] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(dealerEmails)
    .where(
      and(
        eq(dealerEmails.customerId, customerId),
        eq(dealerEmails.threadId, threadId),
        eq(dealerEmails.direction, "in"),
      ),
    );
  const [texts] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(dealerTexts)
    .where(
      and(
        eq(dealerTexts.customerId, customerId),
        eq(dealerTexts.threadId, threadId),
        eq(dealerTexts.direction, "in"),
      ),
    );
  return (emails?.count ?? 0) + (texts?.count ?? 0);
}

/**
 * Whether the dealership has written in the thread since the buyer was shown a first text, whose
 * ask recorded the count then (reach_asks.inbound_basis). An ask with no count, one stored before
 * the count was kept, is taken as written since: it approves nothing.
 */
export async function dealerWroteSince(
  tx: Tx,
  input: { customerId: string; threadId: string; basis: number | null },
): Promise<boolean> {
  return (
    input.basis === null || (await dealerRowsIn(tx, input.customerId, input.threadId)) > input.basis
  );
}

/**
 * How many texts to a dealer in this thread are on their way or gone in the 24 hours before `now`,
 * waiting ones counted with `approved`, one action left out by `except`.
 */
export async function textsInDay(
  tx: Tx,
  input: { threadId: string; now: Date; approved: boolean; except?: string | undefined },
): Promise<number> {
  const since = new Date(input.now.getTime() - 24 * 60 * 60 * 1000);
  const statuses: ActionStatus[] = input.approved
    ? ["approved", "sending", "sent", "unknown"]
    : ["sending", "sent", "unknown"];
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "dealer_text.send"),
        sql`${actions.payload} ->> 'threadId' = ${input.threadId}`,
        inArray(actions.status, statuses),
        gte(actions.createdAt, since),
        input.except ? ne(actions.id, input.except) : undefined,
      ),
    );
  return row?.count ?? 0;
}

/**
 * The facts a text to a dealer rests on, read under the buyer's lock and the dealer's (the caller
 * takes them): DealerTextFacts for policy, the thread and its live line.
 */
export async function dealerTextFacts(
  tx: Tx,
  deps: { channelOn: boolean; outreach: DealerOutreach; perDay: number; now: Date },
  input: { customerId: string; thread: ThreadRow | undefined; except?: string | undefined },
): Promise<DealerTextFacts & { line: LineRow | undefined }> {
  const thread = input.thread;
  const ownThread =
    thread !== undefined &&
    thread.customerId === input.customerId &&
    thread.counterparty === "dealer" &&
    thread.passId !== null &&
    thread.dealerId !== null;
  const line = ownThread ? await liveLineOf(tx, thread.id) : undefined;
  return {
    channelOn: deps.channelOn,
    ownThread,
    threadOpen: thread?.status === "open",
    outreachAllowed: await deps.outreach.mayContact(tx, input.customerId),
    notSuppressed: ownThread ? !(await isSuppressed(tx, { dealerId: thread.dealerId })) : false,
    lineLive: line !== undefined && line.dealerId === thread?.dealerId,
    underDailyCap: ownThread
      ? (await textsInDay(tx, {
          threadId: thread.id,
          now: deps.now,
          approved: true,
          except: input.except,
        })) < deps.perDay
      : false,
    line,
  };
}

/** The first reason in DEALER_TEXT_HELD the facts give, or undefined when every one holds. */
export function heldBy(facts: DealerTextFacts): string | undefined {
  return !facts.channelOn
    ? DEALER_TEXT_HELD.off
    : !facts.ownThread
      ? DEALER_TEXT_HELD.thread
      : !facts.threadOpen
        ? DEALER_TEXT_HELD.closed
        : !facts.notSuppressed
          ? DEALER_TEXT_HELD.suppressed
          : !facts.lineLive
            ? DEALER_TEXT_HELD.noLine
            : !facts.outreachAllowed
              ? DEALER_TEXT_HELD.outreach
              : !facts.underDailyCap
                ? DEALER_TEXT_HELD.dailyCap
                : undefined;
}

async function threadOf(tx: Tx, threadId: string): Promise<ThreadRow | undefined> {
  const [thread] = await tx
    .select()
    .from(dealerThreads)
    .where(eq(dealerThreads.id, threadId))
    .limit(1);
  return thread;
}

export class DealerTextDesk implements DealerTextDoor {
  constructor(private readonly deps: DealerTextDeskDeps) {}

  get channelOn(): boolean {
    return this.deps.provider !== undefined;
  }

  /** Whether a Desk link can be written into a text: the setting is on and the link is wired. */
  get deskLinkOn(): boolean {
    return this.deps.settings.deskLink && this.deps.deskLinkOf !== undefined;
  }

  get settings(): DealerTextSettings {
    return this.deps.settings;
  }

  /**
   * The facts of one thread now, for the caller's transaction (the ask's YES, the inbound answer).
   * The caller has taken the buyer's lock and the dealer's.
   */
  factsOf(tx: Tx, customerId: string, thread: ThreadRow | undefined, except?: string) {
    return dealerTextFacts(
      tx,
      {
        channelOn: this.channelOn,
        outreach: this.deps.outreach,
        perDay: this.deps.settings.textsPerThreadPerDay,
        now: this.deps.clock.now(),
      },
      { customerId, thread, except },
    );
  }

  /**
   * The claim's check (Outbox.holdDealerText), in the claim's own transaction in the buyer's scope:
   * the facts again, under the buyer's lock and the dealer's, then the number's stop lock and the
   * pool's, so a stop or a retirement being recorded now is committed before the line is read, and
   * one recorded after waits for this claim. A line released by a stop or a retirement is held with
   * that reason. A first text also needs the thread's first email sent, no accepted quote locking
   * the pass, and no word from the dealership since the buyer was shown it. A text held here is
   * ended as failed with the reason, as holdDealerEmail ends an email, so it is never sent later.
   */
  async hold(tx: Tx, input: { customerId: string; actionId: string }): Promise<string | undefined> {
    const [row] = await tx
      .select({ payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.id, input.actionId), eq(actions.status, "approved")))
      .limit(1);
    if (!row) {
      return undefined;
    }
    const payload = DealerTextPayload.safeParse(row.payload);
    await lockCustomer(tx, input.customerId);
    const thread = payload.success ? await threadOf(tx, payload.data.threadId) : undefined;
    await lockDealerKeys(tx, { dealerIds: [thread?.dealerId] });
    const before = thread ? await newestLineOf(tx, thread.id) : undefined;
    if (before) {
      await lockTextStop(tx, before.theirPhone);
      await lockPool(tx);
    }
    const facts = await this.factsOf(tx, input.customerId, thread, input.actionId);
    const held = heldBy({ ...facts, underDailyCap: true });
    let reason: string | undefined;
    if (!payload.success || !thread) {
      reason = !payload.success ? DEALER_TEXT_HELD.shape : held;
    } else if (held === DEALER_TEXT_HELD.noLine) {
      reason = releasedBy(await newestLineOf(tx, thread.id));
    } else if (held !== undefined) {
      reason = held;
    } else if (
      // The day's cap counts only texts already on their way here, as the email's claim does.
      (await textsInDay(tx, {
        threadId: thread.id,
        now: this.deps.clock.now(),
        approved: false,
        except: input.actionId,
      })) >= this.deps.settings.textsPerThreadPerDay
    ) {
      reason = DEALER_TEXT_HELD.dailyCap;
    } else if (payload.data.textKind === "first") {
      reason = await this.holdFirst(tx, input, thread);
    }
    if (!reason) {
      return undefined;
    }
    const [ended] = await tx
      .update(actions)
      .set({ status: "failed", error: reason, updatedAt: this.deps.clock.now() })
      .where(and(eq(actions.id, input.actionId), eq(actions.status, "approved")))
      .returning({ id: actions.id });
    return ended ? reason : undefined;
  }

  /**
   * What holds a first text at its claim beyond what holds every text: the thread's first email
   * not sent, an accepted quote locking the pass, or the dealership having written since the buyer
   * was shown the text (its ask's count, reach_asks.inbound_basis). Undefined when none does.
   */
  private async holdFirst(
    tx: Tx,
    input: { customerId: string; actionId: string },
    thread: ThreadRow,
  ): Promise<string | undefined> {
    if (!thread.passId) {
      return DEALER_TEXT_HELD.thread;
    }
    if (!(await threadEmailSent(tx, input.customerId, thread.id))) {
      return DEALER_TEXT_HELD.noEmail;
    }
    if (await passLocked(tx, input.customerId, thread.passId)) {
      return DEALER_TEXT_HELD.accepted;
    }
    const [ask] = await tx
      .select({ basis: reachAsks.inboundBasis })
      .from(reachAsks)
      .where(
        and(eq(reachAsks.customerId, input.customerId), eq(reachAsks.actionId, input.actionId)),
      )
      .limit(1);
    if (
      await dealerWroteSince(tx, {
        customerId: input.customerId,
        threadId: thread.id,
        basis: ask?.basis ?? null,
      })
    ) {
      return DEALER_TEXT_HELD.dealerWrote;
    }
    return undefined;
  }

  /**
   * Sends one claimed text: the line's numbers and the markers' values read now, one request to the
   * provider under the action's key. A refusal because the number opted out at the provider records
   * the stop for every buyer before it is reported. The finalize stores the text in its thread, as
   * code wrote it (markers and all), in the transaction that marks it sent.
   */
  async send(text: ClaimedDealerText): Promise<{
    providerRef: string;
    finalize: (tx: Tx) => Promise<void>;
  }> {
    const provider = this.deps.provider;
    if (!provider) {
      throw new DefiniteFailure(DEALER_TEXT_HELD.off);
    }
    const payload = DealerTextPayload.safeParse(text.payload);
    if (!payload.success) {
      throw new DefiniteFailure(DEALER_TEXT_HELD.shape);
    }
    const found = await systemRun(this.deps.db, async (tx) => {
      const thread = await threadOf(tx, payload.data.threadId);
      const line = thread ? await liveLineOf(tx, thread.id) : undefined;
      return thread && line && thread.customerId === text.customerId ? { thread, line } : undefined;
    });
    if (!found) {
      throw new DefiniteFailure(DEALER_TEXT_HELD.noLine);
    }
    let words = payload.data.body.replaceAll(TEXT_ADDRESS_MARKER, found.thread.ourAddress);
    if (words.includes(TEXT_DESK_MARKER)) {
      if (!this.deps.deskLinkOf) {
        throw new DefiniteFailure(DESK_LINK_MISSING);
      }
      words = words.replaceAll(TEXT_DESK_MARKER, this.deps.deskLinkOf(found.thread.id));
    }
    const { line } = found;
    let sent: { providerRef: string };
    try {
      sent = await provider.send({
        from: line.ourPhone,
        to: line.theirPhone,
        text: words,
        idempotencyKey: text.idempotencyKey,
      });
    } catch (error) {
      if (error instanceof DealerTextStopped) {
        await systemRun(this.deps.db, async (tx) => {
          await recordTextStop(tx, { phone: line.theirPhone, sourceRef: null });
          await releaseLinesTo(tx, line.theirPhone, "stopped", this.deps.clock.now());
        });
      }
      throw error;
    }
    return {
      providerRef: sent.providerRef,
      finalize: async (tx) => {
        await tx.insert(dealerTexts).values({
          customerId: text.customerId,
          threadId: line.threadId,
          lineId: line.id,
          direction: "out",
          fromPhone: line.ourPhone,
          toPhone: line.theirPhone,
          body: payload.data.body,
          providerRef: sent.providerRef,
          actionId: text.id,
        });
      },
    };
  }

  /**
   * A dealer's text (a dealer.text event the router stored for this buyer), as the owner under the
   * buyer's lock with the event's claim renewed: stored in its thread once; a stop recorded for
   * every buyer, every line to that number released, and nothing sent back (the provider sends its
   * own confirmation); HELP answered in fixed words; anything else answered once in fixed words that
   * ask for the price in writing, under the day's cap, and the buyer told once a day a thread. Code
   * alone: no model reads a dealer's text in this build. Answers whether code replied.
   */
  async handle(input: { scope: Scope; eventId: string; event: DealerText }): Promise<{
    replied: boolean;
  }> {
    const customerId = input.scope.customerId;
    const now = this.deps.clock.now();
    const recorded = await systemRun(this.deps.db, async (tx): Promise<ActionRow[]> => {
      await lockCustomer(tx, customerId);
      if (input.scope.claim) {
        await renewClaimForBuyer(tx, customerId, input.scope.claim);
      }
      const [line] = await tx
        .select()
        .from(dealerTextLines)
        .where(
          and(
            eq(dealerTextLines.customerId, customerId),
            eq(dealerTextLines.ourPhone, input.event.to),
            eq(dealerTextLines.theirPhone, input.event.from),
          ),
        )
        .orderBy(sql`${dealerTextLines.releasedAt} is null desc`, desc(dealerTextLines.openedAt))
        .limit(1);
      if (!line) {
        return [];
      }
      await lockDealerKeys(tx, { dealerIds: [line.dealerId] });
      await tx
        .insert(dealerTexts)
        .values({
          customerId,
          threadId: line.threadId,
          lineId: line.id,
          direction: "in",
          fromPhone: input.event.from,
          toPhone: input.event.to,
          body: input.event.text,
          providerRef: input.event.externalId,
          eventId: input.eventId,
          // The router let a stop's lines go before this ran: a stop is after a release only when
          // its line had been let go for another reason.
          afterRelease:
            line.releasedAt !== null &&
            !(isTextStop(input.event) && line.releaseReason === "stopped"),
        })
        .onConflictDoNothing({ target: dealerTexts.eventId });
      // The router has recorded the stop and released the lines already; done again here, it
      // changes nothing (an event stored by a router that did not do it is still kept to it).
      if (isTextStop(input.event)) {
        await recordTextStop(tx, { phone: input.event.from, sourceRef: input.event.externalId });
        await releaseLinesTo(tx, input.event.from, "stopped", now);
        return [];
      }
      if (line.releasedAt !== null) {
        // After the line was let go, a text is kept and answered by nobody: the thread has ended.
        return [];
      }
      const thread = await threadOf(tx, line.threadId);
      const facts = await this.factsOf(tx, customerId, thread);
      const grant = allowDealerTextAnswer({ ...facts, dealerTexted: true });
      const help = TEXT_HELP_WORDS.includes(input.event.text.trim().toLowerCase());
      const out: ActionRow[] = [];
      if (grant && thread) {
        const body = help ? DEALER_TEXT_HELP : dealerTextAnswer({ deskLink: this.deskLinkOn });
        const { action } = await this.deps.outbox.record(tx, {
          customerId,
          kind: "dealer_text.send",
          idempotencyKey: idempotencyKey("dealer_text_answer", input.eventId),
          payload: DealerTextPayload.parse({
            threadId: thread.id,
            body,
            textKind: help ? "help" : "answer",
          }),
          status: "approved",
          grant,
        });
        out.push(action);
      }
      if (!help && thread) {
        await this.recordNews(tx, customerId, thread.id, now);
      }
      return out;
    });
    let replied = false;
    for (const action of recorded) {
      const result = await this.deps.outbox.dispatch(input.scope, action.id);
      replied ||= action.kind === "dealer_text.send" && result.status === "sent";
    }
    // The news, once the answer above has its outcome; whatever may not go now waits for
    // housekeeping (DealerNewsDesk.sendWaiting).
    await this.deps.news?.offerWaiting(customerId);
    return { replied };
  }

  /**
   * The buyer's news that a dealer texted, through the news desk (docs/dealers.md, "News of a
   * dealer's text or call"): one row once a thread a UTC day, stored in this transaction and
   * offered by handle() once code's answer to the dealer has been sent, so its words can say
   * whether it was. Held for STOP, quiet hours, pacing or the day's cap, it waits and is never lost.
   */
  private async recordNews(tx: Tx, customerId: string, threadId: string, now: Date) {
    await this.deps.news?.recordDealerTexted(tx, { customerId, threadId, at: now });
  }

  /**
   * Housekeeping's step: lets go of every line whose thread has closed or whose number was
   * retired, so that number can serve the same dealership for another buyer. The count released.
   */
  async releaseIdle(): Promise<number> {
    return systemRun(this.deps.db, (tx) => releaseIdleLines(tx, this.deps.clock.now()));
  }

  /**
   * The provider's final word on a text we sent: stored once on the text, never changed after. A
   * report for a text no row names (one that is not ours, or arrived before its mark) changes nothing.
   */
  async markDelivery(input: {
    providerRef: string;
    delivery: "delivered" | "failed";
  }): Promise<boolean> {
    return systemRun(this.deps.db, async (tx) => {
      const marked = await tx
        .update(dealerTexts)
        .set({ delivery: input.delivery })
        .where(
          and(
            eq(dealerTexts.providerRef, input.providerRef),
            eq(dealerTexts.direction, "out"),
            isNull(dealerTexts.delivery),
          ),
        )
        .returning({ id: dealerTexts.id });
      return marked.length > 0;
    });
  }
}

/** The lock order for a text's claim and a dealer's stop, as src/dealers/locks.ts sets it. */
export async function lockForText(
  tx: Tx,
  input: { customerId: string; dealerId: string | null | undefined; claim?: Claim | undefined },
): Promise<void> {
  await lockCustomer(tx, input.customerId);
  if (input.claim) {
    await renewClaimForBuyer(tx, input.customerId, input.claim);
  }
  await lockDealerKeys(tx, { dealerIds: [input.dealerId] });
}
