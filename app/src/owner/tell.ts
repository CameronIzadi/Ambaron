// How a fault reaches the owner (docs/owner.md): it is stored, in the same transaction as the fact
// that makes it a fault, once for its name and its id. The sender's pass in housekeeping emails it
// later (src/owner/send.ts), so nothing here reaches a provider, and nothing here logs: the
// caller's transaction may still roll back, and then there was no fault.
//
// This file is among those allowed systemRun (test/architecture.test.ts): tellOwnerNow stores a
// fault that has no transaction of its own to join, and ownerFaultList reads the stored list for
// the command, and the run role has no right on the table at all. eventForOwner reads one event's
// record for the command, across customers, as the fault event_given_up names it by its id alone.

import { count, desc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { type OwnerFaultState, ownerFaults } from "../db/schema/live.js";
import { events } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { isAboutOfKind, isOwnerFault, OWNER_FAULTS, type OwnerFault } from "./faults.js";

/** A fault with its one id, as a caller raises it. */
export interface RaisedFault {
  fault: OwnerFault;
  about: string;
}

/**
 * Refused before anything is stored: a name not on the list, or an `about` that is not of the
 * fault's declared kind. Its words are fixed and name nothing that was given.
 */
export class OwnerFaultRefused extends Error {
  override readonly name = "OwnerFaultRefused";
}

export const FAULT_REFUSED = {
  notOnList: "a fault is raised only by a name on the closed list of owner faults",
  notAnId: "this fault is about one of our own rows, and is given its uuid only",
  notADay: "this fault is about a day, and is given it only as YYYY-MM-DD",
} as const;

/**
 * Stores the fault in the caller's own owner-role transaction (the Tx that systemRun hands out),
 * so the fault and the fact that makes it one are stored together or not at all. Once for its
 * name and its id: a second call for the same pair changes nothing. The fault that an alert email
 * was refused is stored as listed, since the channel is what failed, and is never emailed.
 */
export async function tellOwner(tx: Tx, raised: RaisedFault): Promise<void> {
  const fault: unknown = raised.fault;
  if (!isOwnerFault(fault)) {
    throw new OwnerFaultRefused(FAULT_REFUSED.notOnList);
  }
  const kind = OWNER_FAULTS[fault].about;
  if (!isAboutOfKind(kind, raised.about)) {
    throw new OwnerFaultRefused(kind === "id" ? FAULT_REFUSED.notAnId : FAULT_REFUSED.notADay);
  }
  const listed = fault === "owner_alerts_refused";
  await tx
    .insert(ownerFaults)
    .values({
      fault,
      about: raised.about,
      state: listed ? "listed" : "stored",
      // A listed fault is final as it is stored. The database's own clock, as stored_at's.
      ...(listed ? { settledAt: sql`now()` } : {}),
    })
    .onConflictDoNothing({ target: [ownerFaults.fault, ownerFaults.about] });
}

/** For a fault with no transaction of its own to join: one owner transaction, and tellOwner in it. */
export function tellOwnerNow(db: Db, raised: RaisedFault): Promise<void> {
  return systemRun(db, (tx) => tellOwner(tx, raised));
}

/** One stored fault, as the command prints it. */
export interface StoredFault {
  storedAt: Date;
  fault: string;
  about: string;
  state: OwnerFaultState;
  refusal: string | null;
}

/** How many faults the command shows unless it is asked for all of them. */
export const OWNER_FAULTS_SHOWN = 200;

/**
 * The stored list, newest first, for `npm run faults`: the newest `limit` rows, or every row with
 * "all", and how many are stored, read in one transaction.
 */
export function ownerFaultList(
  db: Db,
  limit: number | "all" = OWNER_FAULTS_SHOWN,
): Promise<{ rows: StoredFault[]; total: number }> {
  return systemRun(db, async (tx) => {
    const query = tx
      .select({
        storedAt: ownerFaults.storedAt,
        fault: ownerFaults.fault,
        about: ownerFaults.about,
        state: ownerFaults.state,
        refusal: ownerFaults.refusal,
      })
      .from(ownerFaults)
      .orderBy(desc(ownerFaults.storedAt), desc(ownerFaults.id));
    const rows = limit === "all" ? await query : await query.limit(limit);
    const [counted] = await tx.select({ total: count() }).from(ownerFaults);
    return { rows, total: counted?.total ?? rows.length };
  });
}

/**
 * One event's record as `npm run faults -- event <id>` prints it (docs/owner.md, "The command"):
 * its kind, when it was received, how many tries it had, its status and its stored reason
 * (`events.error`, made safe to store by safeErrorText when it was written). Nothing of its
 * payload is read. Undefined when no event has the id.
 */
export interface OwnerEventRecord {
  type: string;
  receivedAt: Date;
  attempts: number;
  status: string;
  error: string | null;
}

export async function eventForOwner(db: Db, id: string): Promise<OwnerEventRecord | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        type: events.type,
        receivedAt: events.receivedAt,
        attempts: events.attempts,
        status: events.status,
        error: events.error,
      })
      .from(events)
      .where(eq(events.id, id))
      .limit(1),
  );
  return row;
}
