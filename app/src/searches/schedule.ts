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
    formatterFor(timezone);
    return timezone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/**
 * One formatter for each timezone, made once: making one is far slower than using it, and a
 * check pass reads many times on the same few clocks. Only zones the runtime accepts are kept,
 * and the store is emptied past a bound no real set of buyers reaches.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    if (formatters.size >= 1_000) {
      formatters.clear();
    }
    formatters.set(timezone, formatter);
  }
  return formatter;
}

/** The wall-clock reading of an instant in a timezone, as the UTC instant with those numbers. */
function wallClock(at: Date, timezone: string): number {
  const parts = formatterFor(timezone).formatToParts(at);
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
 * The calendar days from `from` to `to` days away from the day `at` falls on, on this clock.
 * Stepped as dates and not as 24 hours of elapsed time: a day the clocks change is 23 or 25
 * hours long, and stepping by 24 hours across it can land on the day after next and skip it.
 */
function calendarDays(
  at: Date,
  zone: string,
  from: number,
  to: number,
): { year: number; month: number; day: number }[] {
  const today = dayOnClock(at, zone);
  const days: { year: number; month: number; day: number }[] = [];
  for (let offset = from; offset <= to; offset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    days.push({
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    });
  }
  return days;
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
 * The instant the calendar day `days` after the one `at` falls on begins, on a clock in this
 * timezone: midnight there. Stepped as dates, as calendarDays is, so a day the clocks change is
 * counted as one day. The ladder of pacing counts its days this way (src/timers/pacing.ts).
 */
export function dayStartDaysAfter(at: Date, timezone: string, days: number): Date {
  const zone = readableZone(timezone);
  const [day] = calendarDays(at, zone, days, days);
  return day ? instantOnClock(day, { hour: 0, minute: 0 }, zone) : dayStartOnClock(at, zone);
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
  for (const day of calendarDays(after, zone, -1, 2)) {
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

/**
 * The mirror of nextCheckAt: the last check time at or before `at`, for the same times,
 * timezone and search, the spread included. How late a check is, is measured from it
 * (docs/searches.md, rule 9): a check found after a gap stands for the latest time that has
 * passed, not the first one missed.
 */
export function lastCheckAtOrBefore(
  at: Date,
  input: { times: readonly ClockTime[]; timezone: string; searchId: string },
): Date {
  const zone = readableZone(input.timezone);
  const spread = spreadMinutes(input.searchId) * MINUTE_MS;
  const times = input.times.length > 0 ? input.times : [{ hour: 9, minute: 0 }];
  let last: number | undefined;
  // Yesterday as well as today: the spread can carry yesterday's last time past midnight. Two
  // days back and one ahead are looked at too, at no cost, as nextCheckAt does.
  for (const day of calendarDays(at, zone, -2, 1)) {
    for (const time of times) {
      const when = instantOnClock(day, time, zone).getTime() + spread;
      if (when <= at.getTime() && (last === undefined || when > last)) {
        last = when;
      }
    }
  }
  // Not reached for any real timezone: two days back always hold a time behind.
  return new Date(last ?? at.getTime() - DAY_MS);
}
