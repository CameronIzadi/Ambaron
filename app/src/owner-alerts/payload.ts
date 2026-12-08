// What an email about a saved vehicle's mail.send payload carries (docs/owner-alerts.md), apart
// from the rest of src/owner-alerts/ so that src/actions/payloads.ts imports zod and nothing more
// from here.

import { z } from "zod";

/** The kinds of email about a saved vehicle, beside the search's and the reminder's. */
export const VEHICLE_MAIL_KINDS = ["vehicle_recall", "vehicle_renewal", "vehicle_value"] as const;
export type VehicleMailKind = (typeof VEHICLE_MAIL_KINDS)[number];

export function isVehicleMailKind(kind: string): kind is VehicleMailKind {
  return (VEHICLE_MAIL_KINDS as readonly string[]).includes(kind);
}

/** What a vehicle email's payload carries beside its lead (MailPayload.vehicle). */
export const VehicleMailFacts = z.strictObject({
  /** The saved vehicle it is about; the email is not sent once that vehicle is removed. */
  carId: z.uuid(),
  /** Code's fixed lines under the lead, in order. */
  lines: z.array(z.string().min(1).max(600)).min(1).max(8),
  /** Whether the email carries the button to NHTSA's recall lookup. */
  nhtsa: z.boolean(),
});
export type VehicleMailFacts = z.infer<typeof VehicleMailFacts>;
