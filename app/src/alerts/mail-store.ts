// What the owner role alone writes for email to customers (docs/alerts.md, "Alerts by email"): the
// customer's switch for all email but sign-in codes, a search's switch for its alert email, and the
// customer's last sign of reading their alerts. The run role may read these columns and write none
// (drizzle/0064_watch_mail_rights.sql), so a press of a link in an email, a signed-in visit or a
// change on the website is recorded here, and nothing said in a conversation turns email back on.
//
// Every query names the customer itself: row security does not apply to the owner. The customer is
// the one a link's checked token names, or the website's signed-in session's; never anything read
// from a message.

import { and, count, eq, gte, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { actions, customers, listings, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
// Step 4: owner alerts.
import { isVehicleMailKind } from "../owner-alerts/payload.js";
import { VEHICLE_MAIL_STOPPED, vehicleMailOff } from "../owner-alerts/prefs.js";

/**
 * Where a car's link in an email goes: the stored listing's own page, when the email (a mail.send
 * of this customer's) showed that car and the listing is still stored, unexpired and not gone; else
 * nothing, and the page says the car is no longer listed. The customer is the email's.
 */
export async function carTarget(
  db: Db,
  input: { actionId: string; listingId: string; now: Date },
): Promise<{ customerId: string; pageUrl: string | null } | undefined> {
  return systemRun(db, async (tx) => {
    const [email] = await tx
      .select({ customerId: actions.customerId, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.id, input.actionId), eq(actions.kind, "mail.send")));
    if (!email) {
      return undefined;
    }
    const cars = (email.payload as { cars?: unknown }).cars;
    if (!Array.isArray(cars) || !cars.includes(input.listingId)) {
      return undefined;
    }
    const [car] = await tx
      .select({ pageUrl: listings.pageUrl, status: listings.status, expiresAt: listings.expiresAt })
      .from(listings)
      .where(and(eq(listings.id, input.listingId), eq(listings.customerId, email.customerId)));
    const live = car !== undefined && car.status !== "gone" && car.expiresAt > input.now;
    return { customerId: email.customerId, pageUrl: live ? car.pageUrl : null };
  });
}

/**
 * Records the customer's sign of reading their email: a press of a car's link, a visit to the
 * account while signed in, or a change to a search on the website. Never an open. Kept as the
 * latest such moment; a customer whose deletion has begun is left alone.
 */
export async function markMailActive(db: Db, customerId: string, now: Date): Promise<void> {
  await systemRun(db, (tx) => markMailActiveIn(tx, customerId, now));
}

/** markMailActive inside a transaction the owner already opened. */
export async function markMailActiveIn(tx: Tx, customerId: string, now: Date): Promise<void> {
  await tx
    .update(customers)
    .set({ mailActiveAt: sql`greatest(coalesce(${customers.mailActiveAt}, ${now}), ${now})` })
    .where(and(eq(customers.id, customerId), isNull(customers.closingAt)));
}

/**
 * Stops one search's alert email, at once and for good unless the customer saves or resumes the
 * search on the website. A search that is not the customer's changes nothing. Pressing again keeps
 * the first moment.
 */
export async function stopSearchMail(
  db: Db,
  input: { customerId: string; searchId: string; now: Date },
): Promise<void> {
  await systemRun(db, (tx) =>
    tx
      .update(searches)
      .set({ mailOffAt: input.now })
      .where(
        and(
          eq(searches.id, input.searchId),
          eq(searches.customerId, input.customerId),
          isNull(searches.mailOffAt),
        ),
      ),
  );
}

/** Stops all email from Ambaron to the customer but sign-in codes. Pressing again keeps the first. */
export async function stopAllMail(db: Db, customerId: string, now: Date): Promise<void> {
  await systemRun(db, (tx) =>
    tx
      .update(customers)
      .set({ mailOffAt: now })
      .where(and(eq(customers.id, customerId), isNull(customers.mailOffAt))),
  );
}

/**
 * Turns a search's alert email back on: the customer saved, changed or resumed it on the website,
 * which is their own form. Called inside the website's own owner transaction.
 */
export async function searchMailOnIn(tx: Tx, customerId: string, searchId: string): Promise<void> {
  await tx
    .update(searches)
    .set({ mailOffAt: null })
    .where(and(eq(searches.id, searchId), eq(searches.customerId, customerId)));
}

/** Why an email to the customer may not go now, or undefined when it may. */
export type MailStop =
  | "all email stopped"
  | "this search's email stopped"
  | "closing"
  // Step 4: owner alerts.
  | typeof VEHICLE_MAIL_STOPPED;

/**
 * Whether the customer, and the search when there is one, still take email. With an email's kind,
 * one about a saved vehicle is also held by the stop of vehicle emails (docs/owner-alerts.md).
 */
export async function mailStopOf(
  tx: Tx,
  customerId: string,
  searchId: string | undefined,
  kind?: string,
): Promise<MailStop | undefined> {
  const [customer] = await tx
    .select({ off: customers.mailOffAt, closing: customers.closingAt })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (!customer || customer.closing !== null) {
    return "closing";
  }
  if (customer.off !== null) {
    return "all email stopped";
  }
  if (searchId !== undefined) {
    const [search] = await tx
      .select({ off: searches.mailOffAt })
      .from(searches)
      .where(and(eq(searches.id, searchId), eq(searches.customerId, customerId)));
    if (search?.off != null) {
      return "this search's email stopped";
    }
  }
  // Step 4: owner alerts.
  if (kind !== undefined && isVehicleMailKind(kind) && (await vehicleMailOff(tx, customerId))) {
    return VEHICLE_MAIL_STOPPED;
  }
  return undefined;
}

/** Why an alert email may not go at its last moment though the mail switches are on. */
export const TEXTED_STOP = "the customer texted STOP";

/**
 * Why an email may not go now, asked immediately before the mail provider is called (the outbox's
 * sendMail), after the address and the cards were read: the mail switches again (mailStopOf), and
 * for an alert the customer's own STOP by text (customers.unasked_off_at), which says they want
 * nothing more unasked from Ambaron. Undefined when it may go.
 */
export async function lastMailStop(
  tx: Tx,
  customerId: string,
  mail: { kind: string; searchId?: string | undefined },
): Promise<MailStop | typeof TEXTED_STOP | undefined> {
  const stop = await mailStopOf(tx, customerId, mail.searchId, mail.kind);
  if (stop) {
    return stop;
  }
  // Step 4: owner alerts: a vehicle's alerts are unasked too, so a texted STOP holds them.
  if (mail.kind === "alert" || isVehicleMailKind(mail.kind)) {
    const [customer] = await tx
      .select({ off: customers.unaskedOffAt })
      .from(customers)
      .where(eq(customers.id, customerId));
    if (customer?.off != null) {
      return TEXTED_STOP;
    }
  }
  return undefined;
}

/**
 * How many emails to customers have been sent, or are being sent, since a moment, across every
 * customer: the ALERT_MAIL_DAILY_MAX cap, which holds the whole account's sending under the mail
 * provider's quota and apart from the sign-in codes' own cap.
 */
export async function mailSentSince(tx: Tx, since: Date): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "mail.send"),
        gte(actions.updatedAt, since),
        sql`${actions.status} in ('sending', 'sent', 'unknown')`,
      ),
    );
  return Number(row?.n ?? 0);
}
