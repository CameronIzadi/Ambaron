// How many texts the buyer has had today that they did not ask for (docs/timers.md, "The daily
// cap"; docs/alerts.md, rule 6). One definition, read by every place that holds the cap: the
// timer handler, the timer pass, the scheduled check of searches and the alert tool.
//
// The day is the buyer's calendar day on their own clock, not the last 24 hours. Checks run at
// fixed times of the buyer's day, so a rolling window would hold a search back because of its
// own alert of the day before, sent a minute later on the clock than today's check.

import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { actions } from "../db/schema.js";
import { dayStartOnClock } from "../searches/schedule.js";

/** The states of a text that count: on its way, gone, or that may have gone. */
export const COUNTED = ["approved", "sending", "sent", "unknown"] as const;

/** The key of the one text a timer may send. */
export function timerTextKey(timerId: string): string {
  return idempotencyKey("timer", timerId);
}

/** The key of the one alert a search.found event may send. */
export function alertTextKey(eventId: string): string {
  return idempotencyKey("alert", eventId);
}

/**
 * The buyer's unasked texts on the current calendar day of their own clock: their texts and
 * emails tagged `unasked` (a timer's, an alert's, the idle pause's) that went out, may have, or are on their way. A text is
 * placed on the day it was sent, or, while it has not been, on the day it was recorded, so a
 * text recorded before midnight and sent after it counts on the day it reached the buyer. A
 * text that failed or was ended unsent, a timer that said nothing and an alert run that sent
 * nothing are not counted. The query names the customer, so it gives the same answer as the
 * owner role and in the buyer's scope. Read it under the buyer's lock, so two texts decided
 * together cannot both find room for one more.
 */
export async function unaskedTextsToday(
  tx: Tx,
  input: { customerId: string; timezone: string; now: Date },
): Promise<number> {
  const since = dayStartOnClock(input.now, input.timezone);
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, input.customerId),
        // An unasked email to the customer counts as an unasked text does: the cap is on what the
        // customer did not ask for, whichever way it reached them (docs/alerts.md, "Alerts by
        // email").
        inArray(actions.kind, ["message.send", "mail.send"]),
        inArray(actions.status, [...COUNTED]),
        sql`(${actions.payload}->>'unasked') = 'true'`,
        // News from a dealer's run has a cap of its own (PASS_NEWS_PER_DAY, src/dealers/news.ts).
        sql`(${actions.payload}->>'passNews') is distinct from 'true'`,
        gte(sql`coalesce(${actions.sentAt}, ${actions.createdAt})`, since),
      ),
    );
  return row?.count ?? 0;
}

/**
 * The buyer's texts of news from dealers' runs (marked `passNews`) on the current calendar day of
 * their own clock, counted as unaskedTextsToday counts, against PASS_NEWS_PER_DAY. `except` leaves
 * out the text being claimed, so the outbox's claim asks whether this one still has room on the
 * day it is actually sent. Read it under the buyer's lock.
 */
export async function passNewsToday(
  tx: Tx,
  input: { customerId: string; timezone: string; now: Date; except?: string | undefined },
): Promise<number> {
  const since = dayStartOnClock(input.now, input.timezone);
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, input.customerId),
        eq(actions.kind, "message.send"),
        inArray(actions.status, [...COUNTED]),
        sql`(${actions.payload}->>'passNews') = 'true'`,
        gte(sql`coalesce(${actions.sentAt}, ${actions.createdAt})`, since),
        ...(input.except ? [sql`${actions.id} <> ${input.except}`] : []),
      ),
    );
  return row?.count ?? 0;
}
