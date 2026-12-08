// Calendar days for the renewal dates (docs/owner-alerts.md, "Renewal alerts"): today on the
// customer's own clock, and the whole days from it to a stored date. A date is a day, not an
// instant: a registration due on the 8th is due all of the 8th wherever the owner is.

import { DEFAULT_TIMEZONE } from "../timers/settings.js";

const DAY_MS = 24 * 60 * 60_000;

/** Today on the customer's clock, YYYY-MM-DD. A zone the runtime cannot read is New York's. */
export function todayOn(at: Date, timezone: string): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: zone,
    }).format(at);
  try {
    return format(timezone);
  } catch {
    return format(DEFAULT_TIMEZONE);
  }
}

/** Whole days from one YYYY-MM-DD to another: 0 on the day, negative once it has passed. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** The day so many days after a YYYY-MM-DD. */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The reminder step due with so many days left, from VEHICLE_RENEWAL_DAYS (farthest first): the
 * nearest step at or above the days left. None before the farthest step, and none once the date
 * has passed: a passed date sends nothing until the owner adds the next one.
 */
export function stepFor(daysLeft: number, steps: readonly number[]): number | undefined {
  if (daysLeft < 0) {
    return undefined;
  }
  const reached = steps.filter((step) => step >= daysLeft);
  return reached.length === 0 ? undefined : Math.min(...reached);
}

/** How far ahead a renewal date may be set: a registration or a policy runs a year or two. */
export const RENEWAL_YEARS_AHEAD = 5;

/** Why a renewal date cannot be kept. */
export type DueDateProblem = "invalid" | "past" | "too_far";

/**
 * A renewal date as given, YYYY-MM-DD, checked: a real day of the calendar, not before today on
 * the customer's clock and not more than RENEWAL_YEARS_AHEAD years after it.
 */
export function readDueDate(
  value: unknown,
  today: string,
): { day: string } | { problem: DueDateProblem } {
  if (typeof value !== "string") {
    return { problem: "invalid" };
  }
  const day = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) {
    return { problem: "invalid" };
  }
  const at = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) {
    return { problem: "invalid" };
  }
  if (day < today) {
    return { problem: "past" };
  }
  const [year, rest] = [Number(today.slice(0, 4)), today.slice(4)];
  const farthest = `${year + RENEWAL_YEARS_AHEAD}${rest === "-02-29" ? "-02-28" : rest}`;
  return day > farthest ? { problem: "too_far" } : { day };
}

/** Whether a reminder step is still to tell: none told yet, or only a farther one. */
export function stepOwed(step: number, toldDays: number | null): boolean {
  return toldDays === null || toldDays > step;
}
