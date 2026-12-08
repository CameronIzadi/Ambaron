// Step 4: owner agent. What the website's Vehicles view calls for the vehicles a plan covers and the
// year's savings (docs/owner-agent.md, "The Vehicles view"), bound to the database and the clock:
// every call in the session's customer's own scope. The choice is the signed-in owner's own form,
// never a model's: no tool chooses covered vehicles.

import { readStanding } from "../billing/standing.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import type { Plan } from "../db/schema.js";
import { customerScope } from "../db/scope.js";
import {
  type ChooseResult,
  type CoverageSettings,
  chooseCovered,
  coverageOf,
  nextChangeAt,
} from "./coverage.js";
import { savingsInYear } from "./savings.js";

/** What the Vehicles view shows of coverage and savings for one customer. */
export interface CoverageView {
  /** The plan whose car work covers vehicles, as the customer has it now (a grant's included). */
  plan: Plan;
  /** How many vehicles the plan covers; 0 shows no coverage section. */
  covered: number;
  /** The covered vehicles' ids, in order. */
  carIds: string[];
  /** When the owner may next change the choice, or null for now. */
  nextAt: Date | null;
  /** The days between changes, for the form's line. */
  changeDays: number;
  /** This calendar year's savings (UTC), or null when none were counted. */
  savings: { year: number; totalCents: number; count: number } | null;
}

export interface AccountCoverage {
  read(customerId: string): Promise<CoverageView>;
  choose(customerId: string, carIds: readonly string[]): Promise<ChooseResult>;
}

export function accountCoverage(db: Db, clock: Clock, settings: CoverageSettings): AccountCoverage {
  const scope = (customerId: string) => customerScope(db, customerId);
  return {
    read: (customerId) =>
      scope(customerId).run(async (tx) => {
        const now = clock.now();
        const [standing, coverage] = await Promise.all([
          readStanding(tx, customerId),
          coverageOf(tx, customerId, settings),
        ]);
        const year = now.getUTCFullYear();
        const savings = await savingsInYear(tx, customerId, year);
        return {
          plan: standing?.plan ?? "free",
          covered: coverage.covered,
          carIds: coverage.carIds,
          nextAt: nextChangeAt(coverage.chosenAt, now, settings.CARS_COVER_CHANGE_DAYS),
          changeDays: settings.CARS_COVER_CHANGE_DAYS,
          savings:
            savings.length === 0
              ? null
              : {
                  year,
                  totalCents: savings.reduce((sum, one) => sum + one.savedCents, 0),
                  count: savings.length,
                },
        };
      }),
    choose: (customerId, carIds) =>
      scope(customerId).run((tx) => chooseCovered(tx, customerId, carIds, clock.now(), settings)),
  };
}
