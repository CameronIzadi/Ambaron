// A customer's stop of vehicle emails (docs/owner-alerts.md, "The stop link"), read where an email
// is held: when it is recorded, at the outbox's claim and at its last moment
// (src/alerts/mail-store.ts). The read names the customer, so it gives the same answer as the
// owner and in the customer's scope. The writes are the owner's, in src/owner-alerts/owner.ts.

import { eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { vehicleAlertPrefs } from "../db/schema/ownership.js";

/** Why an email about a vehicle may not go: the customer stopped vehicle emails by a link. */
export const VEHICLE_MAIL_STOPPED = "vehicle emails stopped";

/** Whether the customer has stopped vehicle emails. */
export async function vehicleMailOff(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ off: vehicleAlertPrefs.mailOffAt })
    .from(vehicleAlertPrefs)
    .where(eq(vehicleAlertPrefs.customerId, customerId))
    .limit(1);
  return row?.off != null;
}
