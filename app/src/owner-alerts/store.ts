// The owner's own side of the vehicle alerts (docs/owner-alerts.md): what the Vehicles view reads,
// and the two things an owner sets, a renewal date and the ZIP code the typical price is counted
// near. Always in the customer's own scope (row security), from a run the buyer's own text started
// or from the website, where the session names the customer. Never the cross-customer scope: what
// the passes write is src/owner-alerts/owner.ts's alone.
//
// A write reads before it writes, so it takes the customer's lock first and asks whether the
// account is being deleted, as the cars' own writes do (src/vehicles/cars.ts).

import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  type RenewalKind,
  vehicleAlertPrefs,
  vehicleRecallCampaigns,
  vehicleRenewals,
  vehicleWatch,
} from "../db/schema/ownership.js";
import { householdCars } from "../db/schema/vehicles.js";
import { customers, searches } from "../db/schema.js";
import type { Scope } from "../db/scope.js";
import { standingOf } from "../deletion/closing.js";
import { type DueDateProblem, readDueDate, todayOn } from "./days.js";

export const RENEWAL_KINDS: readonly RenewalKind[] = ["registration", "insurance"];

/** The most campaigns the Vehicles view lists for one vehicle, newest first. */
export const CAMPAIGNS_SHOWN = 3;

export function isRenewalKind(value: unknown): value is RenewalKind {
  return value === "registration" || value === "insurance";
}

/** What the Vehicles view shows of one saved vehicle's alerts. */
export interface VehicleAlertsOfCar {
  renewals: Partial<Record<RenewalKind, string>>;
  /** Null until NHTSA answered for this vehicle's model year, make and model. */
  recalls: null | { matched: false } | { matched: true; listed: number; checkedAt: Date };
  /** The newest campaigns, at most CAMPAIGNS_SHOWN. */
  campaigns: { campaign: string; reportedOn: string | null; parkWarning: boolean }[];
  /** The figure told last, or null. */
  value: null | { median: number; count: number; postal: string; radius: number; at: Date };
}

export interface VehicleAlertsView {
  /** Today on the owner's clock, YYYY-MM-DD: the earliest renewal date the form takes. */
  today: string;
  /** The ZIP code the owner set on the Vehicles view, or null. */
  postalSet: string | null;
  /** The ZIP code of the owner's newest search, used when they set none. */
  searchPostal: string | null;
  /** Whether the owner stopped the vehicle emails by an email's link. */
  mailOff: boolean;
  cars: Map<string, VehicleAlertsOfCar>;
}

/** Everything the Vehicles view shows of the alerts, in the customer's own scope. */
export async function readVehicleAlerts(scope: Scope, now: Date): Promise<VehicleAlertsView> {
  return scope.run(async (tx) => {
    const customerId = scope.customerId;
    const today = await customerToday(tx, customerId, now);
    const [prefs] = await tx
      .select({ postal: vehicleAlertPrefs.postalCode, mailOffAt: vehicleAlertPrefs.mailOffAt })
      .from(vehicleAlertPrefs)
      .where(eq(vehicleAlertPrefs.customerId, customerId))
      .limit(1);
    const [search] = await tx
      .select({ postal: searches.postalCode })
      .from(searches)
      .where(eq(searches.customerId, customerId))
      .orderBy(desc(searches.createdAt))
      .limit(1);
    const carRows = await tx
      .select({ id: householdCars.id })
      .from(householdCars)
      .where(eq(householdCars.customerId, customerId));
    const cars = new Map<string, VehicleAlertsOfCar>();
    for (const car of carRows) {
      cars.set(car.id, { renewals: {}, recalls: null, campaigns: [], value: null });
    }
    if (cars.size > 0) {
      const ids = [...cars.keys()];
      const renewals = await tx
        .select({
          carId: vehicleRenewals.carId,
          kind: vehicleRenewals.kind,
          dueOn: vehicleRenewals.dueOn,
        })
        .from(vehicleRenewals)
        .where(
          and(eq(vehicleRenewals.customerId, customerId), inArray(vehicleRenewals.carId, ids)),
        );
      for (const row of renewals) {
        const car = cars.get(row.carId);
        if (car) {
          car.renewals[row.kind] = row.dueOn;
        }
      }
      const watches = await tx
        .select()
        .from(vehicleWatch)
        .where(and(eq(vehicleWatch.customerId, customerId), inArray(vehicleWatch.carId, ids)));
      for (const row of watches) {
        const car = cars.get(row.carId);
        if (!car) {
          continue;
        }
        if (row.recallsCheckedAt && row.recallsMatched === false) {
          car.recalls = { matched: false };
        } else if (row.recallsCheckedAt && row.recallsMatched && row.recallsListed !== null) {
          car.recalls = {
            matched: true,
            listed: row.recallsListed,
            checkedAt: row.recallsCheckedAt,
          };
        }
        if (
          row.valueMedian !== null &&
          row.valueCount !== null &&
          row.valuePostal !== null &&
          row.valueRadius !== null &&
          row.valueAt !== null
        ) {
          car.value = {
            median: row.valueMedian,
            count: row.valueCount,
            postal: row.valuePostal,
            radius: row.valueRadius,
            at: row.valueAt,
          };
        }
      }
      // Every campaign kept, whatever became of its news: a dropped one is still listed by NHTSA.
      const campaigns = await tx
        .select({
          carId: vehicleRecallCampaigns.carId,
          campaign: vehicleRecallCampaigns.campaign,
          reportedOn: vehicleRecallCampaigns.reportedOn,
          parkWarning: vehicleRecallCampaigns.parkWarning,
          news: vehicleRecallCampaigns.news,
        })
        .from(vehicleRecallCampaigns)
        .where(
          and(
            eq(vehicleRecallCampaigns.customerId, customerId),
            inArray(vehicleRecallCampaigns.carId, ids),
          ),
        )
        .orderBy(desc(vehicleRecallCampaigns.reportedOn), desc(vehicleRecallCampaigns.campaign));
      for (const row of campaigns) {
        const car = cars.get(row.carId);
        if (car && car.campaigns.length < CAMPAIGNS_SHOWN) {
          car.campaigns.push({
            campaign: row.campaign,
            reportedOn: row.reportedOn,
            parkWarning: row.parkWarning,
          });
        }
      }
    }
    return {
      today,
      postalSet: prefs?.postal ?? null,
      searchPostal: search?.postal ?? null,
      mailOff: Boolean(prefs?.mailOffAt),
      cars,
    };
  });
}

/**
 * The outcome of setting a renewal date. `not_found`: no such vehicle of the customer's;
 * `closing`: the account is being deleted; a date problem: the date cannot be kept.
 */
export type RenewalOutcome =
  | { set: { carId: string; kind: RenewalKind; dueOn: string } }
  | { refused: "not_found" | "closing" | DueDateProblem };

export type ClearOutcome =
  | { cleared: { carId: string; kind: RenewalKind; had: boolean } }
  | { refused: "not_found" | "closing" };

/** Today on the customer's own clock, YYYY-MM-DD. */
export async function customerToday(tx: Tx, customerId: string, now: Date): Promise<string> {
  const [row] = await tx
    .select({ timezone: customers.timezone })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  return todayOn(now, row?.timezone ?? "");
}

async function ownsCar(tx: Tx, customerId: string, carId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: householdCars.id })
    .from(householdCars)
    .where(and(eq(householdCars.id, carId), eq(householdCars.customerId, customerId)))
    .limit(1);
  return Boolean(row);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sets one vehicle's renewal date of one kind, replacing the one before (so what was told for the
 * old date goes with it). `setKey` is the key of the text that set it (renewalSetKey), so a second
 * try of the same event finds the date it set and changes nothing; null from the website. The
 * date is checked on the customer's own clock.
 */
export async function setRenewal(
  scope: Scope,
  input: { carId: unknown; kind: RenewalKind; dueOn: unknown; setKey: string | null },
  now: Date,
): Promise<RenewalOutcome> {
  const carId = input.carId;
  if (typeof carId !== "string" || !UUID.test(carId)) {
    return { refused: "not_found" };
  }
  return scope.run(async (tx): Promise<RenewalOutcome> => {
    const customerId = scope.customerId;
    await lockCustomer(tx, customerId);
    if ((await standingOf(tx, customerId)) !== "open") {
      return { refused: "closing" };
    }
    if (input.setKey !== null) {
      const [kept] = await tx
        .select({
          carId: vehicleRenewals.carId,
          kind: vehicleRenewals.kind,
          dueOn: vehicleRenewals.dueOn,
        })
        .from(vehicleRenewals)
        .where(
          and(eq(vehicleRenewals.customerId, customerId), eq(vehicleRenewals.setKey, input.setKey)),
        )
        .limit(1);
      if (kept) {
        return { set: kept };
      }
    }
    if (!(await ownsCar(tx, customerId, carId))) {
      return { refused: "not_found" };
    }
    const read = readDueDate(input.dueOn, await customerToday(tx, customerId, now));
    if ("problem" in read) {
      return { refused: read.problem };
    }
    await tx
      .delete(vehicleRenewals)
      .where(
        and(
          eq(vehicleRenewals.customerId, customerId),
          eq(vehicleRenewals.carId, carId),
          eq(vehicleRenewals.kind, input.kind),
        ),
      );
    await tx.insert(vehicleRenewals).values({
      customerId,
      carId,
      kind: input.kind,
      dueOn: read.day,
      setAt: now,
      setKey: input.setKey,
    });
    return { set: { carId, kind: input.kind, dueOn: read.day } };
  });
}

/** Clears one vehicle's renewal date of one kind. Clearing one that is not set changes nothing. */
export async function clearRenewal(
  scope: Scope,
  input: { carId: unknown; kind: RenewalKind },
): Promise<ClearOutcome> {
  const carId = input.carId;
  if (typeof carId !== "string" || !UUID.test(carId)) {
    return { refused: "not_found" };
  }
  return scope.run(async (tx): Promise<ClearOutcome> => {
    const customerId = scope.customerId;
    await lockCustomer(tx, customerId);
    if ((await standingOf(tx, customerId)) !== "open") {
      return { refused: "closing" };
    }
    if (!(await ownsCar(tx, customerId, carId))) {
      return { refused: "not_found" };
    }
    const gone = await tx
      .delete(vehicleRenewals)
      .where(
        and(
          eq(vehicleRenewals.customerId, customerId),
          eq(vehicleRenewals.carId, carId),
          eq(vehicleRenewals.kind, input.kind),
        ),
      )
      .returning({ id: vehicleRenewals.id });
    return { cleared: { carId, kind: input.kind, had: gone.length > 0 } };
  });
}

/** Five digits, or undefined. */
export function readZip(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const zip = value.trim();
  return /^\d{5}$/.test(zip) ? zip : undefined;
}

/**
 * Sets the ZIP code the typical price is counted near, or clears it with null (a search's ZIP
 * code is used then). The figure told last stays until the next lookup, which counts near the new
 * ZIP code and is kept without an email, as the first figure is (docs/owner-alerts.md).
 */
export async function setAlertPostal(
  scope: Scope,
  postal: string | null,
  now: Date,
): Promise<"set" | "closing"> {
  return scope.run(async (tx) => {
    const customerId = scope.customerId;
    await lockCustomer(tx, customerId);
    if ((await standingOf(tx, customerId)) !== "open") {
      return "closing";
    }
    const setAt = postal === null ? null : now;
    await tx
      .insert(vehicleAlertPrefs)
      .values({ customerId, postalCode: postal, postalSetAt: setAt })
      .onConflictDoUpdate({
        target: vehicleAlertPrefs.customerId,
        set: { postalCode: postal, postalSetAt: setAt },
      });
    return "set";
  });
}
