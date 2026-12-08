// Step 4: owner alerts. Tables of the alerts about the vehicles an owner saved
// (docs/owner-alerts.md): recalls listed for a vehicle's model year, make and model, the
// registration and insurance renewal dates the owner set, and the typical asking price of
// similar vehicles for sale. How a table is added here is said at the top of pass.ts in this
// folder, and holds for every file of it.
//
// Every row names the customer and one of their saved vehicles. The link to the vehicle is the
// pair (customer_id, car_id), declared by hand in drizzle/0087_vehicle_alerts_rights.sql with ON
// DELETE CASCADE, so a vehicle removed takes its alerts' rows with it, and no row can point at
// another customer's vehicle. The grants, CHECKs and row security are in that migration too.

import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { customers } from "../schema.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * One customer's choices for their vehicle alerts: the ZIP code the typical price is counted
 * near, set on the Vehicles view, and the stop of vehicle alert emails, pressed in one of them.
 * The run role may add the row and change the ZIP code and its time; only the owner writes
 * mail_off_at, so nothing said in a conversation turns the emails back on.
 */
export const vehicleAlertPrefs = pgTable("vehicle_alert_prefs", {
  customerId: uuid("customer_id")
    .primaryKey()
    .references(() => customers.id),
  /** Five digits, or null when the customer has set none (a search's ZIP code is used then). */
  postalCode: text("postal_code"),
  postalSetAt: ts("postal_set_at"),
  /** When the customer stopped vehicle alert emails by an email's link. Null while they go. */
  mailOffAt: ts("mail_off_at"),
  /**
   * When the owner last chose the vehicles their plan covers (src/owner-agent/coverage.ts). Kept
   * here, on the customer's own row, because a choice's rows in covered_cars go with a removed
   * vehicle: read from them alone, removing a chosen vehicle skipped the wait between changes.
   */
  coverChosenAt: ts("cover_chosen_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Which renewal a date is for. A CHECK holds the column to these words. */
export type RenewalKind = "registration" | "insurance";

/**
 * A renewal date the owner set for one vehicle: the date the registration or the insurance is
 * due for renewal, as they gave it. One of each kind for a vehicle. Setting a new date replaces
 * the row (the run role may read, add and remove, and update none), so what was told for the
 * old date goes with it. Only the owner writes told_days and told_at, when a reminder is
 * recorded.
 */
export const vehicleRenewals = pgTable(
  "vehicle_renewals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    carId: uuid("car_id").notNull(),
    kind: text("kind").$type<RenewalKind>().notNull(),
    /** The day it is due, YYYY-MM-DD, as the owner gave it. */
    dueOn: date("due_on", { mode: "string" }).notNull(),
    setAt: ts("set_at").notNull().defaultNow(),
    /**
     * The key of the text that set it (renewalSetKey in src/owner-alerts/tools.ts), so a second
     * try of that event sets nothing again. Null for a date set on the website.
     */
    setKey: text("set_key"),
    /**
     * The step of VEHICLE_RENEWAL_DAYS last told for this date (30, then 7), or null when none
     * has been. A step is told once; a nearer one supersedes it.
     */
    toldDays: integer("told_days"),
    toldAt: ts("told_at"),
  },
  (table) => [
    uniqueIndex("vehicle_renewals_car_kind").on(table.carId, table.kind),
    uniqueIndex("vehicle_renewals_customer_set_key")
      .on(table.customerId, table.setKey)
      .where(sql`${table.setKey} is not null`),
    index("vehicle_renewals_due").on(table.dueOn),
  ],
);

/**
 * When each of a saved vehicle's alerts was last looked up, and the one figure of the typical
 * asking price last told for it. Written by the owner alone (src/owner-alerts/owner.ts); the run
 * role reads it for the Vehicles view.
 *
 * Of the listings provider's figures only the last one told is kept, with when and where it was
 * counted: a newer one replaces it, and a figure looked up and not told is not kept at all. So
 * this is no record of the market over time (docs/owner-alerts.md, "The licence").
 */
export const vehicleWatch = pgTable("vehicle_watch", {
  carId: uuid("car_id").primaryKey(),
  customerId: uuid("customer_id")
    .notNull()
    .references(() => customers.id),
  /** When the recalls desk last answered for this vehicle's model year, make and model. */
  recallsCheckedAt: ts("recalls_checked_at"),
  /** False when NHTSA did not know the make or model as saved; null until a lookup answered. */
  recallsMatched: boolean("recalls_matched"),
  /** How many campaigns NHTSA listed at that lookup, or null when it did not match. */
  recallsListed: integer("recalls_listed"),
  /** When the typical price was last asked for (a look that found too few cars included). */
  valueCheckedAt: ts("value_checked_at"),
  /** The median asking price told last, in whole dollars, of value_count similar listings. */
  valueMedian: integer("value_median"),
  valueCount: integer("value_count"),
  /** The ZIP code and the miles around it the figure told last was counted in. */
  valuePostal: text("value_postal"),
  valueRadius: integer("value_radius"),
  /** When the figure was told: shown on the page, and emailed when it moved. */
  valueAt: ts("value_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/**
 * What became of one campaign for one vehicle. "baseline": found at the vehicle's first lookup
 * with VEHICLE_RECALLS_FIRST=baseline, or not one VEHICLE_RECALLS_TELL tells, and never news;
 * "pending": news not yet told; "told": told, by a text or an email; "dropped": news that could
 * not be told for good (no way to reach the customer, a STOP, emails stopped), shown on the
 * Vehicles view only.
 */
export type CampaignNews = "baseline" | "pending" | "told" | "dropped";

/**
 * A recall campaign NHTSA listed for a saved vehicle's model year, make and model, from the
 * desk's four fields alone (the number, the report date and the warning flag): never that the
 * vehicle is covered. Written by the owner alone; the run role reads it for the Vehicles view.
 */
export const vehicleRecallCampaigns = pgTable(
  "vehicle_recall_campaigns",
  {
    carId: uuid("car_id").notNull(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    campaign: text("campaign").notNull(),
    reportedOn: date("reported_on", { mode: "string" }),
    parkWarning: boolean("park_warning").notNull(),
    /** Whether it was found at the vehicle's first lookup: told as a summary, not as new. */
    foundFirst: boolean("found_first").notNull(),
    news: text("news").$type<CampaignNews>().notNull(),
    seenAt: ts("seen_at").notNull(),
    toldAt: ts("told_at"),
  },
  (table) => [
    primaryKey({ columns: [table.carId, table.campaign] }),
    index("vehicle_recall_campaigns_pending")
      .on(table.customerId)
      .where(sql`${table.news} = 'pending'`),
  ],
);
