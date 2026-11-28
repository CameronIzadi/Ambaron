// When a search is checked (docs/searches.md, rule 6): at the plan's times of day on the
// buyer's own clock, each moved on by up to 20 minutes taken from the search's id, so that
// searches do not all reach the provider in the same minute.

import type { ClockTime } from "../config.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The most a check is moved on from its time of day. */
export const SPREAD_MAX_MINUTES = 20;

/** The minutes a search's checks are moved on by: 0 to 20, the same for the search every time. */
export function spreadMinutes(searchId: string): number {
  const hex = searchId.replace(/[^0-9a-f]/gi, "").slice(0, 8);
  const value = Number.parseInt(hex || "0", 16);
  return Number.isFinite(value) ? value % (SPREAD_MAX_MINUTES + 1) : 0;
}

function readableZone(timezone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return timezone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/** The wall-clock reading of an instant in a timezone, as the UTC instant with those numbers. */
function wallClock(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}

/**
 * The instant a clock in this timezone shows a time on a calendar day. Worked out from the
 * zone's offset at that moment, so it holds across a change to or from daylight saving time.
 * A time the clock skips when it springs forward comes out an hour later, as clocks do.
 */
export function instantOnClock(
  day: { year: number; month: number; day: number },
  time: ClockTime,
  timezone: string,
): Date {
  const wanted = Date.UTC(day.year, day.month - 1, day.day, time.hour, time.minute);
  let guess = wanted;
  // Two rounds settle it: the offset is read where the first guess fell.
  for (let round = 0; round < 2; round += 1) {
    const offset = wallClock(new Date(guess), timezone) - guess;
    guess = wanted - offset;
  }
  return new Date(guess);
}

/** The calendar day an instant falls on, on a clock in this timezone. */
function dayOnClock(at: Date, timezone: string): { year: number; month: number; day: number } {
  const wall = new Date(wallClock(at, timezone));
  return {
    year: wall.getUTCFullYear(),
    month: wall.getUTCMonth() + 1,
    day: wall.getUTCDate(),
  };
}

/**
 * The instant the current calendar day began on a clock in this timezone: midnight there. A
 * timezone the runtime cannot read is taken as the default, as the timers do. On a day whose
 * midnight the clock skips, it is the first moment the clock shows that day.
 */
export function dayStartOnClock(at: Date, timezone: string): Date {
  const zone = readableZone(timezone);
  return instantOnClock(dayOnClock(at, zone), { hour: 0, minute: 0 }, zone);
}

/**
 * The first check time after `after`: the plan's times of day on the buyer's clock, each moved
 * on by the search's spread. Asked of the plan and the timezone as they are at the moment it
 * is worked out, so a change of plan or of clock counts from the next check on.
 */
export function nextCheckAt(
  after: Date,
  input: { times: readonly ClockTime[]; timezone: string; searchId: string },
): Date {
  const zone = readableZone(input.timezone);
  const spread = spreadMinutes(input.searchId) * MINUTE_MS;
  const times = input.times.length > 0 ? input.times : [{ hour: 9, minute: 0 }];
  // Yesterday on the buyer's clock is looked at too: its last time, moved on by the spread,
  // can still be ahead of a moment just after midnight.
  for (let offset = -1; offset <= 2; offset += 1) {
    const day = dayOnClock(new Date(after.getTime() + offset * DAY_MS), zone);
    for (const time of times) {
      const at = instantOnClock(day, time, zone).getTime() + spread;
      if (at > after.getTime()) {
        return new Date(at);
      }
    }
  }
  // Not reached for any real timezone: three days always hold a time ahead.
  return new Date(after.getTime() + DAY_MS);
}
