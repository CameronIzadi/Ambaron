// The limits on texting the buyer unasked. Every one is a setting (see
// src/config.ts), and code checks them: the model is never asked whether to interrupt them.

/** The buyer's clock when a customer's own timezone cannot be read. The column's default as well. */
export const DEFAULT_TIMEZONE = "America/New_York";

export interface TimerSettings {
  /** The hour, on the buyer's clock, from which no timer is raised. */
  quietStartHour: number;
  /** The hour, on the buyer's clock, from which timers are raised again. */
  quietEndHour: number;
  /** The most unasked texts, timers' and alerts' together, on the buyer's calendar day. */
  unaskedPerDay: number;
}

export const DEFAULT_TIMER_SETTINGS: TimerSettings = {
  quietStartHour: 20,
  quietEndHour: 9,
  unaskedPerDay: 3,
};

/** Limits that are not settings. Each is a judgment written down in docs/timers.md. */
export const TIMER_LIMITS = {
  /** The most timers raised in one housekeeping pass, oldest first. */
  timersRaisedPerPass: 50,
  /** The most customers with a timer waiting that one pass looks at, longest waiting first. */
  customersPerPass: 5000,
  /**
   * Nothing is raised this close to the start of the buyer's quiet hours. A raised timer is sent
   * by a run that the queue starts a moment later, and that moment must not carry the
   * text past the hour.
   */
  quietMarginMinutes: 10,
} as const;

/** The settings as the rest of the code uses them, read from the checked configuration. */
export function timerSettingsFrom(config: {
  QUIET_HOURS_START: number;
  QUIET_HOURS_END: number;
  UNASKED_TEXTS_PER_DAY: number;
}): TimerSettings {
  return {
    quietStartHour: config.QUIET_HOURS_START,
    quietEndHour: config.QUIET_HOURS_END,
    unaskedPerDay: config.UNASKED_TEXTS_PER_DAY,
  };
}

/** The hour of the day, 0 to 23, that a clock in this timezone shows at an instant. */
export function localHour(at: Date, timezone: string): number {
  const read = (zone: string): number => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      hour: "numeric",
    }).formatToParts(at);
    return Number(parts.find((part) => part.type === "hour")?.value);
  };
  try {
    const hour = read(timezone);
    if (Number.isInteger(hour) && hour >= 0 && hour <= 23) {
      return hour;
    }
  } catch {
    // A timezone that cannot be read. The default below is used instead.
  }
  return read(DEFAULT_TIMEZONE);
}

/**
 * Whether it is quiet hours on the buyer's clock: from the start hour up to, and not including, the
 * end hour. The stretch usually runs over midnight (20 to 9). A start equal to the end
 * means there are no quiet hours.
 */
export function isQuiet(
  at: Date,
  timezone: string,
  settings: Pick<TimerSettings, "quietStartHour" | "quietEndHour">,
): boolean {
  const { quietStartHour: start, quietEndHour: end } = settings;
  if (start === end) {
    return false;
  }
  const hour = localHour(at, timezone);
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * Whether a timer must wait: it is quiet hours on the buyer's clock, or will be within the margin.
 * This is what the housekeeping pass asks before it raises a timer.
 */
export function mustWait(at: Date, timezone: string, settings: TimerSettings): boolean {
  const soon = new Date(at.getTime() + TIMER_LIMITS.quietMarginMinutes * 60_000);
  return isQuiet(at, timezone, settings) || isQuiet(soon, timezone, settings);
}
