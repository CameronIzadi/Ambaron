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

/** Whether a reminder step is still to tell: none told yet, or only a farther one. */
export function stepOwed(step: number, toldDays: number | null): boolean {
  return toldDays === null || toldDays > step;
}
