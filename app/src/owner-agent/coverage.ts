// Step 4: owner agent. Which saved vehicles a plan covers (docs/owner-agent.md, "The vehicles a
// plan covers").
//
// Every plan saves up to CARS_MAX_FREE vehicles; a paid plan covers `carsCovered` of them for its
// car work (calls to shops, loan arithmetic). When more are saved than the plan covers, the owner
// chooses on the Vehicles view; with no choice, the vehicles saved first are covered. This is
// Ring's way (every device kept, the plan covering some), from docs/owner-agent.md's research.
//
// Nothing here is a model's: the set is worked out from the rows each time it is asked, so a plan
// that changes size, a vehicle removed or a choice made is followed at once, with nothing to
// recompute. Every function runs in the caller's transaction, in the customer's own scope or as
// the owner; `chooseCovered` takes the customer's lock.

import { and, asc, eq } from "drizzle-orm";
import type { PlanSettings } from "../billing/entitlements.js";
import { entitlementsIn } from "../billing/standing.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { coveredCars } from "../db/schema/household.js";
import { vehicleAlertPrefs } from "../db/schema/ownership.js";
import { householdCars } from "../db/schema/vehicles.js";

/** The settings coverage reads. */
export type CoverageSettings = PlanSettings & { CARS_COVER_CHANGE_DAYS: number };

/** One saved vehicle as coverage sees it. */
export interface CoverRow {
  carId: string;
  /** Its place in the owner's choice, or null when they did not choose it. */
  position: number | null;
  /** When the owner last chose, the same on every chosen row; null when unchosen. */
  chosenAt: Date | null;
  createdAt: Date;
}

/**
 * The covered vehicles' ids, in order, from the saved vehicles and the owner's choice: the chosen
 * ones by their place, then the unchosen ones saved first, and the first `covered` of those. A
 * plain function of its input, so the rule is tested without a database.
 */
export function coveredOf(rows: readonly CoverRow[], covered: number): string[] {
  if (covered <= 0) {
    return [];
  }
  const chosen = rows
    .filter((row) => row.position !== null)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const rest = rows
    .filter((row) => row.position === null)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.carId < b.carId ? -1 : 1));
  return [...chosen, ...rest].slice(0, covered).map((row) => row.carId);
}

/** The customer's saved vehicles with their place in the owner's choice, saved first first. */
export async function coverRows(tx: Tx, customerId: string): Promise<CoverRow[]> {
  const rows = await tx
    .select({
      carId: householdCars.id,
      createdAt: householdCars.createdAt,
      position: coveredCars.position,
      chosenAt: coveredCars.chosenAt,
    })
    .from(householdCars)
    .leftJoin(
      coveredCars,
      and(
        eq(coveredCars.customerId, householdCars.customerId),
        eq(coveredCars.carId, householdCars.id),
      ),
    )
    .where(eq(householdCars.customerId, customerId))
    .orderBy(asc(householdCars.createdAt), asc(householdCars.id));
  return rows.map((row) => ({
    carId: row.carId,
    createdAt: row.createdAt,
    position: row.position ?? null,
    chosenAt: row.chosenAt ?? null,
  }));
}

/** What coverage is now for a customer: how many the plan covers and which those are. */
export interface Coverage {
  covered: number;
  carIds: string[];
  /** When the owner last chose, or null; the next change is allowed CARS_COVER_CHANGE_DAYS on. */
  chosenAt: Date | null;
  saved: number;
}

export async function coverageOf(
  tx: Tx,
  customerId: string,
  settings: PlanSettings,
): Promise<Coverage> {
  const covered = (await entitlementsIn(tx, customerId, settings)).carsCovered;
  const rows = await coverRows(tx, customerId);
  const [prefs] = await tx
    .select({ at: vehicleAlertPrefs.coverChosenAt })
    .from(vehicleAlertPrefs)
    .where(eq(vehicleAlertPrefs.customerId, customerId));
  // The customer's own row keeps the last choice's time: the choice's rows go with a removed
  // vehicle, so read from them alone, removing a chosen vehicle skipped the wait. The later of
  // the two is taken, for a choice made before the row kept it.
  const times = [prefs?.at ?? null, ...rows.map((row) => row.chosenAt)].filter(
    (at): at is Date => at !== null,
  );
  const chosenAt =
    times.length === 0 ? null : new Date(Math.max(...times.map((at) => at.getTime())));
  return { covered, carIds: coveredOf(rows, covered), chosenAt, saved: rows.length };
}

/**
 * Whether the customer's plan covers this saved vehicle now. The shops' `coveredCar` seam and the
 * owner agent's car tools ask it, in their own transaction.
 */
export async function isCarCovered(
  tx: Tx,
  customerId: string,
  carId: string,
  settings: PlanSettings,
): Promise<boolean> {
  return (await coverageOf(tx, customerId, settings)).carIds.includes(carId);
}

/** The day a change is next allowed after a choice made at `chosenAt`, or null for now. */
export function nextChangeAt(chosenAt: Date | null, now: Date, changeDays: number): Date | null {
  if (chosenAt === null) {
    return null;
  }
  const next = new Date(chosenAt.getTime() + changeDays * 24 * 60 * 60 * 1000);
  return next.getTime() > now.getTime() ? next : null;
}

/** Why a choice was not taken, or that it was. */
export type ChooseResult =
  | { ok: true; carIds: string[] }
  | { ok: false; reason: "not_covering" | "too_many" | "none" | "not_saved" | "same" }
  | { ok: false; reason: "too_soon"; nextAt: Date };

/**
 * Records the owner's choice of covered vehicles, in their order, replacing any earlier choice:
 * under the customer's lock, only vehicles they saved, at most as many as the plan covers, and
 * only once every CARS_COVER_CHANGE_DAYS. A choice that changes nothing is refused as `same` and
 * does not start the wait again. The first choice is always allowed.
 */
export async function chooseCovered(
  tx: Tx,
  customerId: string,
  carIds: readonly string[],
  now: Date,
  settings: CoverageSettings,
): Promise<ChooseResult> {
  await lockCustomer(tx, customerId);
  const coverage = await coverageOf(tx, customerId, settings);
  if (coverage.covered <= 0) {
    return { ok: false, reason: "not_covering" };
  }
  const unique = [...new Set(carIds)];
  if (unique.length === 0) {
    return { ok: false, reason: "none" };
  }
  if (unique.length > coverage.covered) {
    return { ok: false, reason: "too_many" };
  }
  const rows = await coverRows(tx, customerId);
  const saved = new Set(rows.map((row) => row.carId));
  if (unique.some((id) => !saved.has(id))) {
    return { ok: false, reason: "not_saved" };
  }
  const current = coverage.carIds;
  if (current.length === unique.length && current.every((id, index) => id === unique[index])) {
    return { ok: false, reason: "same" };
  }
  // After a move to a plan that covers fewer than were chosen, the owner may choose again at
  // once: the plan, not the owner, changed what is covered.
  const chosenCount = rows.filter((row) => row.position !== null).length;
  const shrunk = chosenCount > coverage.covered;
  const nextAt = nextChangeAt(coverage.chosenAt, now, settings.CARS_COVER_CHANGE_DAYS);
  if (nextAt !== null && !shrunk) {
    return { ok: false, reason: "too_soon", nextAt };
  }
  await tx.delete(coveredCars).where(eq(coveredCars.customerId, customerId));
  await tx
    .insert(coveredCars)
    .values(unique.map((carId, position) => ({ customerId, carId, position, chosenAt: now })));
  await tx
    .insert(vehicleAlertPrefs)
    .values({ customerId, coverChosenAt: now })
    .onConflictDoUpdate({ target: vehicleAlertPrefs.customerId, set: { coverChosenAt: now } });
  return { ok: true, carIds: unique };
}
