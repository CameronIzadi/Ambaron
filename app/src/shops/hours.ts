// A shop's opening hours and the window a call to it may fall in (docs/shops.md, "Hours").
//
// Hours are taken only from what a shop's own page states in schema.org's terms (openingHours, as
// "Mo-Fr 08:00-17:00", and openingHoursSpecification), read by code; the search's free-text hours
// are never parsed into a call window. A shop whose page states none is given SHOPS_DEFAULT_HOURS,
// marked "default". No survey of US repair shops' hours was found in the research of 2026-12-08,
// so the default's Monday to Friday, 8 to 5, rests on nothing measured and is a setting.

import type { WeeklyHours } from "../db/schema/shops.js";
import { instantOnClock } from "../searches/schedule.js";

const DAY_CODES = ["su", "mo", "tu", "we", "th", "fr", "sa"] as const;
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** A day's code or name, as schema.org writes either, to its number (Sunday 0). */
function dayNumber(word: string): number | undefined {
  const bare = word
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/schema\.org\//, "");
  const byName = DAY_NAMES.indexOf(bare);
  if (byName >= 0) {
    return byName;
  }
  const code = bare.slice(0, 2);
  const byCode = DAY_CODES.indexOf(code as (typeof DAY_CODES)[number]);
  return byCode >= 0 && (bare.length === 2 || DAY_NAMES[byCode]?.startsWith(bare))
    ? byCode
    : undefined;
}

/** "08:00" or "8:00" or "08:00:00" to minutes after midnight, or undefined. */
function minutesOf(text: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text.trim());
  if (!match) {
    return undefined;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) {
    return undefined;
  }
  return hour * 60 + minute;
}

/** An empty week: closed every day. */
function emptyWeek(): ([number, number] | null)[] {
  return [null, null, null, null, null, null, null];
}

/**
 * Sets a day's hours, keeping the earliest opening and latest closing when a page gives two
 * intervals for one day (a lunch break is read as open, a known limit). A closing at or before
 * the opening (past midnight) is not taken.
 */
function setDay(week: ([number, number] | null)[], day: number, open: number, close: number) {
  if (close <= open) {
    return;
  }
  const had = week[day];
  week[day] = had ? [Math.min(had[0], open), Math.max(had[1], close)] : [open, close];
}

/** The days of "Mo-Fr" or "Mo,We,Fr" or "Sa", or undefined. */
function daysOf(text: string): number[] | undefined {
  const days: number[] = [];
  for (const piece of text.split(",")) {
    const [from, to] = piece.split("-").map((part) => dayNumber(part));
    if (from === undefined) {
      return undefined;
    }
    if (!piece.includes("-")) {
      days.push(from);
      continue;
    }
    if (to === undefined) {
      return undefined;
    }
    for (let day = from; ; day = (day + 1) % 7) {
      days.push(day);
      if (day === to) {
        break;
      }
    }
  }
  return days;
}

/**
 * schema.org's openingHours text: one or more "Mo-Fr 08:00-17:00" entries, given as an array or
 * one string. Undefined when any entry cannot be read, so a half-read week is never used.
 */
export function readOpeningHours(value: unknown): WeeklyHours | undefined {
  const entries = (Array.isArray(value) ? value : [value]).flatMap((entry) =>
    typeof entry === "string" ? entry.split(/\s*;\s*/) : [entry],
  );
  const week = emptyWeek();
  let any = false;
  for (const entry of entries) {
    if (typeof entry !== "string") {
      return undefined;
    }
    const text = entry.trim();
    if (text === "") {
      continue;
    }
    const match = /^([A-Za-z,\- ]+?)\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(text);
    if (!match) {
      return undefined;
    }
    const days = daysOf((match[1] ?? "").replace(/\s+/g, ""));
    const open = minutesOf(match[2] ?? "");
    const close = minutesOf(match[3] ?? "");
    if (!days || open === undefined || close === undefined) {
      return undefined;
    }
    for (const day of days) {
      setDay(week, day, open, close);
    }
    any = true;
  }
  return any ? week : undefined;
}

/** schema.org's openingHoursSpecification: one object or a list of them. */
export function readHoursSpecification(value: unknown): WeeklyHours | undefined {
  const specs = Array.isArray(value) ? value : [value];
  const week = emptyWeek();
  let any = false;
  for (const spec of specs) {
    if (typeof spec !== "object" || spec === null) {
      return undefined;
    }
    const record = spec as Record<string, unknown>;
    // A specification for some dates only (a holiday) says nothing of an ordinary week.
    if (record.validFrom !== undefined || record.validThrough !== undefined) {
      continue;
    }
    const daysGiven = Array.isArray(record.dayOfWeek) ? record.dayOfWeek : [record.dayOfWeek];
    const days = daysGiven.map((day) => (typeof day === "string" ? dayNumber(day) : undefined));
    const open = typeof record.opens === "string" ? minutesOf(record.opens) : undefined;
    const close = typeof record.closes === "string" ? minutesOf(record.closes) : undefined;
    if (days.some((day) => day === undefined) || open === undefined || close === undefined) {
      return undefined;
    }
    for (const day of days as number[]) {
      setDay(week, day, open, close);
    }
    any = true;
  }
  return any ? week : undefined;
}

/** The setting SHOPS_DEFAULT_HOURS read as a week, or undefined when it cannot be. */
export function defaultHours(setting: string): WeeklyHours | undefined {
  return readOpeningHours(setting);
}

/** A day on the clock of a zone: its date and its weekday (Sunday 0). */
function dayInZone(at: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((one) => one.type === type)?.value);
  return { year: part("year"), month: part("month"), day: part("day") };
}

/**
 * The first stretch, from `now` and within `days` days, in which the shop is open on its own clock
 * for at least `minMinutes`: the call's window (ShopCallRequest.window). Undefined when there is
 * none, and then no call is approved.
 */
export function callWindow(
  hours: WeeklyHours,
  timeZone: string,
  now: Date,
  options: { days?: number; minMinutes?: number } = {},
): { notBefore: Date; notAfter: Date } | undefined {
  const days = options.days ?? 7;
  const least = (options.minMinutes ?? 30) * 60_000;
  const today = dayInZone(now, timeZone);
  for (let step = 0; step <= days; step += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + step));
    const interval = hours[date.getUTCDay()];
    if (!interval) {
      continue;
    }
    const day = {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
    const at = (minutes: number) =>
      instantOnClock(day, { hour: Math.floor(minutes / 60), minute: minutes % 60 }, timeZone);
    const opens = at(interval[0]);
    const closes = at(interval[1]);
    const from = opens.getTime() > now.getTime() ? opens : now;
    if (closes.getTime() - from.getTime() >= least) {
      return { notBefore: from, notAfter: closes };
    }
  }
  return undefined;
}

/** A week's hours in a few words, for the card: "Mon-Fri 8 AM-5 PM", or the days set apart. */
export function hoursLine(hours: WeeklyHours): string {
  const label = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const clock = (minutes: number) => {
    const hour = Math.floor(minutes / 60) % 24;
    const minute = minutes % 60;
    const shown = hour % 12 === 0 ? 12 : hour % 12;
    const half = hour < 12 ? "AM" : "PM";
    return minute === 0
      ? `${shown} ${half}`
      : `${shown}:${String(minute).padStart(2, "0")} ${half}`;
  };
  const runs: string[] = [];
  // Monday first, as a week of shop hours is read.
  const order = [1, 2, 3, 4, 5, 6, 0];
  let start = 0;
  while (start < order.length) {
    const first = hours[order[start] as number];
    let end = start;
    while (
      end + 1 < order.length &&
      JSON.stringify(hours[order[end + 1] as number]) === JSON.stringify(first)
    ) {
      end += 1;
    }
    if (first) {
      const days =
        start === end
          ? label[order[start] as number]
          : `${label[order[start] as number]}-${label[order[end] as number]}`;
      runs.push(`${days} ${clock(first[0])}-${clock(first[1])}`);
    }
    start = end + 1;
  }
  return runs.length > 0 ? runs.join(", ") : "Hours not known";
}
