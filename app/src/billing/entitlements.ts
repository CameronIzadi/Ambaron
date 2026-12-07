// What each plan allows (docs/billing.md, "What each plan allows"). Tools, gates, pages and the
// scheduled check ask this function and nothing else, so a limit is decided in one place and every
// limit is a setting. What a buyer has is read in one transaction by src/billing/standing.ts: the
// stored plan, a live grant and a live Buying Pass.

import type { ClockTime, Config } from "../config.js";
import type { PaidPlan, Plan } from "../db/schema.js";

/** The settings the plans are made from, and the texts about them (src/billing/wording.ts). */
export type PlanSettings = Pick<
  Config,
  | "SEARCHES_MAX_FREE"
  | "SEARCHES_MAX_PAID"
  | "CHECK_TIMES_FREE"
  | "CHECK_TIMES_PAID"
  | "TEXTS_PER_MONTH_PAID"
  | "TEXTS_GRACE_PAID"
  | "CARS_MAX_FREE"
  | "CARS_MAX_OWNER_SMALL"
  | "CARS_MAX_OWNER_HOUSEHOLD"
  | "FLEET_VEHICLES_MAX"
  | "OWNER_SMALL_QUARTER_DOLLARS"
  | "OWNER_SMALL_YEAR_DOLLARS"
  | "OWNER_HOUSEHOLD_QUARTER_DOLLARS"
  | "OWNER_HOUSEHOLD_YEAR_DOLLARS"
>;

/**
 * Whether Ambaron may contact dealers for the buyer. "pass" while the buyer's Buying Pass is
 * live. A third value, one written quote for a buyer without a pass, was proposed and decided as
 * out for now (2026-11-29): it would be added here, and nothing else gives outreach.
 */
export type Outreach = "none" | "pass";

/**
 * The buyer's Buying Pass, as its owner reads it from the stored pass and the clock together.
 * "live" carries the end of the pass and the moment it was read, and counts as live only while
 * that moment is before the end, so a pass read just as it ran out gives no outreach.
 *
 * Where each date must come from, because nothing here can check it: `endsAt` is the stored
 * pass's end, and `asOf` is the database's own clock (now() in SQL), read in the same transaction
 * as the pass's row, by our own code. Never the app's clock alone, and never a time from a
 * model, an event, a webhook or a request: a later `asOf` than the truth only ends a pass early,
 * but an earlier one would let Ambaron contact dealers after the buyer's pass had ended.
 */
export type BuyerPass =
  | { kind: "none" }
  | { kind: "live"; endsAt: Date; asOf: Date }
  | { kind: "ended" };

/** No pass: what every caller that knows nothing of passes gets. */
export const NO_PASS: BuyerPass = Object.freeze({ kind: "none" });

/**
 * A plan granted by a purchase (`plan_grants`), as src/billing/standing.ts reads it: the highest
 * plan among the buyer's grants that the database's clock is inside, with its end, or none.
 */
export type BuyerGrant = { kind: "none" } | { kind: "live"; plan: PaidPlan; endsAt: Date };

/** No grant. */
export const NO_GRANT: BuyerGrant = Object.freeze({ kind: "none" });

/** Each plan's place, from the least to the most: the higher of two is the one a buyer has. */
const RANK: Readonly<Record<Plan, number>> = {
  free: 0,
  owner_small: 1,
  owner_household: 2,
  fleet: 3,
};

/** A plan's place among the four: higher is more. A word that is none of them is free's. */
export function planRank(plan: Plan): number {
  return Object.hasOwn(RANK, plan) ? RANK[plan] : 0;
}

/**
 * The plan a buyer has: the higher of the stored plan (what the payment provider said) and a live
 * grant's. A word that is none of the four, which only a database written by other code can hold,
 * is read as free: the smaller limits.
 */
export function effectivePlan(stored: Plan, grant: BuyerGrant = NO_GRANT): Plan {
  const plan: Plan = Object.hasOwn(RANK, stored) ? stored : "free";
  if (grant.kind !== "live" || !Object.hasOwn(RANK, grant.plan)) {
    return plan;
  }
  return RANK[grant.plan] > RANK[plan] ? grant.plan : plan;
}

export interface Entitlements {
  /** How many searches may be active at once. */
  searchesMax: number;
  /** When each search is checked, on the buyer's own clock, earliest first. Its length is the checks a day. */
  checkTimes: readonly ClockTime[];
  /**
   * Whether the buyer may text Ambaron: a live Buying Pass, a paid plan, or a plan granted by a
   * purchase. The free plan is on the website and by email (docs/billing.md, "What each plan
   * allows"); the gate that turns a free buyer's text away asks `textingIn`
   * (src/billing/standing.ts).
   */
  texting: boolean;
  /**
   * How many of the buyer's texts a month start a model run before the grace. The same for every
   * buyer who may text; a buyer who may not is turned away before the allowance is counted.
   */
  textsPerMonth: number;
  /** How many more are answered past that before code answers alone. */
  textsGrace: number;
  /** Whether the side-by-side comparison of cars is offered: to a buyer who pays. */
  comparisons: boolean;
  /** Whether the checks for listing red flags and dealer fees are run: for a buyer who pays. */
  redFlags: boolean;
  /**
   * The most cars the buyer's household may keep: the free plan's number, or the plan's own when
   * that is higher. A free account keeps cars as a paying one does.
   */
  carsMax: number;
  /** The cars the paid plan covers, which the agent works on for the buyer: none on free. */
  carsCovered: number;
  /** Whether Ambaron may contact dealers for the buyer. From the pass alone, whatever the plan. */
  outreach: Outreach;
}

/**
 * What a buyer may do, from the plan they have (`effectivePlan`: the stored plan or a live grant's,
 * whichever is higher) and their Buying Pass. A buyer pays when the plan is a paid one or the pass
 * is live, and paying gives the paid searches, checks, texts, comparisons and red flags.
 */
export function entitlementsFor(
  plan: Plan,
  settings: PlanSettings,
  pass: BuyerPass = NO_PASS,
): Entitlements {
  const passLive = passIsLive(pass);
  const covered = carsCoveredBy(plan, settings);
  // Anything that is not one of the paid plans is free: the database holds the column to the four
  // words, so this is only what a value read some other way would get.
  const pays = passLive || covered > 0;
  const times = pays ? settings.CHECK_TIMES_PAID : settings.CHECK_TIMES_FREE;
  return {
    searchesMax: pays ? settings.SEARCHES_MAX_PAID : settings.SEARCHES_MAX_FREE,
    // A copy, so that no caller can change the settings through it.
    checkTimes: Object.freeze(times.map((time) => Object.freeze({ ...time }))),
    texting: pays,
    textsPerMonth: settings.TEXTS_PER_MONTH_PAID,
    textsGrace: settings.TEXTS_GRACE_PAID,
    comparisons: pays,
    redFlags: pays,
    carsMax: Math.max(settings.CARS_MAX_FREE, covered),
    carsCovered: covered,
    outreach: passLive ? "pass" : "none",
  };
}

/** The cars a plan covers: none on free, and each paid plan's own setting. */
function carsCoveredBy(plan: Plan, settings: PlanSettings): number {
  switch (plan) {
    case "owner_small":
      return settings.CARS_MAX_OWNER_SMALL;
    case "owner_household":
      return settings.CARS_MAX_OWNER_HOUSEHOLD;
    case "fleet":
      return settings.FLEET_VEHICLES_MAX;
    default:
      return 0;
  }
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
  const ends = timeOf(pass.endsAt);
  const asOf = timeOf(pass.asOf);
  return Number.isFinite(ends) && Number.isFinite(asOf) && asOf < ends;
}

/**
 * A date's own time, read with Date's own method, so a subclass that overrides getTime is read
 * as the date it holds. Anything that is not a real date, one that only has Date's prototype
 * among them (on which Date's method throws), is no time at all.
 */
function timeOf(value: unknown): number {
  if (!(value instanceof Date)) {
    return Number.NaN;
  }
  try {
    return Date.prototype.getTime.call(value);
  } catch {
    return Number.NaN;
  }
}
