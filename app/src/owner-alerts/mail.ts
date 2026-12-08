// The email about a saved vehicle (docs/owner-alerts.md, "How they reach the owner"): what its
// mail.send payload carries, the stop link of vehicle emails, and the part of the email the outbox
// writes from them at send time. The address, the stop link and the account's address are never
// stored: the outbox reads and makes them when it sends, as it does for a search's alert.
//
// The payload carries code's own fixed words, written when the alert was recorded from stored rows
// (src/owner-alerts/owner.ts), and the vehicle it is about. The outbox sends nothing when that
// vehicle is no longer saved.

import { timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { householdCars } from "../db/schema/vehicles.js";
import type { Vault } from "../secrets/vault.js";
import type { VehicleMailFacts } from "./payload.js";
import { NHTSA_RECALLS_URL, OWNER_ALERT_WORDS } from "./wording.js";

/** The part of an email about a vehicle, as src/alerts/mail.ts draws it. */
export interface MailVehiclePart {
  lines: readonly string[];
  buttons: readonly { href: string; words: string }[];
  why: string;
  stop: string;
}

/**
 * The vehicle part of an email, written now: the lines as recorded, NHTSA's button when the
 * email has one, and the button to the Vehicles view on the site's own address. Undefined when
 * the vehicle is no longer the customer's, so the email is not sent.
 */
export async function vehicleMailPart(
  tx: Tx,
  input: { customerId: string; facts: VehicleMailFacts; baseUrl: string },
): Promise<MailVehiclePart | undefined> {
  const [car] = await tx
    .select({ id: householdCars.id })
    .from(householdCars)
    .where(
      and(eq(householdCars.id, input.facts.carId), eq(householdCars.customerId, input.customerId)),
    )
    .limit(1);
  if (!car) {
    return undefined;
  }
  return {
    lines: input.facts.lines,
    buttons: [
      ...(input.facts.nhtsa
        ? [{ href: NHTSA_RECALLS_URL, words: OWNER_ALERT_WORDS.nhtsaButton }]
        : []),
      {
        href: new URL("/account/vehicles", input.baseUrl).href,
        words: OWNER_ALERT_WORDS.vehiclesButton,
      },
    ],
    why: OWNER_ALERT_WORDS.whyVehicle,
    stop: OWNER_ALERT_WORDS.stopVehicle,
  };
}

/** The stop link of vehicle emails: /vehicle-mail-stop/<customer id>.<mac>. */
export const VEHICLE_MAIL_STOP_PATH = "/vehicle-mail-stop/";

const STOP_PURPOSE = "customer-vehicle-mail-stop-link";
const MAC_HEX = 32;
const STOP_TOKEN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{32})$/;

function macOf(vault: Vault, customerId: string): string {
  return vault.keyedHash(STOP_PURPOSE, customerId.toLowerCase()).slice(0, MAC_HEX);
}

/**
 * The link that stops vehicle emails for one customer, also the List-Unsubscribe header's address.
 * Its mac, the first 128 bits of the vault's keyed hash under a purpose of its own, is its whole
 * authority, as the other links in an email (src/alerts/mail-links.ts).
 */
export function vehicleStopLink(baseUrl: string, vault: Vault, customerId: string): string {
  const id = customerId.toLowerCase();
  return new URL(`${VEHICLE_MAIL_STOP_PATH}${id}.${macOf(vault, id)}`, baseUrl).href;
}

/** The customer a vehicle stop link names, when its mac checks; else undefined. */
export function readVehicleStopToken(vault: Vault, token: string): string | undefined {
  const match = STOP_TOKEN.exec(token);
  if (!match) {
    return undefined;
  }
  const [, customerId, given] = match as unknown as [string, string, string];
  const expected = Buffer.from(macOf(vault, customerId), "utf8");
  const offered = Buffer.from(given, "utf8");
  return expected.length === offered.length && timingSafeEqual(expected, offered)
    ? customerId
    : undefined;
}
