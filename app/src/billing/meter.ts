// The meter (docs/billing.md, rule 3): how many of the buyer's texts this calendar month, on
// their own clock, started a run that asked a model. It counts stored rows, never a counter
// of its own, so nothing can drift from what really happened. A text that code answered
// alone (a gate, a command), an alert, a timer and a fixed text start no such run and are not
// counted.

import { and, eq, gte, ne, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { runs } from "../db/schema.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";

/** The year, month, day, hour, minute and second a clock in this zone shows at an instant. */
function wallClock(at: Date, zone: string): number[] {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  return ["year", "month", "day", "hour", "minute", "second"].map(part);
}

/** How far ahead of UTC this zone's clock is at an instant, in milliseconds. */
function offsetAt(at: Date, zone: string): number {
  const [year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0] = wallClock(at, zone);
  const shown = Date.UTC(year, month - 1, day, hour, minute, second);
  return shown - (at.getTime() - at.getUTCMilliseconds());
}

/**
 * The instant the current calendar month began on the buyer's clock: midnight on the first,
 * where they are. A timezone that cannot be read is taken as the default, as the timers do.
 */
export function monthStartOnClock(at: Date, timezone: string): Date {
  let zone = timezone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    zone = DEFAULT_TIMEZONE;
  }
  const [year = 1970, month = 1] = wallClock(at, zone);
  const midnight = Date.UTC(year, month - 1, 1);
  // Asked twice, because the offset at the first guess can differ from the offset at the
  // answer when the clocks change in between.
  const guess = midnight - offsetAt(new Date(midnight), zone);
  return new Date(midnight - offsetAt(new Date(guess), zone));
}

/**
 * How many of the buyer's texts since `since` started a run that asked a model, leaving out
 * one event: the text being decided now, whose own earlier tries must not count against it.
 * A text is counted once however many tries its run took, in the month of its first try.
 * Call inside the buyer's scope.
 */
export async function textsRunSince(
  tx: Tx,
  input: { since: Date; leavingOut?: string | undefined },
): Promise<number> {
  // A run of trust "customer" is started only by the buyer's own message: the router gives
  // that trust to message.received and to nothing else.
  const [row] = await tx
    .select({ total: sql<number>`count(distinct ${runs.eventId})::int` })
    .from(runs)
    .where(
      and(
        eq(runs.trust, "customer"),
        gte(runs.startedAt, input.since),
        ...(input.leavingOut ? [ne(runs.eventId, input.leavingOut)] : []),
        // A text whose first try was before then belongs to the month it was first run in.
        sql`not exists (select 1 from ${runs} as earlier where earlier.event_id = ${runs.eventId} and earlier.started_at < ${input.since.toISOString()}::timestamptz)`,
      ),
    );
  return row?.total ?? 0;
}
