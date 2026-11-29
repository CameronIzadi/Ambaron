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

/**
 * Whether Ambaron may contact dealers for the buyer. "pass" while the buyer's Buying Pass is
 * live. A third value, one written quote for a Plus buyer without a pass, was proposed and
 * decided as out for now (2026-11-29): it would be added here, and nothing else gives
 * outreach.
 */
export type Outreach = "none" | "pass";

/**
 * The buyer's Buying Pass, as its owner reads it from the stored pass and the clock together.
 * "live" carries the end of the pass and the moment it was read, and counts as live only while
 * that moment is before the end, so a pass read just as it ran out gives no outreach.
 */
export type BuyerPass =
  | { kind: "none" }
  | { kind: "live"; endsAt: Date; asOf: Date }
  | { kind: "ended" };

/** No pass: what every caller that knows nothing of passes gets. */
export const NO_PASS: BuyerPass = Object.freeze({ kind: "none" });

export interface Entitlements {
  /** How many searches may be active at once. */
  searchesMax: number;
  /** When each search is checked, on the buyer's own clock, earliest first. Its length is the checks a day. */
  checkTimes: readonly ClockTime[];
  /** How many of the buyer's texts a month start a model run before the notice. */
  textsPerMonth: number;
  /** How many more are answered past that before code answers alone. */
  textsGrace: number;
  /** Whether the side-by-side comparison of cars is offered: Plus only. */
  comparisons: boolean;
  /** Whether the checks for listing red flags and dealer fees are run: Plus only. */
  redFlags: boolean;
  /** Whether Ambaron may contact dealers for the buyer. From the pass alone, whatever the plan. */
  outreach: Outreach;
}

export function entitlementsFor(
  plan: Plan,
  settings: PlanSettings,
  pass: BuyerPass = NO_PASS,
): Entitlements {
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
    comparisons: plus,
    redFlags: plus,
    outreach: passIsLive(pass) ? "pass" : "none",
  };
}

/**
 * Live only when it says so and its end is after the moment it was read. Anything else, a
 * date that is not a date among it, gives no outreach: contacting a dealer is the one thing a
 * mistaken answer here would do for the buyer unasked.
 */
function passIsLive(pass: BuyerPass): boolean {
  if (pass?.kind !== "live") {
    return false;
  }
  const ends = pass.endsAt instanceof Date ? pass.endsAt.getTime() : Number.NaN;
  const asOf = pass.asOf instanceof Date ? pass.asOf.getTime() : Number.NaN;
  return Number.isFinite(ends) && Number.isFinite(asOf) && asOf < ends;
}
