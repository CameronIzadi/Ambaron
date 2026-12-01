// What a timer.fired event does. No model is asked: code reads the timer and what it is
// about again, in the buyer's scope, and sends one text in fixed words or none. See docs/timers.md.

import { and, eq, inArray, isNotNull, isNull, max } from "drizzle-orm";
import { z } from "zod";
import { type Outbox, UNASKED_HELD } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import type { Clock } from "../core/clock.js";
import type { Tx } from "../db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../db/queries.js";
import { actions, customers, messages, searches, type TimerKind, timers } from "../db/schema.js";
import type { Scope } from "../db/scope.js";
import type { TimerFired } from "../events/types.js";
import { type PacingSettings, pacingNow } from "./pacing.js";
import { DEFAULT_TIMEZONE, mustWait, type TimerSettings } from "./settings.js";
import { timerTextKey, unaskedTextsToday } from "./unasked.js";
import {
  STILL_LOOKING_PACED_TEXT,
  STILL_LOOKING_PAUSED_TEXT,
  STILL_LOOKING_TEXT,
} from "./wording.js";

export type TimerRow = typeof timers.$inferSelect;

/** Handles one kind of timer, in the buyer's scope, and returns how it ended. */
export type KindHandler = (scope: Scope, timer: TimerRow) => Promise<string>;

/** What sending a timer's text needs: the outbox, the clock and the limits on texting unasked. */
export interface TimerSendDeps {
  outbox: Outbox;
  clock: Clock;
  settings: TimerSettings;
}

export interface TimerHandlersDeps extends TimerSendDeps {
  /** Handlers for further kinds. They win over the built-in ones. */
  more?: Partial<Record<TimerKind, KindHandler>>;
  /** The ladder of pacing (docs/alerts.md, rule 13). Left out, the provider's documented one. */
  pacing?: PacingSettings | undefined;
}

/** What the check of the stored rows decided: the words to send, or why nothing is sent. */
export type TimerVerdict =
  | {
      body: string;
      /**
       * What a pass's timer text carries for the outbox to check again at its claim: its pass,
       * its kind and the last moment it may still go (docs/pass.md, rule 9).
       */
      passTimer?: { passId: string; kind: "pass_ending" | "pass_ended"; until: string };
    }
  | { skip: string };

/**
 * Why a timer handled now may not text the buyer, if it may not. The limits are checked here,
 * when the text would be written, and not only when the timer was raised: a queue can hold a
 * raised timer past the start of the buyer's quiet hours, or until other timers have used up
 * their day.
 */
async function heldBack(tx: Tx, deps: TimerSendDeps, timer: TimerRow): Promise<string | undefined> {
  // Read at this moment, under the buyer's lock, not when the event was raised.
  const now = deps.clock.now();
  const [customer] = await tx.select({ timezone: customers.timezone }).from(customers).limit(1);
  if (mustWait(now, customer?.timezone ?? DEFAULT_TIMEZONE, deps.settings)) {
    return "quiet hours";
  }
  const today = await unaskedTextsToday(tx, {
    customerId: timer.customerId,
    timezone: customer?.timezone ?? DEFAULT_TIMEZONE,
    now,
  });
  if (today >= deps.settings.unaskedPerDay) {
    return "daily cap";
  }
  return undefined;
}

/**
 * Sends the one text a timer may send, or none. The check and the record of the text are
 * one transaction under the buyer's lock, so the facts cannot move between them. The limits on
 * texting unasked are checked in the same transaction. A timer they hold back is not sent and
 * is not queued again: its outcome says why, and a later timer is the only way to text the buyer. The text's key is
 * made from the timer's id: a second try finds the first record and sends nothing twice.
 * Exported so that a handler for a further kind sends the same way.
 */
export async function sendTimerText(
  deps: TimerSendDeps,
  scope: Scope,
  timer: TimerRow,
  check: (tx: Tx) => Promise<TimerVerdict>,
): Promise<string> {
  const recorded = await scope.run(async (tx) => {
    await lockCustomer(tx, scope.customerId);
    // A text an earlier try wrote down stands, whatever the rows say by now: housekeeping
    // would send it in any case, and the outcome must say what really happened to it.
    const before = await deps.outbox.findByKey(tx, timerTextKey(timer.id));
    if (before) {
      return { actionId: before.id };
    }
    const held = await heldBack(tx, deps, timer);
    if (held) {
      return { skip: held };
    }
    const verdict = await check(tx);
    if ("skip" in verdict) {
      return verdict;
    }
    const { action } = await deps.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "message.send",
      idempotencyKey: timerTextKey(timer.id),
      payload: {
        conversationId: await ensureCustomerConversation(tx, scope.customerId),
        body: verdict.body,
        // A text of code's own. If it fails, no second text about that is raised.
        notice: true,
        // The buyer did not ask for it: the outbox checks the limits again when it sends,
        // and the day's cap counts it.
        unasked: true,
        ...(verdict.passTimer ? { passTimer: verdict.passTimer } : {}),
      },
      status: "approved",
      grant: allowMessageToCustomer(`a reminder from timer ${timer.id}`),
    });
    return { actionId: action.id };
  });
  if ("skip" in recorded) {
    return `skipped: ${recorded.skip}`;
  }
  return dispatchTimerText(deps, scope, recorded.actionId);
}

/**
 * Sends a text that a timer's run wrote down, and says what became of it. Exported so
 * that a handler whose text is recorded another way ends the same way.
 */
export async function dispatchTimerText(
  deps: { outbox: Outbox },
  scope: Scope,
  actionId: string,
): Promise<string> {
  const result = await deps.outbox.dispatch(scope, actionId);
  let status: string = result.status;
  let error = "error" in result ? result.error : null;
  if (result.status === "skipped") {
    // An earlier try already dealt with this text. What became of it is on its record.
    const [action] = await scope.run((tx) =>
      tx
        .select({ status: actions.status, error: actions.error })
        .from(actions)
        .where(eq(actions.id, actionId))
        .limit(1),
    );
    status = action?.status ?? "unknown";
    error = action?.error ?? null;
  }
  if (status === "sent") {
    return "sent";
  }
  if (status === "failed") {
    // Held when it was to be sent: the timer ends as one held back when it was handled, so
    // its step is planned again.
    if (error === UNASKED_HELD.quiet) {
      return "skipped: quiet hours";
    }
    if (error === UNASKED_HELD.off) {
      return "skipped: unasked texts are off";
    }
    if (error === UNASKED_HELD.paced) {
      return "skipped: paced";
    }
    return "not sent: the text failed";
  }
  // Unknown, or still marked as being sent by a try that died. Neither is tried again.
  return "not confirmed";
}

export class TimerHandlers {
  private readonly handlers: Partial<Record<TimerKind, KindHandler>>;

  constructor(private readonly deps: TimerHandlersDeps) {
    this.handlers = {
      still_looking: (scope, timer) => this.stillLooking(scope, timer),
      ...deps.more,
    };
  }

  /** Handles one timer.fired event in the buyer's scope and returns how the timer ended. */
  async handle(scope: Scope, event: z.infer<typeof TimerFired>): Promise<string> {
    const timerId = z.uuid().safeParse(event.data.timerId);
    // A timer event that names no stored timer of the buyer's, of this kind, says nothing. Only
    // the housekeeping pass writes timers, so nothing else can make them a text.
    const found = timerId.success
      ? await scope.run(async (tx) => {
          await lockCustomer(tx, scope.customerId);
          const [row] = await tx
            .select()
            .from(timers)
            .where(and(eq(timers.id, timerId.data), eq(timers.kind, event.kind)))
            .limit(1);
          // The clock is read under the lock, at the moment the event is handled.
          return row && { row, due: row.dueAt.getTime() <= this.deps.clock.now().getTime() };
        })
      : undefined;
    if (!found) {
      return "skipped: no such timer";
    }
    const timer = found.row;
    if (!found.due && !timer.handledAt) {
      // An event that names a timer before it is due. Only the housekeeping pass raises one,
      // and only once it is due, so this is not that pass: it is ignored, and the row is left
      // as it was for its own time.
      return "skipped: not due yet";
    }
    if (timer.handledAt) {
      // A run that died after writing the outcome. There is nothing left to do.
      return timer.outcome ?? "skipped: already handled";
    }
    const handler = this.handlers[timer.kind];
    const outcome = handler
      ? await handler(scope, timer)
      : "skipped: nothing handles this kind yet";
    await scope.run((tx) =>
      tx
        .update(timers)
        .set({ outcome, handledAt: this.deps.clock.now() })
        .where(eq(timers.id, timer.id)),
    );
    return outcome;
  }

  /**
   * A buyer whose searches have gone quiet (docs/searches.md, rule 10). The timer pass plans
   * one of two steps: "ask" whether they are still looking, and, IDLE_PAUSE_DAYS after that
   * question was delivered with no text from them in between, "pause" the searches and say so.
   * The stored rows are read again here, under the buyer's lock, before a word is written: a
   * search still running, no text from the buyer since the moment the timer was made for, and
   * unasked texts not switched off. The pause and its text are one transaction, so the
   * searches are never paused without the text being written down.
   */
  private stillLooking(scope: Scope, timer: TimerRow): Promise<string> {
    return sendTimerText(this.deps, scope, timer, async (tx) => {
      const about = StillLookingData.safeParse(timer.data);
      if (!about.success || !timer.subjectAt) {
        return { skip: "the timer names no search" };
      }
      const [customer] = await tx
        .select({ unaskedOffAt: customers.unaskedOffAt, timezone: customers.timezone })
        .from(customers)
        .limit(1);
      if (!customer || customer.unaskedOffAt) {
        return { skip: "unasked texts are off" };
      }
      const paced = about.data.paced === true;
      const [latest] = await tx
        .select({ at: max(messages.createdAt) })
        .from(messages)
        .where(eq(messages.direction, "in"));
      if (latest?.at && latest.at.getTime() > timer.subjectAt.getTime()) {
        return { skip: "the buyer has texted since" };
      }
      const running = await tx
        .select({ id: searches.id })
        .from(searches)
        .where(
          and(
            inArray(searches.id, about.data.searchIds),
            eq(searches.status, "active"),
            // The paced question asks about every running search, whether or not an earlier
            // question of a quiet stretch named it.
            paced
              ? undefined
              : about.data.step === "ask"
                ? isNull(searches.idleAskedAt)
                : isNotNull(searches.idleAskedAt),
          ),
        );
      if (running.length === 0) {
        return { skip: "no search is running" };
      }
      // Pacing (docs/alerts.md, rule 13), read under the lock with the rest. In a stretch the
      // ordinary timers do not run, whatever its rung: the only question of a stretch is the paced
      // one, sent on "question" once it is due, and the pause waits, so a buyer in a stretch keeps
      // their searches until they text. Outside a stretch the ordinary question and the pause go
      // on "open" alone (a stored critical or opted_out holds them).
      const now = this.deps.clock.now();
      const pacing = await pacingNow(
        tx,
        {
          customerId: scope.customerId,
          timezone: customer.timezone ?? DEFAULT_TIMEZONE,
          now,
        },
        this.deps.pacing,
      );
      if (paced) {
        return pacing.state === "question" && now.getTime() >= pacing.dueAt.getTime()
          ? { body: STILL_LOOKING_PACED_TEXT }
          : { skip: "paced" };
      }
      if (pacing.inStretch || pacing.state !== "open") {
        return { skip: "paced" };
      }
      if (about.data.step === "ask") {
        return { body: STILL_LOOKING_TEXT };
      }
      await tx
        .update(searches)
        .set({ status: "paused" })
        .where(
          and(
            inArray(
              searches.id,
              running.map((row) => row.id),
            ),
            eq(searches.status, "active"),
          ),
        );
      return { body: STILL_LOOKING_PAUSED_TEXT };
    });
  }
}

/** What a still_looking timer is about, as the timer pass writes it. */
export const StillLookingData = z.object({
  step: z.enum(["ask", "pause"]),
  searchIds: z.array(z.uuid()).min(1).max(50),
  /**
   * Set on the one question of a stretch of pacing (docs/alerts.md, rule 13), which the timer
   * pass plans when the ladder reaches it, whether or not the buyer has been quiet for
   * IDLE_ASK_DAYS. Only ever on the step "ask".
   */
  paced: z.literal(true).optional(),
});
export type StillLookingData = z.infer<typeof StillLookingData>;
