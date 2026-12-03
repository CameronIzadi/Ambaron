// How the texting provider's word on a buyer's chat paces the texts the buyer did not ask for
// (docs/alerts.md, "Pacing"; Cameron's decision of 2026-11-30, "Yes, pace them"). Read from the
// buyer's stored rows alone, by every place that decides an unasked text. Every query names the
// customer itself, so it gives the same answer as the owner role and in the buyer's scope; read
// it under the buyer's lock where a text is then written.

import { and, eq, inArray, max, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { actions, conversations, events, type ProviderHealth } from "../db/schema.js";
import { dayStartDaysAfter } from "../searches/schedule.js";
import { COUNTED } from "./unasked.js";

/** PACING_FIRST_DAYS, PACING_SECOND_DAYS and PACING_QUESTION_DAYS (docs/alerts.md, rule 13). */
export interface PacingSettings {
  firstDays: number;
  secondDays: number;
  questionDays: number;
}

/** The provider's ladder, as Linq's documentation of 2026-11-30 gives it, and the settings' defaults. */
export const DEFAULT_PACING: PacingSettings = { firstDays: 1, secondDays: 3, questionDays: 3 };

/** The settings as the rest of the code uses them, read from the checked configuration. */
export function pacingSettingsFrom(config: {
  PACING_FIRST_DAYS: number;
  PACING_SECOND_DAYS: number;
  PACING_QUESTION_DAYS: number;
}): PacingSettings {
  return {
    firstDays: config.PACING_FIRST_DAYS,
    secondDays: config.PACING_SECOND_DAYS,
    questionDays: config.PACING_QUESTION_DAYS,
  };
}

/**
 * What may be sent to the buyer unasked now (docs/alerts.md, rule 13). Only "open" lets an alert,
 * a check or a timer's ordinary text through. `inStretch` says whether a stretch of pacing is in
 * force, for the alert run's note.
 */
export type Pacing =
  | { state: "open"; inStretch: boolean }
  /** A follow-up is allowed, not yet. */
  | { state: "wait"; until: Date; inStretch: true }
  /** Only the "still looking?" question may go, from dueAt. `pacedSince` is the stretch's start. */
  | { state: "question"; dueAt: Date; pacedSince: Date; inStretch: true }
  /**
   * Nothing unasked: at the end of a stretch's ladder until the buyer texts, and while the stored
   * status is critical, in a stretch or not, until a later reading says otherwise.
   */
  | { state: "silent"; inStretch: boolean }
  /** The provider says the buyer opted out. */
  | { state: "opted_out"; inStretch: boolean };

/**
 * The rule, from the buyer's stored rows alone. A stored status of opted_out gives opted_out and
 * one of critical gives silent, in a stretch or out of one. Otherwise, with no stretch in force,
 * open, as before pacing. With one in force, n the buyer's unasked texts placed after its start
 * (the texts and states the daily cap counts) and `last` the time of their latest unasked text of
 * all, by n:
 * 0 open from PACING_FIRST_DAYS after last, 1 open from PACING_SECOND_DAYS after it, 2 the
 * question from PACING_QUESTION_DAYS after it, and silent from 3. Days are calendar days on the
 * buyer's clock, from midnight: checks run at fixed times of the buyer's day, and an alert sent a
 * minute after the morning's check would otherwise put "a day later" a minute past the next
 * morning's check, a whole day further off.
 */
export async function pacingNow(
  tx: Tx,
  input: { customerId: string; timezone: string; now: Date },
  settings: PacingSettings = DEFAULT_PACING,
): Promise<Pacing> {
  const stored = await storedPacing(tx, input.customerId);
  const inStretch = stored.inForce && stored.pacedSince !== null;
  // The two statuses that hold everything, in a stretch or out of one. The provider's page says to
  // re-engage a critical chat "only after the recipient replies and the chat is Healthy again", so
  // the buyer's reply alone does not lift it: their text is answered as always, and our reply's
  // own send brings the next reading.
  if (stored.status === "opted_out") {
    return { state: "opted_out", inStretch };
  }
  if (stored.status === "critical") {
    return { state: "silent", inStretch };
  }
  if (!inStretch || !stored.pacedSince) {
    return { state: "open", inStretch: false };
  }
  const placed = sql`coalesce(${actions.sentAt}, ${actions.createdAt})`;
  const [texts] = await tx
    .select({
      after: sql<number>`count(*) filter (where ${placed} > ${stored.pacedSince.toISOString()}::timestamptz)::int`,
      // As milliseconds, so that both drivers hand back the same plain number.
      last: sql<number | null>`round(extract(epoch from max(${placed})) * 1000)::float8`,
    })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, input.customerId),
        eq(actions.kind, "message.send"),
        inArray(actions.status, [...COUNTED]),
        sql`(${actions.payload}->>'unasked') = 'true'`,
      ),
    );
  const n = texts?.after ?? 0;
  const last =
    texts?.last === null || texts?.last === undefined ? null : new Date(Number(texts.last));
  if (n >= 3) {
    return { state: "silent", inStretch: true };
  }
  if (!last) {
    // Nothing unasked was ever sent: there is nothing to wait from.
    return { state: "open", inStretch: true };
  }
  const days = n === 0 ? settings.firstDays : n === 1 ? settings.secondDays : settings.questionDays;
  const from = dayStartDaysAfter(last, input.timezone, days);
  if (n === 2) {
    return { state: "question", dueAt: from, pacedSince: stored.pacedSince, inStretch: true };
  }
  return input.now.getTime() >= from.getTime()
    ? { state: "open", inStretch: true }
    : { state: "wait", until: from, inStretch: true };
}

/**
 * What is stored about the buyer's chats: the provider's latest word, from the conversation
 * whose reading is newest, and the stretch of pacing. A buyer may have a conversation for each
 * channel, and the provider may keep one chat for both, so the latest reading of any of them is
 * the buyer's, and the latest start of a stretch on any of them is the stretch.
 *
 * A stretch is in force while the buyer has sent no message since it began: the router stored
 * their latest text, on any channel, no later than `pacedSince` (lastTextReceived). It ends by the buyer's own
 * text alone, never by the provider's status going back to healthy: the provider counts sends in
 * a rolling week, so a buyer who never answers would go back to healthy by our own slowing down,
 * be sent three more texts and go at risk again, for ever.
 */
export interface StoredPacing {
  status: ProviderHealth | null;
  statusAt: Date | null;
  pacedSince: Date | null;
  inForce: boolean;
}

/**
 * When the router stored the buyer's latest text, as its event (events.received_at of their
 * latest message.received, on the app's clock), or null when they have sent none. Read from the
 * event and not from the stored message: the router stores the event before the webhook route
 * records the reading the same delivery carried, whatever the workers do, while the message row
 * is written by the event's run, which can come before that reading or after it. So the same
 * delivery always gives the same stretch. The run role may read its buyer's events.
 */
export async function lastTextReceived(tx: Tx, customerId: string): Promise<Date | null> {
  const [latest] = await tx
    .select({ at: max(events.receivedAt) })
    .from(events)
    .where(
      and(
        eq(events.customerId, customerId),
        eq(events.type, "message.received"),
        // A text the provider recovered late (MessageReceived.late) is history: it may have been
        // sent before the stretch began, so it is never the buyer's text that ends one.
        sql`${events.payload} ->> 'late' is distinct from 'true'`,
      ),
    );
  return latest?.at ?? null;
}

export async function storedPacing(tx: Tx, customerId: string): Promise<StoredPacing> {
  const rows = await tx
    .select({
      status: conversations.providerHealth,
      statusAt: conversations.providerHealthAt,
      pacedSince: conversations.pacedSince,
    })
    .from(conversations)
    .where(eq(conversations.customerId, customerId));
  let status: ProviderHealth | null = null;
  let statusAt: Date | null = null;
  let pacedSince: Date | null = null;
  for (const row of rows) {
    if (row.status && row.statusAt && (!statusAt || row.statusAt.getTime() > statusAt.getTime())) {
      status = row.status;
      statusAt = row.statusAt;
    }
    if (row.pacedSince && (!pacedSince || row.pacedSince.getTime() > pacedSince.getTime())) {
      pacedSince = row.pacedSince;
    }
  }
  if (!pacedSince) {
    return { status, statusAt, pacedSince, inForce: false };
  }
  const lastIn = await lastTextReceived(tx, customerId);
  return {
    status,
    statusAt,
    pacedSince,
    inForce: lastIn === null || lastIn.getTime() <= pacedSince.getTime(),
  };
}
