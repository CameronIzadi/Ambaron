// Tables of going live (the hosted database, the queue, the server's stop handling, hosting).
// How a table is added here is said at the top of pass.ts in this folder, and holds for every
// file of it.

import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Where one of the owner's faults stands (docs/owner.md). "stored": written, not yet emailed.
 * "sending": claimed by one server's pass, whose one request to the mail provider is in flight.
 * "sent": the provider took it. "refused": the provider refused it, for the fixed word in
 * `refusal`. "unknown": it is not known whether it went out, and it is never sent again.
 * "listed": in the stored list only, never emailed (no mail provider was set, or it is the fault
 * that the alert email itself was refused). A CHECK in the owner's faults' rights migration holds
 * the column to these words.
 */
export type OwnerFaultState = "stored" | "sending" | "sent" | "refused" | "unknown" | "listed";

/**
 * One row for each fault the owner must act on himself (docs/owner.md), once for its name and its
 * id. It holds the fault's name from the closed list in src/owner/faults.ts, one internal id or a
 * day, and how its one email went: nothing of a buyer or a dealer, so it has no customer id and no
 * link to any table, and outlives the row it is about. Only owner-role code in src/owner/ reaches
 * it; the run role has no right on it at all.
 */
export const ownerFaults = pgTable(
  "owner_faults",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The fault's name, one of src/owner/faults.ts. */
    fault: text("fault").notNull(),
    /** A uuid of one of our own rows, or a calendar day as YYYY-MM-DD: the fault's declared kind. */
    about: text("about").notNull(),
    state: text("state").$type<OwnerFaultState>().notNull().default("stored"),
    /** The database's own clock when the fault was stored. */
    storedAt: ts("stored_at").notNull().defaultNow(),
    /** When a pass claimed it for its one email. */
    claimedAt: ts("claimed_at"),
    /** When its state became final: sent, refused, unknown or listed. */
    settledAt: ts("settled_at"),
    /** Our fixed word for why the mail provider refused the email, or null. */
    refusal: text("refusal"),
  },
  (table) => [
    // Once for its name and its id: a second raise of the same fault is no new row.
    uniqueIndex("owner_faults_once").on(table.fault, table.about),
    // The sender's pass looks for the oldest stored row.
    index("owner_faults_state").on(table.state, table.storedAt),
  ],
);
