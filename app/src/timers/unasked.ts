// How many texts the buyer has had today that they did not ask for (docs/timers.md, "The daily
// cap"; docs/alerts.md, rule 6). One definition, read by every place that holds the cap: the
// timer handler, the timer pass, the scheduled check of searches and the alert tool.
//
// The day is the buyer's calendar day on their own clock, not the last 24 hours. Checks run at
// fixed times of the buyer's day, so a rolling window would hold a search back because of its
// own alert of the day before, sent a minute later on the clock than today's check.

import { and, eq, gte, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { actions, events, timers } from "../db/schema.js";
import { dayStartOnClock } from "../searches/schedule.js";

/** The states of a text that count: on its way, gone, or that may have gone. */
const COUNTED = ["approved", "sending", "sent", "unknown"] as const;

/** The key of the one text a timer may send. */
export function timerTextKey(timerId: string): string {
  return idempotencyKey("timer", timerId);
}

/** The key of the one alert a search.found event may send. */
export function alertTextKey(eventId: string): string {
  return idempotencyKey("alert", eventId);
}

/**
 * The buyer's unasked texts on the current calendar day of their own clock: texts recorded for
 * a timer or for an alert that went out, may have, or are on their way. A text that failed or
 * was cancelled, a timer that said nothing and an alert run that sent nothing are not counted.
 * Each query names the customer, so it gives the same answer as the owner role and in the
 * buyer's scope. Read it under the buyer's lock, so two texts decided together cannot both
 * find room for one more.
 */
export async function unaskedTextsToday(
  tx: Tx,
  input: { customerId: string; timezone: string; now: Date },
): Promise<number> {
  const since = dayStartOnClock(input.now, input.timezone);
  // The timers and events whose text could have been written today. One that was settled
  // before the day began wrote nothing today.
  const raised = await tx
    .select({ id: timers.id })
    .from(timers)
    .where(
      and(
        eq(timers.customerId, input.customerId),
        isNotNull(timers.raisedAt),
        or(isNull(timers.handledAt), gte(timers.handledAt, since)),
      ),
    );
  const found = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.customerId, input.customerId),
        eq(events.type, "search.found"),
        or(isNull(events.processedAt), gte(events.processedAt, since)),
      ),
    );
  const keys = [
    ...raised.map((row) => timerTextKey(row.id)),
    ...found.map((row) => alertTextKey(row.id)),
  ];
  if (keys.length === 0) {
    return 0;
  }
  const texts = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, input.customerId),
        eq(actions.kind, "message.send"),
        inArray(actions.idempotencyKey, keys),
        gte(actions.createdAt, since),
        inArray(actions.status, [...COUNTED]),
      ),
    );
  return texts.length;
}
