// The names a buyer or a visitor reads for the plans (docs/billing.md, "Plans"), in one place.
//
// PLACEHOLDERS, TO BE NAMED BY CAMERON. The plan of 6 December 2026 calls the owner plan's two
// sizes "Individual" and "Family" and the whole of it "Garage"; none of the three is settled
// (the design of build step 1, choice C1). Code, tables, routes and settings never use these
// words: they say "owner plan", "cars" and "household" (`Plan` in src/db/schema.ts). Every page
// and text that names a plan takes the name from here, so changing a name is one edit.

import type { Plan } from "../db/schema.js";

export const PLAN_NAMES = {
  /** The owner plan as a whole. Placeholder. */
  owner: "Garage",
  /** Each plan by its code word. The two owner sizes are placeholders. */
  plans: {
    free: "Free",
    owner_small: "Individual",
    owner_household: "Family",
    fleet: "Fleet",
  } satisfies Record<Plan, string>,
} as const;

/** The name of a plan as a buyer reads it: "Free", "Garage Individual", "Garage Family", "Fleet". */
export function planName(plan: Plan): string {
  const name = PLAN_NAMES.plans[plan];
  return plan === "owner_small" || plan === "owner_household"
    ? `${PLAN_NAMES.owner} ${name}`
    : name;
}
