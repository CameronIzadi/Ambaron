// Step 4: owner agent. Tables of the car work a paid plan does for the vehicles an owner saved
// (docs/owner-agent.md): which saved vehicles the plan covers when more are saved than it covers,
// the estimate the owner said they were given for a repair, and what Ambaron saved them on it. How
// a table is added here is said at the top of pass.ts in this folder, and holds for every file of
// it.
//
// Every row names the customer. The links to a saved vehicle and to a shop search are pairs with
// the customer id, declared by hand in drizzle/0095_owner_agent_rights.sql with the grants, CHECKs
// and row security, so no row can point at another customer's vehicle or search. None of the three
// is on the phone fold's list (src/account/phone-fold.ts, FOLDABLE): they hold a member's car
// work, and a number whose account holds any of it is not folded into another.

import {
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
 * The saved vehicles the owner chose for their plan to cover (docs/owner-agent.md, "The vehicles
 * a plan covers"). Rows exist only once the owner has chosen on the Vehicles view; with none, code
 * covers the vehicles saved first. A choice replaces every row of the customer at once, all with
 * the same chosen_at, in the order the owner's list shows them (position). When the plan covers
 * fewer than were chosen (a move from Family to Plus), the first by position stay covered and the
 * rest wait, so a move back covers them again. A vehicle removed takes its row with it (ON DELETE
 * CASCADE), and the next vehicle by the default fills its place.
 */
export const coveredCars = pgTable(
  "covered_cars",
  {
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** The saved vehicle, by its id in household_cars, paired with the customer by hand. */
    carId: uuid("car_id").notNull(),
    /** 0 first: the order a smaller plan covers them in. */
    position: integer("position").notNull(),
    /** When the owner made this choice; the same on every row of one choice. */
    chosenAt: ts("chosen_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.customerId, t.carId] }),
    uniqueIndex("covered_cars_position").on(t.customerId, t.position),
  ],
);

/**
 * An amount the owner said, in their own text, they were quoted elsewhere for the job of one of
 * their shop searches (docs/owner-agent.md, "The yearly tally"): the baseline a shop's quote
 * through Ambaron is measured against. Kept as whole cents, from the owner's own words only
 * (src/owner-agent/tools.ts checks the amount stands in their recent messages). Saying it again
 * adds a row; the newest counts. The run role reads and adds its own, and changes none.
 */
export const shopEstimates = pgTable(
  "shop_estimates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** The shop search the amount is for, paired with the customer by hand. */
    searchId: uuid("search_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    /** The key of the text that said it (estimateKey), so a second try of the event adds nothing. */
    saidKey: text("said_key").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("shop_estimates_key").on(t.customerId, t.saidKey),
    index("shop_estimates_search").on(t.customerId, t.searchId, t.createdAt),
  ],
);

/** What a saving was: today only a shop's quote below the owner's own estimate, booked. */
export type SavingKind = "shop_quote";

/**
 * One saving code established for the owner (docs/owner-agent.md, "The yearly tally"): the owner's
 * own estimate for a job, a shop's quote through the shop-call port below it, and the booking with
 * that shop through Ambaron that made it real. Written once, by owner-role code in the transaction
 * that records the booking (src/owner-agent/savings.ts), keyed to the search so a job counts once.
 * The run role reads its own and writes none. Never a figure a model gave.
 */
export const ownerSavings = pgTable(
  "owner_savings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    kind: text("kind").$type<SavingKind>().notNull(),
    /** The shop search the job was found in, paired with the customer by hand. */
    searchId: uuid("search_id").notNull(),
    /** The booked call, and the quoted call whose amount is counted. Not links: kept as facts. */
    bookedCallId: uuid("booked_call_id").notNull(),
    quotedCallId: uuid("quoted_call_id").notNull(),
    /** The owner's own estimate, the shop's quote and their difference, in whole cents. */
    baselineCents: integer("baseline_cents").notNull(),
    paidCents: integer("paid_cents").notNull(),
    savedCents: integer("saved_cents").notNull(),
    /** The day it was counted, on the UTC calendar: the tally's year is this day's. */
    countedOn: date("counted_on", { mode: "string" }).notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("owner_savings_search").on(t.customerId, t.searchId),
    index("owner_savings_counted").on(t.customerId, t.countedOn),
  ],
);
