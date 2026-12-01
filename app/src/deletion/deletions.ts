// A buyer's deletion (docs/deletion.md): one function that removes a pilot buyer and everything of
// theirs, as a small stored job. Owner-role code, built in src/app.ts and reached only from there:
// no tool, no model and nothing in src/agent/ can start or carry on a deletion. Where the customer
// id comes from (the signed-in session, and only that) is the page's rule.
//
// This file is among those allowed systemRun (test/architecture.test.ts): the deletion reads and
// writes across the buyer's tables as the owner, and its own table has no right for the run role.

import { eq } from "drizzle-orm";
import type { Outbox } from "../actions/outbox.js";
import type { PaymentsAdapter } from "../billing/payments.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { type DeletionStep, deletions } from "../db/schema/live.js";
import { customers } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import { standingOf } from "./closing.js";
import { closeDoor, hasPassRows } from "./door.js";

/** A step of the job a deletion may wait at. */
export type WaitingStep = Exclude<DeletionStep, "done">;

/** What `deleteBuyer` answers. */
export type DeletionAnswer =
  /** Every row of the buyer's is gone. */
  | { status: "deleted"; deletionId: string }
  /** The door is closed, and housekeeping finishes the job from the step it waits at. */
  | { status: "started"; deletionId: string; waitingOn: WaitingStep }
  /** The buyer has a row in a Buying Pass table: nothing was changed. */
  | { status: "refused"; reason: "has_pass_rows" }
  /** No such buyer, or one already deleted. */
  | { status: "not_found" };

/** What `check` answers, for the page before its button. Read only. */
export type DeletionCheck =
  | { allowed: true; plan: "free" | "plus" }
  | { allowed: false; reason: "has_pass_rows" | "not_found" };

export interface DeletionsDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  outbox: Outbox;
  /** The payment provider's adapter, or undefined when payments are off. */
  payments: PaymentsAdapter | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class Deletions {
  constructor(private readonly deps: DeletionsDeps) {}

  /**
   * Deletes one buyer. Closes the door, then carries the job as far as it goes in this call, so
   * for an ordinary buyer the answer is `deleted`. Called again for a buyer whose deletion is
   * under way, it carries that same job on and answers where it stands; it never starts a second.
   */
  async deleteBuyer(customerId: string): Promise<DeletionAnswer> {
    if (!UUID.test(customerId)) {
      return { status: "not_found" };
    }
    const door = await systemRun(this.deps.db, (tx) =>
      closeDoor(tx, { customerId, now: this.deps.clock.now(), vault: this.deps.vault }),
    );
    if (door.kind === "not_found") {
      return { status: "not_found" };
    }
    if (door.kind === "refused") {
      return { status: "refused", reason: "has_pass_rows" };
    }
    return this.carryOn(door.deletionId);
  }

  /**
   * Whether the page may offer the button, and the buyer's plan for its words. Changes nothing. A
   * buyer whose door is already closed is not found: they have no session to reach the page with.
   */
  async check(customerId: string): Promise<DeletionCheck> {
    if (!UUID.test(customerId)) {
      return { allowed: false, reason: "not_found" };
    }
    return systemRun(this.deps.db, async (tx) => {
      if ((await standingOf(tx, customerId)) !== "open") {
        return { allowed: false, reason: "not_found" };
      }
      if (await hasPassRows(tx, customerId)) {
        return { allowed: false, reason: "has_pass_rows" };
      }
      const [buyer] = await tx
        .select({ plan: customers.plan })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
      return buyer ? { allowed: true, plan: buyer.plan } : { allowed: false, reason: "not_found" };
    });
  }

  /**
   * Carries one deletion on from the step it stands at, as far as it goes now, and answers where
   * it stands. The steps after the door are added one at a time: for now the job waits where the
   * door left it.
   */
  private async carryOn(deletionId: string): Promise<DeletionAnswer> {
    const [row] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ step: deletions.step })
        .from(deletions)
        .where(eq(deletions.id, deletionId))
        .limit(1),
    );
    if (!row) {
      return { status: "not_found" };
    }
    return row.step === "done"
      ? { status: "deleted", deletionId }
      : { status: "started", deletionId, waitingOn: row.step };
  }
}
