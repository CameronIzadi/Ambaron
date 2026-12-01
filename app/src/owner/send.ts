// The sender of the owner's faults (docs/owner.md), one step of housekeeping, as the owner role.
//
// Each fault is emailed once for its name and its id, and never again because the first send's
// outcome is not known: a row is claimed in its own transaction, the one request is made after
// that commits, and the outcome is recorded after. A crash between the two leaves the row
// "sending", and the next pass makes it "unknown". Nothing here tries anything again: each failure
// is recorded for its cause. At most one email a pass, so our own pace is never the reason for the
// provider's throttle (the sandbox allows one message a second, and housekeeping runs once a
// minute). Every log line is fixed words with at most the fault's name or our word for a refusal.
//
// This file is among those allowed systemRun (test/architecture.test.ts): it claims and settles
// faults, across every fault, and the run role has no right on the table.

import { and, asc, eq, lt, sql } from "drizzle-orm";
import { DefiniteFailure } from "../channels/types.js";
import type { Db } from "../db/client.js";
import { ownerFaults } from "../db/schema/live.js";
import { systemRun } from "../db/scope.js";
import { isOwnerFault } from "./faults.js";
import {
  type OwnerMail,
  type OwnerMailRefusal,
  OwnerMailRefused,
  ownerFaultEmail,
} from "./mail.js";
import { tellOwner } from "./tell.js";

/**
 * A claim older than this is a send a crash cut off. The one request has a time limit of ten
 * seconds, so a live send never comes near it.
 */
const STALE_CLAIM = "5 minutes";

export interface OwnerFaultPassDeps {
  db: Db;
  /** The mail provider, or undefined when OWNER_ALERTS is off: then the stored list is all. */
  mail: OwnerMail | undefined;
  /** Where the pass's fixed lines go. The console unless a test says otherwise. */
  log?: (line: string) => void;
}

export interface OwnerFaultPass {
  /** Claims a crash cut off, made unknown. */
  cutOff: number;
  /** Faults put on the list with no email, because no mail provider is set. */
  listed: number;
  sent: number;
  refused: number;
  unknown: number;
}

/** A name as it may be logged: one on the list, or a fixed word. */
function named(fault: string): string {
  return isOwnerFault(fault) ? fault : "a name not on the list";
}

/** One pass: the claims a crash cut off, then the list alone or at most one email. */
export async function sendOwnerFaults(deps: OwnerFaultPassDeps): Promise<OwnerFaultPass> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const done: OwnerFaultPass = { cutOff: 0, listed: 0, sent: 0, refused: 0, unknown: 0 };
  const cut = await systemRun(deps.db, (tx) =>
    tx
      .update(ownerFaults)
      .set({ state: "unknown", settledAt: sql`now()` })
      .where(
        and(
          eq(ownerFaults.state, "sending"),
          lt(ownerFaults.claimedAt, sql`now() - ${STALE_CLAIM}::interval`),
        ),
      )
      .returning({ fault: ownerFaults.fault }),
  );
  for (const row of cut) {
    log(
      `owner: an alert email was cut off mid-send, so it is not known whether it went out, and it is not sent again (${named(row.fault)})`,
    );
  }
  done.cutOff = cut.length;

  if (!deps.mail) {
    // So that a provider set later does not email old faults.
    const listed = await systemRun(deps.db, (tx) =>
      tx
        .update(ownerFaults)
        .set({ state: "listed", settledAt: sql`now()` })
        .where(eq(ownerFaults.state, "stored"))
        .returning({ fault: ownerFaults.fault }),
    );
    for (const row of listed) {
      log(
        `owner: a fault is in the stored list, and no email is sent because OWNER_ALERTS is off (${named(row.fault)})`,
      );
    }
    done.listed = listed.length;
    return done;
  }

  // The oldest stored fault, claimed in its own transaction. SKIP LOCKED and the state in the
  // update's own condition keep a second server's pass from claiming the same row.
  const claimed = await systemRun(deps.db, async (tx) => {
    const [next] = await tx
      .select({ id: ownerFaults.id, fault: ownerFaults.fault, about: ownerFaults.about })
      .from(ownerFaults)
      .where(eq(ownerFaults.state, "stored"))
      .orderBy(asc(ownerFaults.storedAt), asc(ownerFaults.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!next) {
      return undefined;
    }
    if (!isOwnerFault(next.fault) || next.fault === "owner_alerts_refused") {
      // A name a later version took off the list has no email to build, and the refused alert's
      // own fault is never emailed: both are listed only.
      await tx
        .update(ownerFaults)
        .set({ state: "listed", settledAt: sql`now()` })
        .where(and(eq(ownerFaults.id, next.id), eq(ownerFaults.state, "stored")));
      return undefined;
    }
    const [row] = await tx
      .update(ownerFaults)
      .set({ state: "sending", claimedAt: sql`now()` })
      .where(and(eq(ownerFaults.id, next.id), eq(ownerFaults.state, "stored")))
      .returning({ id: ownerFaults.id });
    return row ? { id: row.id, fault: next.fault, about: next.about } : undefined;
  });
  if (!claimed) {
    return done;
  }

  let outcome: { kind: "sent" } | { kind: "refused"; word: OwnerMailRefusal } | { kind: "unknown" };
  try {
    await deps.mail.send(ownerFaultEmail(claimed.fault, claimed.about));
    outcome = { kind: "sent" };
  } catch (error) {
    // Neither the provider's words nor the runtime's are kept or logged: only our word.
    outcome =
      error instanceof OwnerMailRefused
        ? { kind: "refused", word: error.reason }
        : error instanceof DefiniteFailure
          ? { kind: "refused", word: "refused" }
          : { kind: "unknown" };
  }

  await systemRun(deps.db, async (tx) => {
    const settled = and(eq(ownerFaults.id, claimed.id), eq(ownerFaults.state, "sending"));
    if (outcome.kind === "sent") {
      await tx.update(ownerFaults).set({ state: "sent", settledAt: sql`now()` }).where(settled);
      return;
    }
    if (outcome.kind === "refused") {
      const [row] = await tx
        .update(ownerFaults)
        .set({ state: "refused", refusal: outcome.word, settledAt: sql`now()` })
        .where(settled)
        .returning({ id: ownerFaults.id });
      if (row) {
        // In the same transaction: the refusal and the fault that says so are stored together.
        await tellOwner(tx, { fault: "owner_alerts_refused", about: row.id });
      }
      return;
    }
    await tx.update(ownerFaults).set({ state: "unknown", settledAt: sql`now()` }).where(settled);
  });
  if (outcome.kind === "sent") {
    done.sent = 1;
  } else if (outcome.kind === "refused") {
    done.refused = 1;
    log(
      `owner: the mail provider refused an alert email (${outcome.word}), so faults are in the stored list until it is fixed`,
    );
  } else {
    done.unknown = 1;
    log(
      `owner: it is not known whether an alert email went out, and it is not sent again (${claimed.fault})`,
    );
  }
  return done;
}
