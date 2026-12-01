// The days and hours in which code records a first email or a follow-up to a dealer (docs/pass.md,
// "Settings"): DEALER_SEND_DAYS and DEALER_SEND_HOURS, on Florida's clock, read once at start into
// a set of ISO weekdays and a start and an end hour. Outside them a due email waits in the plan's
// rows, never in the outbox, which would send it at once or fail it after six hours.
//
// A plain function of a moment and the settings. The clock is FLORIDA_TIMEZONE, the one business
// days are counted on, so a dealer in Florida's panhandle on Central time may be written to from
// 7:00 by its own clock (a known limit, as for business days). Holidays are not left out.

import type { Config, IsoWeekday } from "../config.js";
import { FLORIDA_TIMEZONE, localParts } from "./open-thread.js";

/** The two settings the send hours are read from. */
export type SendHoursSettings = Pick<Config, "DEALER_SEND_DAYS" | "DEALER_SEND_HOURS">;

const HOUR_MS = 3_600_000;

/**
 * Whether a moment is inside dealers' send hours: its weekday on Florida's clock is one of the
 * days, and its time of day is from the start hour up to, but not including, the end hour. On the
 * night the clocks go back, an hour that happens twice is inside or outside both times alike; on
 * the night they go forward, the hour that does not happen is never inside.
 */
export function inDealerSendHours(at: Date, settings: SendHoursSettings): boolean {
  const { day, msOfDay } = localParts(at, FLORIDA_TIMEZONE);
  // 1 January 1970 was a Thursday: day 0 is ISO weekday 4.
  const weekday = ((((day + 3) % 7) + 7) % 7) + 1;
  if (!settings.DEALER_SEND_DAYS.has(weekday as IsoWeekday)) {
    return false;
  }
  const { start, end } = settings.DEALER_SEND_HOURS;
  return msOfDay >= start * HOUR_MS && msOfDay < end * HOUR_MS;
}
