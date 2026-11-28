// What each plan allows (docs/billing.md, rule 2). Tools and the scheduled check ask this
// function and nothing else, so a limit is decided in one place and every limit is a setting.

import type { ClockTime, Config } from "../config.js";
import type { Plan } from "../db/schema.js";

/** The settings the plans are made from, and the texts about them (src/billing/wording.ts). */
export type PlanSettings = Pick<
  Config,
  | "PLUS_PRICE_DOLLARS"
  | "SEARCHES_MAX_FREE"
  | "SEARCHES_MAX_PLUS"
  | "CHECK_TIMES_FREE"
  | "CHECK_TIMES_PLUS"
  | "TEXTS_PER_MONTH_FREE"
  | "TEXTS_PER_MONTH_PLUS"
  | "TEXTS_GRACE_FREE"
  | "TEXTS_GRACE_PLUS"
>;

export interface Entitlements {
  /** How many searches may be active at once. */
  searchesMax: number;
  /** When each search is checked, on the buyer's own clock, earliest first. Its length is the checks a day. */
  checkTimes: readonly ClockTime[];
  /** How many of the buyer's texts a month start a model run before the notice. */
  textsPerMonth: number;
  /** How many more are answered past that before code answers alone. */
  textsGrace: number;
}

export function entitlementsFor(plan: Plan, settings: PlanSettings): Entitlements {
  // Anything but "plus" gets the free plan's limits. The database holds the column to the two
  // words, so this is only what a value read some other way would get: the smaller limits.
  const plus = plan === "plus";
  const times = plus ? settings.CHECK_TIMES_PLUS : settings.CHECK_TIMES_FREE;
  return {
    searchesMax: plus ? settings.SEARCHES_MAX_PLUS : settings.SEARCHES_MAX_FREE,
    // A copy, so that no caller can change the settings through it.
    checkTimes: Object.freeze(times.map((time) => Object.freeze({ ...time }))),
    textsPerMonth: plus ? settings.TEXTS_PER_MONTH_PLUS : settings.TEXTS_PER_MONTH_FREE,
    textsGrace: plus ? settings.TEXTS_GRACE_PLUS : settings.TEXTS_GRACE_FREE,
  };
}
