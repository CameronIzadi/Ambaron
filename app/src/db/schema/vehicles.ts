// Tables of the cars a household owns (docs/vehicles.md): one row for each car a customer keeps,
// added by its VIN and decoded, or typed in by its year, make and model. How a table is added here
// is said at the top of pass.ts in this folder, and holds for every file of it.

import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { customers } from "../schema.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * How a car was added: "vin", by its VIN, with every fact from the decoder; "typed", by the year,
 * make and model the customer gave, with no VIN and nothing decoded. A CHECK in
 * drizzle/0061_household_cars_rights.sql holds the column to these words and the row to what each
 * one carries.
 */
export type CarEntered = "vin" | "typed";

/**
 * One car a customer keeps (docs/vehicles.md, "The table"). Its facts never change once stored:
 * the run role may read, add and remove a row of its own customer's and update none, so a car is
 * changed by removing it and adding it again. Deleted with the customer (src/deletion/rows.ts).
 */
export const householdCars = pgTable(
  "household_cars",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** The 17-character VIN, in upper case, for a car added by it. Null for a typed car. */
    vin: text("vin"),
    modelYear: integer("model_year").notNull(),
    /** As the decoder gave it (vPIC writes makes in upper case) or as the customer typed it. */
    make: text("make").notNull(),
    model: text("model").notNull(),
    /** The decoder's trim, body class and primary fuel. Null when it gave none, or for a typed car. */
    trim: text("trim"),
    bodyClass: text("body_class"),
    fuel: text("fuel"),
    entered: text("entered").$type<CarEntered>().notNull(),
    /** The decoder's error codes as code read them, sorted, joined by commas ("0", "0,400"). */
    decodeCodes: text("decode_codes"),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** When the decoder was asked (a cached answer keeps the time it was first asked). */
    decodedAt: ts("decoded_at"),
    /**
     * The key of the text that added the car (carAddedKey in src/vehicles/tools.ts: the event and
     * the car as the model named it), so that a second try of that event finds the car it added and
     * adds none. Null for a car added on the website, where a form is pressed once.
     */
    addedKey: text("added_key"),
  },
  (table) => [
    // A VIN is kept once by a customer. Typed cars have none, and any number may be alike.
    uniqueIndex("household_cars_customer_vin")
      .on(table.customerId, table.vin)
      .where(sql`${table.vin} is not null`),
    index("household_cars_customer").on(table.customerId, table.createdAt),
    // One car for each text's key: a retry of the event adds nothing (drizzle/0074).
    uniqueIndex("household_cars_customer_added_key")
      .on(table.customerId, table.addedKey)
      .where(sql`${table.addedKey} is not null`),
  ],
);
