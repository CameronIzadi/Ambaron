// The owner plan's prices (docs/billing.md, "Plans"): two plans, each billed every three calendar
// months or every year, four Stripe prices in all. A subscription's plan is read from the price of
// its item, never from its state alone (Stripe, "Change the price of existing subscriptions": the
// plan is the subscription item's `items.data.price.id`), so this file is where an id becomes a plan
// and a term, and a plan and a term become an id.

import type { Config } from "../config.js";

/** The plans that are sold by subscription. The fleet plan has no price yet (a later step). */
export type OwnerPlan = "owner_small" | "owner_household";
export const OWNER_PLANS: readonly OwnerPlan[] = ["owner_small", "owner_household"];

/**
 * How often a plan is billed: "quarter", every three calendar months (Stripe's `interval=month`
 * with `interval_count=3`), or "year". The words a buyer reads say "every 3 months", never a count
 * of days (the lead's answer of 2026-12-06 to the design's choice C2).
 */
export type PlanTerm = "quarter" | "year";
export const PLAN_TERMS: readonly PlanTerm[] = ["quarter", "year"];

/** One of the four prices: its Stripe id and what it is for. */
export interface PlanPrice {
  id: string;
  plan: OwnerPlan;
  term: PlanTerm;
}

/** The four prices from the settings, or none when they are not given (payments by the stand-in, or not sold). */
export function planPricesFrom(
  config: Pick<
    Config,
    | "STRIPE_PRICE_OWNER_SMALL_QUARTER"
    | "STRIPE_PRICE_OWNER_SMALL_YEAR"
    | "STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER"
    | "STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR"
  >,
): PlanPrice[] {
  const prices: [string | undefined, OwnerPlan, PlanTerm][] = [
    [config.STRIPE_PRICE_OWNER_SMALL_QUARTER, "owner_small", "quarter"],
    [config.STRIPE_PRICE_OWNER_SMALL_YEAR, "owner_small", "year"],
    [config.STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER, "owner_household", "quarter"],
    [config.STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR, "owner_household", "year"],
  ];
  return prices.flatMap(([id, plan, term]) => (id ? [{ id, plan, term }] : []));
}

/** The price of a plan and term, or undefined when there is none. */
export function priceOf(
  prices: readonly PlanPrice[],
  plan: OwnerPlan,
  term: PlanTerm,
): PlanPrice | undefined {
  return prices.find((price) => price.plan === plan && price.term === term);
}

/** What a price id is for, or undefined for one that is not ours. */
export function priceById(prices: readonly PlanPrice[], id: string): PlanPrice | undefined {
  return prices.find((price) => price.id === id);
}

/** The price in whole dollars of a plan and term, as the pages and texts state it. */
export function planDollars(
  settings: Pick<
    Config,
    | "OWNER_SMALL_QUARTER_DOLLARS"
    | "OWNER_SMALL_YEAR_DOLLARS"
    | "OWNER_HOUSEHOLD_QUARTER_DOLLARS"
    | "OWNER_HOUSEHOLD_YEAR_DOLLARS"
  >,
  plan: OwnerPlan,
  term: PlanTerm,
): number {
  if (plan === "owner_small") {
    return term === "quarter"
      ? settings.OWNER_SMALL_QUARTER_DOLLARS
      : settings.OWNER_SMALL_YEAR_DOLLARS;
  }
  return term === "quarter"
    ? settings.OWNER_HOUSEHOLD_QUARTER_DOLLARS
    : settings.OWNER_HOUSEHOLD_YEAR_DOLLARS;
}

/** Whether a value from a form is one of the two owner plans. */
export function readOwnerPlan(value: unknown): OwnerPlan | undefined {
  return OWNER_PLANS.find((plan) => plan === value);
}

/** Whether a value from a form is one of the two terms. */
export function readPlanTerm(value: unknown): PlanTerm | undefined {
  return PLAN_TERMS.find((term) => term === value);
}
