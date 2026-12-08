// What the website's Vehicles view calls for the alerts (docs/owner-alerts.md, "The Vehicles
// view"), bound to the database and the clock: each call in the session's customer's own scope,
// but the one that turns vehicle emails back on, which is the owner's write (only the owner writes
// the stop, so nothing said in a conversation can lift it) and is reached only from the signed-in
// owner's own press.

import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import type { RenewalKind } from "../db/schema/ownership.js";
import { customerScope } from "../db/scope.js";
import { vehicleMailOn } from "./owner.js";
import {
  type ClearOutcome,
  clearRenewal,
  type RenewalOutcome,
  readVehicleAlerts,
  setAlertPostal,
  setRenewal,
  type VehicleAlertsView,
} from "./store.js";

export interface AccountVehicleAlerts {
  read(customerId: string): Promise<VehicleAlertsView>;
  setRenewal(
    customerId: string,
    input: { carId: unknown; kind: RenewalKind; dueOn: unknown },
  ): Promise<RenewalOutcome>;
  clearRenewal(
    customerId: string,
    input: { carId: unknown; kind: RenewalKind },
  ): Promise<ClearOutcome>;
  setPostal(customerId: string, postal: string | null): Promise<"set" | "closing">;
  mailOn(customerId: string): Promise<void>;
}

export function accountVehicleAlerts(db: Db, clock: Clock): AccountVehicleAlerts {
  const scope = (customerId: string) => customerScope(db, customerId);
  return {
    read: (customerId) => readVehicleAlerts(scope(customerId), clock.now()),
    setRenewal: (customerId, input) =>
      setRenewal(scope(customerId), { ...input, setKey: null }, clock.now()),
    clearRenewal: (customerId, input) => clearRenewal(scope(customerId), input),
    setPostal: (customerId, postal) => setAlertPostal(scope(customerId), postal, clock.now()),
    mailOn: (customerId) => vehicleMailOn(db, customerId),
  };
}
