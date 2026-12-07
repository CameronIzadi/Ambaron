// The timer pass of housekeeping: it writes the timers that are owed and hands the due ones
// to the router. It works across customers, as the owner role, because finding what is due
// cannot start from one customer. It sends nothing itself and reads none of the buyer's words. See
// docs/timers.md.

import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  notInArray,
  sql,
} from "drizzle-orm";
import type { ChannelOf } from "../alerts/channel.js";
import { type PassTimerOwed, passEndTextsOwed, passNoticesOwed } from "../billing/pass-store.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  actions,
  conversations,
  customers,
  events,
  messages,
  searches,
  type TimerKind,
  timers,
} from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { isClosing } from "../deletion/closing.js";
import type { IngestResult } from "../events/router.js";
import type { InboundEvent } from "../events/types.js";
import { StillLookingData } from "./handlers.js";
import { type PacingSettings, pacingNow } from "./pacing.js";
import { mustWait, TIMER_LIMITS, type TimerSettings } from "./settings.js";
import { timerTextKey, unaskedTextsToday } from "./unasked.js";

const DAY_MS = 86_400_000;
/** The most quiet buyers one pass looks at. The rest wait for the next. */
const IDLE_BUYERS_PER_PASS = 200;
/** The most tries at one step of a quiet stretch, a day apart, before it is left. */
const IDLE_TRIES = 14;
/**
 * How a timer ended when its text did not reach the buyer and never will, so that its step is
 * planned again a day later: held back by the limits on texting, when it was handled or when
 * its text was to be sent, or a text that definitely failed (a provider down for an hour must
 * not leave the search never asked about). Unasked texts that are off plan nothing until the
 * buyer texts START, and then the step is tried again. A text that could not be confirmed is
 * not among them: it may have reached the buyer.
 */
const TRY_AGAIN = [
  "skipped: quiet hours",
  "skipped: daily cap",
  "skipped: unasked texts are off",
  // Held by pacing (docs/alerts.md, rule 13). Planned again only once pacing allows its step.
  "skipped: paced",
  "not sent: the text failed",
];

/** The most passes of each kind of pass timer one pass plans. The rest wait for the next. */
const PASS_TIMERS_PER_PASS = 200;

/**
 * The windows of the two texts about a pass's end (docs/pass.md, rule 9). A notice is
 * not sent once fewer than this many hours of the pass are left: a day before the end it still
 * tells the buyer something, after the end nothing. And the text that a pass has ended is not
 * sent more than this many days after it ended: later than that it is news to nobody.
 */
export const PASS_NOTICE_LAST_HOURS = 24;
export const PASS_ENDED_TEXT_DAYS = 3;

/** PASS_ENDING_NOTICE_DAYS (docs/pass.md). */
export interface PassTimerSettings {
  noticeDays: number;
}

/** IDLE_ASK_DAYS and IDLE_PAUSE_DAYS (docs/searches.md, rule 10). */
export interface IdleSettings {
  askDays: number;
  pauseDays: number;
}

/**
 * The first moment from `from` on when a timer may be raised for the buyer: outside their quiet
 * hours and the minutes before them. Looked for ten minutes at a time, over a day at most.
 */
export function firstAwake(from: Date, timezone: string, settings: TimerSettings): Date {
  let at = from;
  for (let step = 0; step <= 144 && mustWait(at, timezone, settings); step += 1) {
    at = new Date(at.getTime() + 10 * 60_000);
  }
  return at;
}

/** A buyer with a running search, as the planning of the idle question reads them. */
interface QuietBuyer {
  customerId: string;
  timezone: string;
  unaskedOffAt: Date | null;
}

export interface TimerSweepDeps {
  db: Db;
  clock: Clock;
  settings: TimerSettings;
  /** The router's ingest. A raised timer reaches the queue through it, like any event. */
  ingest: (event: InboundEvent) => Promise<IngestResult>;
  /** When a quiet buyer is asked and paused. Left out, no still_looking timer is planned. */
  idle?: IdleSettings | undefined;
  /** When a Buying Pass's buyer is told it is ending. Left out, no pass timer is planned. */
  passTimers?: PassTimerSettings | undefined;
  /** The ladder of pacing (docs/alerts.md, rule 13). Left out, the provider's documented one. */
  pacing?: PacingSettings | undefined;
  /** Where the owner's daily count goes. The console unless a test says otherwise. */
  log?: ((line: string) => void) | undefined;
  /**
   * Which way a buyer's alerts go (src/alerts/channel.ts). The texted question and pause are for a
   * buyer Ambaron texts; a buyer reached by email has the idle pause by email
   * (src/alerts/mail-housekeeping.ts). Left out, every buyer is texted.
   */
  channelOf?: ChannelOf | undefined;
}

/** The owner's daily line: fixed words and counts, never an id. */
export function healthCountLine(counts: {
  healthy: number;
  atRisk: number;
  critical: number;
  optedOut: number;
  none: number;
  paced: number;
}): string {
  return `timers: conversations by the texting provider's status: healthy ${counts.healthy}, at risk ${counts.atRisk}, critical ${counts.critical}, opted out ${counts.optedOut}, none yet ${counts.none}; in a stretch of pacing ${counts.paced}`;
}

export class TimerSweep {
  /** The UTC day the owner's count was last logged, in this process's memory. */
  private countedOn: string | undefined;

  constructor(private readonly deps: TimerSweepDeps) {}

  /** The whole timer pass, in the order docs/timers.md gives, and the owner's count once a day. */
  async run(): Promise<{ planned: number; raised: number }> {
    const planned = await this.plan();
    const raised = await this.raise();
    await this.countHealth();
    return { planned, raised };
  }

  /**
   * One fixed line a day for the owner (docs/alerts.md, rule 13): how many customer conversations
   * are in each stored status of the texting provider's, and how many are in a stretch of pacing
   * in force. Counts only, never an id. "Once a day" is kept in this process's memory, so a
   * restart logs it again; a failure is logged in fixed words and the count is tried at the next
   * pass.
   */
  private async countHealth(): Promise<void> {
    const day = this.deps.clock.now().toISOString().slice(0, 10);
    if (this.countedOn === day) {
      return;
    }
    const log = this.deps.log ?? ((line: string) => console.info(line));
    try {
      const [row] = await systemRun(this.deps.db, (tx) =>
        tx
          .select({
            healthy: sql<number>`count(*) filter (where ${conversations.providerHealth} = 'healthy')::int`,
            atRisk: sql<number>`count(*) filter (where ${conversations.providerHealth} = 'at_risk')::int`,
            critical: sql<number>`count(*) filter (where ${conversations.providerHealth} = 'critical')::int`,
            optedOut: sql<number>`count(*) filter (where ${conversations.providerHealth} = 'opted_out')::int`,
            none: sql<number>`count(*) filter (where ${conversations.providerHealth} is null)::int`,
            // In force by the same time storedPacing reads: when the router stored the text.
            paced: sql<number>`count(*) filter (where ${conversations.pacedSince} is not null and not exists (select 1 from ${events} where ${events.customerId} = ${conversations.customerId} and ${events.type} = 'message.received' and ${events.receivedAt} > ${conversations.pacedSince}))::int`,
          })
          .from(conversations),
      );
      this.countedOn = day;
      log(
        healthCountLine(
          row ?? { healthy: 0, atRisk: 0, critical: 0, optedOut: 0, none: 0, paced: 0 },
        ),
      );
    } catch {
      log("timers: the count of conversations by the texting provider's status could not be read");
    }
  }

  /**
   * Writes the timers that are owed. Returns how many were written: still_looking, for a buyer
   * whose searches have gone quiet (docs/searches.md, rule 10), and the two about a Buying
   * Pass's end (docs/pass.md).
   */
  async plan(): Promise<number> {
    return (await this.planIdleBuyers()) + (await this.planPassTimers());
  }

  /**
   * The notice before a live pass ends, and the text once one has ended at its time. One timer a
   * pass of each kind, and one more a day later while its window is open when the last was held
   * back by the limits on texting (TRY_AGAIN), so a notice the cap or the quiet hours kept back
   * is tried again and never sent after its window. The handler checks the pass again.
   */
  private async planPassTimers(): Promise<number> {
    const passTimers = this.deps.passTimers;
    if (!passTimers) {
      return 0;
    }
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      let planned = 0;
      const notices = await passNoticesOwed(tx, {
        noticeDays: passTimers.noticeDays,
        lastHours: PASS_NOTICE_LAST_HOURS,
        limit: PASS_TIMERS_PER_PASS,
        tryAgain: TRY_AGAIN,
      });
      for (const owed of notices) {
        planned += await this.planPassTimer(tx, "pass_ending", owed, now);
      }
      const ends = await passEndTextsOwed(tx, {
        withinDays: PASS_ENDED_TEXT_DAYS,
        limit: PASS_TIMERS_PER_PASS,
        tryAgain: TRY_AGAIN,
      });
      for (const owed of ends) {
        planned += await this.planPassTimer(tx, "pass_ended", owed, now);
      }
      return planned;
    });
  }

  private async planPassTimer(
    tx: Tx,
    kind: Extract<TimerKind, "pass_ending" | "pass_ended">,
    owed: PassTimerOwed,
    now: Date,
  ): Promise<number> {
    const earlier = await tx
      .select({ dueAt: timers.dueAt, outcome: timers.outcome })
      .from(timers)
      .where(
        and(
          eq(timers.customerId, owed.customerId),
          eq(timers.kind, kind),
          sql`${timers.data} ->> 'passId' = ${owed.passId}`,
        ),
      )
      .orderBy(desc(timers.createdAt));
    const last = earlier[0];
    if (last && !TRY_AGAIN.includes(last.outcome ?? "")) {
      return 0;
    }
    const from = last ? new Date(Math.max(now.getTime(), last.dueAt.getTime() + DAY_MS)) : now;
    const written = await tx
      .insert(timers)
      .values({
        customerId: owed.customerId,
        kind,
        dueAt: firstAwake(from, owed.timezone, this.deps.settings),
        // One timer for each try for each pass and the moment it is about.
        dedupeKey: `${kind}:${owed.passId}:${owed.at.toISOString()}:${earlier.length}`,
        subjectAt: owed.at,
        data: { passId: owed.passId },
      })
      .onConflictDoNothing({ target: timers.dedupeKey })
      .returning({ id: timers.id });
    return written.length;
  }

  /** The still_looking timers owed to buyers whose searches have gone quiet. */
  private async planIdleBuyers(): Promise<number> {
    const idle = this.deps.idle;
    if (!idle) {
      return 0;
    }
    const now = this.deps.clock.now();
    const quietSince = new Date(now.getTime() - idle.askDays * DAY_MS);
    const lastText = sql`(select max(${messages.createdAt}) from ${messages} where ${messages.customerId} = ${searches.customerId} and ${messages.direction} = 'in')`;
    // A stretch of pacing in force on any of the buyer's conversations (src/timers/pacing.ts),
    // by the time storedPacing reads, when the router stored the buyer's latest text: the ladder
    // may owe them its one question before they have been quiet for IDLE_ASK_DAYS.
    const lastTextStored = sql`(select max(${events.receivedAt}) from ${events} where ${events.customerId} = ${searches.customerId} and ${events.type} = 'message.received')`;
    const inStretch = sql`exists (select 1 from ${conversations} where ${conversations.customerId} = ${searches.customerId} and ${conversations.pacedSince} is not null and (${lastTextStored} is null or ${lastTextStored} <= ${conversations.pacedSince}))`;
    // A buyer has a place here when a search of theirs is running and either they have been
    // asked, or they have sent no text for IDLE_ASK_DAYS, or a stretch of pacing is in force.
    // With no text at all, the time their oldest running search was made stands in for their
    // last text.
    const quiet = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          customerId: searches.customerId,
          timezone: customers.timezone,
          unaskedOffAt: customers.unaskedOffAt,
        })
        .from(searches)
        .innerJoin(customers, eq(customers.id, searches.customerId))
        // A buyer being deleted is planned nothing (docs/deletion.md).
        .where(and(eq(searches.status, "active"), isNull(customers.closingAt)))
        .groupBy(searches.customerId, customers.timezone, customers.unaskedOffAt)
        .having(
          sql`bool_or(${searches.idleAskedAt} is not null) or coalesce(${lastText}, min(${searches.createdAt})) <= ${quietSince.toISOString()}::timestamptz or bool_or(${inStretch})`,
        )
        .orderBy(asc(searches.customerId))
        .limit(IDLE_BUYERS_PER_PASS),
    );
    let planned = 0;
    for (const buyer of quiet) {
      if (this.deps.channelOf && (await this.deps.channelOf(buyer.customerId)) !== "text") {
        continue;
      }
      planned += await systemRun(this.deps.db, (tx) => this.planIdle(tx, buyer, now, idle));
    }
    return planned;
  }

  /**
   * One quiet buyer's next step, under their lock. The question is the step "ask". It counts
   * as asked only once its text is recorded as sent: idle_asked_at is then set from that
   * moment. Any text from the buyer after it clears idle_asked_at, and the searches keep
   * running. IDLE_PAUSE_DAYS after it, with no text in between, the step is "pause". Nothing
   * is planned while unasked texts are off. Returns how many timers it wrote.
   */
  private async planIdle(
    tx: Tx,
    buyer: QuietBuyer,
    now: Date,
    idle: IdleSettings,
  ): Promise<number> {
    await lockCustomer(tx, buyer.customerId);
    // A door that closed since the pass found this buyer: nothing is planned (docs/deletion.md).
    if (await isClosing(tx, buyer.customerId)) {
      return 0;
    }
    const running = await tx
      .select({ id: searches.id, idleAskedAt: searches.idleAskedAt, createdAt: searches.createdAt })
      .from(searches)
      .where(and(eq(searches.customerId, buyer.customerId), eq(searches.status, "active")));
    if (running.length === 0) {
      return 0;
    }
    const [latest] = await tx
      .select({ at: max(messages.createdAt) })
      .from(messages)
      .where(and(eq(messages.customerId, buyer.customerId), eq(messages.direction, "in")));
    const lastText = latest?.at ?? null;
    const ids = running.map((row) => row.id);
    const askedTimes = running.flatMap((row) =>
      row.idleAskedAt ? [row.idleAskedAt.getTime()] : [],
    );
    const askedAt = askedTimes.length > 0 ? new Date(Math.max(...askedTimes)) : undefined;
    if (askedAt) {
      if (lastText && lastText.getTime() > askedAt.getTime()) {
        // The buyer answered, in any words.
        await tx
          .update(searches)
          .set({ idleAskedAt: null })
          .where(and(eq(searches.customerId, buyer.customerId), isNotNull(searches.idleAskedAt)));
        return 0;
      }
      if (await this.questionUndelivered(tx, buyer.customerId, askedAt)) {
        // The report came after the clock had started. The buyer was not asked after all.
        await tx
          .update(searches)
          .set({ idleAskedAt: null })
          .where(and(eq(searches.customerId, buyer.customerId), isNotNull(searches.idleAskedAt)));
        return 0;
      }
    }
    // Pacing (docs/alerts.md, rule 13), read under the buyer's lock. When the ladder has come
    // to its one question, that question is planned, due when the ladder says, whether or not
    // the buyer has been quiet for IDLE_ASK_DAYS. In a stretch nothing ordinary is planned, on
    // any rung: its only question is the paced one, and a buyer in a stretch keeps their searches
    // running until they text. Outside one, an ordinary step is planned only on "open".
    // `ordinary` says whether the ordinary question or pause may be planned now.
    const pacing = await pacingNow(
      tx,
      { customerId: buyer.customerId, timezone: buyer.timezone, now },
      this.deps.pacing,
    );
    if (pacing.state === "question") {
      return buyer.unaskedOffAt
        ? 0
        : this.planStep(tx, buyer, "ask", pacing.pacedSince, ids, now, pacing.dueAt);
    }
    const ordinary = pacing.state === "open" && !pacing.inStretch;
    if (askedAt) {
      if (buyer.unaskedOffAt || now.getTime() < askedAt.getTime() + idle.pauseDays * DAY_MS) {
        return 0;
      }
      if (!ordinary) {
        return 0;
      }
      const asked = running.filter((row) => row.idleAskedAt !== null).map((row) => row.id);
      return this.planStep(tx, buyer, "pause", askedAt, asked, now);
    }
    if (buyer.unaskedOffAt) {
      return 0;
    }
    const since = lastText ?? new Date(Math.min(...running.map((row) => row.createdAt.getTime())));
    if (since.getTime() > now.getTime() - idle.askDays * DAY_MS) {
      return 0;
    }
    // A question of this quiet stretch whose text is recorded as sent: the searches it named
    // count as asked from the moment it was sent.
    const asks = await tx
      .select({ id: timers.id, data: timers.data })
      .from(timers)
      .where(
        and(
          eq(timers.customerId, buyer.customerId),
          eq(timers.kind, "still_looking"),
          eq(timers.subjectAt, since),
          eq(timers.outcome, "sent"),
          sql`${timers.data}->>'step' = 'ask'`,
          // The paced question starts no pause clock: after it nothing goes until the buyer texts.
          sql`coalesce(${timers.data}->>'paced', '') <> 'true'`,
        ),
      );
    for (const ask of asks) {
      // A question the provider later reported as not delivered never reached the buyer, so
      // the pause clock does not start from it.
      const [text] = await tx
        .select({ sentAt: actions.sentAt })
        .from(actions)
        .where(
          and(
            eq(actions.customerId, buyer.customerId),
            eq(actions.idempotencyKey, timerTextKey(ask.id)),
            eq(actions.status, "sent"),
            isNull(actions.undeliveredAt),
          ),
        )
        .limit(1);
      if (!text?.sentAt) {
        continue;
      }
      const about = StillLookingData.safeParse(ask.data);
      const named = about.success ? ids.filter((id) => about.data.searchIds.includes(id)) : [];
      if (named.length === 0) {
        continue;
      }
      await tx
        .update(searches)
        .set({ idleAskedAt: text.sentAt })
        .where(
          and(
            inArray(searches.id, named),
            eq(searches.status, "active"),
            isNull(searches.idleAskedAt),
          ),
        );
      return 0;
    }
    if (!ordinary) {
      return 0;
    }
    return this.planStep(tx, buyer, "ask", since, ids, now);
  }

  /**
   * Whether the question the searches count as asked from was later reported as not
   * delivered: an ask's text, sent at that moment, that carries the provider's report.
   */
  private async questionUndelivered(tx: Tx, customerId: string, askedAt: Date) {
    const asks = await tx
      .select({ id: timers.id })
      .from(timers)
      .where(
        and(
          eq(timers.customerId, customerId),
          eq(timers.kind, "still_looking"),
          eq(timers.outcome, "sent"),
          sql`${timers.data}->>'step' = 'ask'`,
        ),
      );
    if (asks.length === 0) {
      return false;
    }
    const [text] = await tx
      .select({ id: actions.id })
      .from(actions)
      .where(
        and(
          eq(actions.customerId, customerId),
          inArray(
            actions.idempotencyKey,
            asks.map((ask) => timerTextKey(ask.id)),
          ),
          eq(actions.sentAt, askedAt),
          isNotNull(actions.undeliveredAt),
        ),
      )
      .limit(1);
    return text !== undefined;
  }

  /** Whether the provider reported, after taking it, that a timer's text was not delivered. */
  private async reportedUndelivered(tx: Tx, customerId: string, timerId: string) {
    const [text] = await tx
      .select({ id: actions.id })
      .from(actions)
      .where(
        and(
          eq(actions.customerId, customerId),
          eq(actions.idempotencyKey, timerTextKey(timerId)),
          isNotNull(actions.undeliveredAt),
        ),
      )
      .limit(1);
    return text !== undefined;
  }

  /**
   * Writes the timer for one step of a quiet stretch, if one is owed: when there is none yet,
   * or the last one's text did not reach the buyer (TRY_AGAIN, or a text the provider took and
   * later reported as not delivered), in which case the next is due a day after it, up to
   * IDLE_TRIES. A step whose timer is still waiting, or that ended any other way, gets none.
   */
  private async planStep(
    tx: Tx,
    buyer: QuietBuyer,
    step: StillLookingData["step"],
    subjectAt: Date,
    searchIds: string[],
    now: Date,
    /**
     * Given for the one question of a stretch of pacing: when the ladder says it is due. Its
     * timers are kept apart from the ordinary question's, marked `paced`, and its subject is the
     * stretch's start, so a new stretch gets a question of its own.
     */
    pacedDue?: Date,
  ): Promise<number> {
    const paced = pacedDue !== undefined;
    const earlier = await tx
      .select({ id: timers.id, dueAt: timers.dueAt, outcome: timers.outcome })
      .from(timers)
      .where(
        and(
          eq(timers.customerId, buyer.customerId),
          eq(timers.kind, "still_looking"),
          eq(timers.subjectAt, subjectAt),
          sql`${timers.data}->>'step' = ${step}`,
          paced
            ? sql`${timers.data}->>'paced' = 'true'`
            : sql`coalesce(${timers.data}->>'paced', '') <> 'true'`,
        ),
      )
      .orderBy(desc(timers.dueAt));
    const last = earlier[0];
    if (earlier.length >= IDLE_TRIES) {
      return 0;
    }
    if (last) {
      const owed =
        TRY_AGAIN.includes(last.outcome ?? "") ||
        (last.outcome === "sent" &&
          (await this.reportedUndelivered(tx, buyer.customerId, last.id)));
      if (!owed) {
        return 0;
      }
    }
    const from = new Date(
      Math.max(
        now.getTime(),
        last ? last.dueAt.getTime() + DAY_MS : 0,
        pacedDue ? pacedDue.getTime() : 0,
      ),
    );
    const data: StillLookingData = {
      step,
      searchIds: searchIds.slice(0, 50),
      ...(paced ? { paced: true as const } : {}),
    };
    const written = await tx
      .insert(timers)
      .values({
        customerId: buyer.customerId,
        kind: "still_looking",
        dueAt: firstAwake(from, buyer.timezone, this.deps.settings),
        // One timer for each try at each step of each quiet stretch, and of each stretch of
        // pacing for its question.
        dedupeKey: `still_looking:${paced ? "paced" : step}:${buyer.customerId}:${subjectAt.toISOString()}:${earlier.length}`,
        subjectAt,
        data,
      })
      .onConflictDoNothing({ target: timers.dedupeKey })
      .returning({ id: timers.id });
    return written.length;
  }

  /**
   * The count the daily cap is checked against for each of these customers: their unasked
   * texts today (unaskedTextsToday), and the timers raised in the last day whose run has not
   * yet ended and has not yet written its text down. A raised timer's text is not written
   * until its run, which a slow queue can hold, so without those a pass could raise more than
   * the cap before any of them is handled. One whose text is written is counted by the text
   * alone, so nothing is counted twice. The run checks the cap again, under the buyer's lock,
   * before it writes a word.
   */
  private async countedToday(
    tx: Tx,
    waiting: readonly { customerId: string; timezone: string }[],
    now: Date,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const buyer of waiting) {
      const sent = await unaskedTextsToday(tx, { ...buyer, now });
      const inFlight = await tx
        .select({ id: timers.id })
        .from(timers)
        .where(
          and(
            eq(timers.customerId, buyer.customerId),
            gt(timers.raisedAt, new Date(now.getTime() - DAY_MS)),
            isNull(timers.handledAt),
          ),
        );
      const written =
        inFlight.length === 0
          ? []
          : await tx
              .select({ key: actions.idempotencyKey })
              .from(actions)
              .where(
                and(
                  eq(actions.customerId, buyer.customerId),
                  inArray(
                    actions.idempotencyKey,
                    inFlight.map((row) => timerTextKey(row.id)),
                  ),
                ),
              );
      const unwritten = inFlight.length - written.length;
      counts.set(buyer.customerId, sent + unwritten);
    }
    return counts;
  }

  /**
   * Hands each due timer to the router as one event, inside the limits on texting the buyer, and
   * marks it as raised. Returns how many were handed over.
   */
  async raise(): Promise<number> {
    const now = this.deps.clock.now();
    const cap = this.deps.settings.unaskedPerDay;
    // Read in one short transaction that is closed before anything is handed over: with
    // the in-process queue the run happens inside ingest, and it needs the connection.
    const { due, counts } = await systemRun(this.deps.db, async (tx) => {
      // Who may be texted now is decided for each customer first, and only then are
      // timers read. Read the other way round, the timers of customers who are asleep or
      // at their cap would fill the pass and keep everyone behind them waiting.
      const waiting = await tx
        .select({ customerId: timers.customerId, timezone: customers.timezone })
        .from(timers)
        .innerJoin(customers, eq(timers.customerId, customers.id))
        // A buyer being deleted is raised nothing (docs/deletion.md).
        .where(and(isNull(timers.raisedAt), lte(timers.dueAt, now), isNull(customers.closingAt)))
        .groupBy(timers.customerId, customers.timezone)
        .orderBy(sql`min(${timers.dueAt})`, asc(timers.customerId))
        .limit(TIMER_LIMITS.customersPerPass);
      // Quiet hours hold everything of the buyer's. A timer stays due.
      const awakeBuyers = waiting.filter((row) => !mustWait(now, row.timezone, this.deps.settings));
      const awake = awakeBuyers.map((row) => row.customerId);
      if (awake.length === 0) {
        return { due: [], counts: new Map<string, number>() };
      }
      const lately = await this.countedToday(tx, awakeBuyers, now);
      const capped = awake.filter((customerId) => (lately.get(customerId) ?? 0) >= cap);
      const rows = await tx
        .select({ id: timers.id, customerId: timers.customerId, kind: timers.kind })
        .from(timers)
        .where(
          and(
            isNull(timers.raisedAt),
            lte(timers.dueAt, now),
            inArray(timers.customerId, awake),
            // At the buyer's cap nothing goes.
            capped.length === 0 ? undefined : notInArray(timers.customerId, capped),
          ),
        )
        .orderBy(asc(timers.dueAt), asc(timers.createdAt), asc(timers.id))
        // More than are raised: a customer can reach the buyer's cap part-way through the pass.
        .limit(TIMER_LIMITS.timersRaisedPerPass * 10);
      return { due: rows, counts: lately };
    });

    let raised = 0;
    for (const timer of due) {
      if (raised >= TIMER_LIMITS.timersRaisedPerPass) {
        break;
      }
      const soFar = counts.get(timer.customerId) ?? 0;
      if (soFar >= cap) {
        continue;
      }
      try {
        // The event's id is the timer's own id, so a second hand-over is dropped as a
        // duplicate by the router. Whatever the router answered, the timer is done with.
        await this.deps.ingest({
          type: "timer.fired",
          source: "schedule",
          externalId: timer.id,
          customerId: timer.customerId,
          kind: timer.kind,
          data: { timerId: timer.id },
        });
      } catch {
        // Left unmarked, so the next pass hands it over again. The others still go.
        continue;
      }
      await systemRun(this.deps.db, (tx) =>
        tx
          .update(timers)
          .set({ raisedAt: now })
          .where(and(eq(timers.id, timer.id), isNull(timers.raisedAt))),
      );
      counts.set(timer.customerId, soFar + 1);
      raised += 1;
    }
    return raised;
  }
}
