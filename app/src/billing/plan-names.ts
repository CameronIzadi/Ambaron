// The names a buyer or a visitor reads for the plans (docs/billing.md, "Plans"), in one place.
//
// Named by Cameron on 7 December 2026: Free, Plus (the owner plan for one or two cars), Family (the
// owner plan for three to five) and Business (the fleet plan). Code, tables, routes and settings
// never use these words: they say "owner plan", "cars" and "household" (`Plan` in src/db/schema.ts).
// Every page and text that names a plan takes the name from here, so changing a name is one edit.

import type { Plan } from "../db/schema.js";

export const PLAN_NAMES = {
  /** Each plan by its code word. */
  plans: {
    free: "Free",
    owner_small: "Plus",
    owner_household: "Family",
    fleet: "Business",
  } satisfies Record<Plan, string>,
} as const;

/** The name of a plan as a buyer reads it: "Free", "Plus", "Family", "Business". */
export function planName(plan: Plan): string {
  return PLAN_NAMES.plans[plan];
}

/**
 * The two owner plans named together, where a sentence speaks of either: "Plus or Family", or
 * "Plus and Family".
 */
export function ownerPlanNames(joiner: "or" | "and"): string {
  return `${PLAN_NAMES.plans.owner_small} ${joiner} ${PLAN_NAMES.plans.owner_household}`;
}
