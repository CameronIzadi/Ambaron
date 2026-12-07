// Tables of the free check (docs/check.md): the results visitors are shown, the counts its limits
// read, the line items kept to improve the checks, and the presses of "get me other quotes".
// How a table is added here is said at the top of pass.ts in this folder.
//
// None of them belongs to a customer: a visitor of /check has no account. Only owner-role code in
// src/check/store.ts reaches them, and their rights migrations give the run role nothing.

import { bigint, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * One finished check, as its result page and share page show it. The id is the private result's
 * address; share_token, made only when the visitor presses Share, is the share page's. The row
 * holds the cleaned reading's figures and the findings, and nothing of a person: the reading never
 * asks for a name, a phone, a street address or a signature, and the VIN is cut to eleven
 * characters before it is stored. Housekeeping deletes it at expires_at.
 */
export const checks = pgTable(
  "checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** car_quote or repair. */
    kind: text("kind").notNull(),
    /** One of DOCUMENT_TYPES (src/check/types.ts) that has a kind. */
    documentType: text("document_type").notNull(),
    /** The dealer's or shop's state, two capital letters, when it was read. */
    state: text("state"),
    /** The cleaned reading and the findings (CheckResult in src/check/store.ts). */
    result: jsonb("result").notNull(),
    /** The share page's token, set once by the visitor's press. */
    shareToken: text("share_token").unique(),
    sharedAt: ts("shared_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [index("checks_expires").on(t.expiresAt)],
);

/**
 * One read asked of the model, for the limits (src/check/limits.ts): by the network address's keyed
 * hash, and in all, with what it cost. A row is written before the model is asked, so a read that
 * fails still counts. Housekeeping deletes rows older than two days.
 */
export const checkAttempts = pgTable(
  "check_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** As signups.address_hash. Null when the network address was not read. */
    addressHash: text("address_hash"),
    /** read, not_a_document, refused, failed: what came of it, set once it is known. */
    outcome: text("outcome"),
    /** What the model's answer cost, in millionths of a dollar. 0 until it is known. */
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("check_attempts_address_created").on(t.addressHash, t.createdAt),
    index("check_attempts_created").on(t.createdAt),
  ],
);

/**
 * The line items of a document, kept to improve the checks (the lead's decision of 2026-12-06:
 * kept by default, said in one plain sentence on the page and in the privacy draft). One row a
 * check, with no link to it, to an address or to anyone: what kind of document, the business's
 * state, the vehicle's year, make, model and condition, the first eleven characters of its VIN,
 * and each line's section, category, label and amount, from the cleaned reading. Housekeeping
 * deletes it after CHECK_LINES_KEEP_DAYS.
 */
export const checkLinesKept = pgTable(
  "check_lines_kept",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    state: text("state"),
    vehicleYear: integer("vehicle_year"),
    vehicleMake: text("vehicle_make"),
    vehicleModel: text("vehicle_model"),
    vehicleCondition: text("vehicle_condition"),
    /** The VIN's first eleven characters: the maker, the model's attributes, the year and the plant. */
    vinPrefix: text("vin_prefix"),
    /** KeptLine[] (src/check/store.ts). */
    lines: jsonb("lines").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("check_lines_kept_created").on(t.createdAt)],
);

/**
 * One press of "get me other quotes" on a result (docs/check.md): the demand the button measures,
 * and nothing of the visitor. check_id is never written (Sol's review of step 2: it tied a press to
 * a result), and created_at is the day's start. In build step 4 the same press starts the one-off repair job.
 */
export const checkDemand = pgTable(
  "check_demand",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    checkId: uuid("check_id").references(() => checks.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    state: text("state"),
    /** The document's printed total, rounded down to a band of $100 (TOTAL_BAND_CENTS). */
    totalBandCents: bigint("total_band_cents", { mode: "number" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("check_demand_created").on(t.createdAt), index("check_demand_check").on(t.checkId)],
);
