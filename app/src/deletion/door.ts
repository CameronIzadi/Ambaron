// The first step of a buyer's deletion (docs/deletion.md, "The door"): one owner transaction that
// either refuses and changes nothing, or marks the buyer as closing, stores the deletion, and ends
// everything of theirs that could still run or be sent. From its commit, every other part treats
// the buyer as gone (src/deletion/closing.ts says how each asks).

import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { endEverySession } from "../account/service.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { type DeletionStep, deletions } from "../db/schema/live.js";
import { actions, approvals, customerIdentities, customers, events } from "../db/schema.js";
// Step 4: a repair job whose money is not settled holds the door (docs/repair-job.md).
import { hasOpenJob } from "../repair-jobs/open.js";
import type { Vault } from "../secrets/vault.js";
import { CLOSING_NOT_RUN, CLOSING_NOT_SENT } from "./closing.js";

/**
 * The Buying Pass's older tables, by name, and no other. They hang off customers with no cascade,
 * and a stored quote refuses a delete by every role, so a buyer with a row in any of them is
 * refused here and nothing is changed. A pilot buyer has none; the Buying Pass stream lifts this
 * before a pass is sold. pass_asks is not among them: it goes with the buyer's customers row, by
 * its cascade.
 */
export const PASS_TABLES = [
  "passes",
  "dealer_threads",
  "dealer_emails",
  "dealer_quotes",
  "dealer_quote_lines",
  "pass_dealers",
  "dealer_send_receipts",
  "dealer_future_questions",
  "dealer_optins",
  "dealer_suppression_sources",
  // Texts to a dealer (docs/reaching.md): each names a pass's thread.
  "dealer_text_lines",
  "dealer_texts",
] as const;

/** The purpose the vault's keyed hash of a deleted buyer's number is made for, and no other. */
export const DELETED_NUMBER_PURPOSE = "ambaron deleted number";

/** Whether the buyer has a row in any of the Buying Pass's older tables. */
export async function hasPassRows(tx: Tx, customerId: string): Promise<boolean> {
  const checks = PASS_TABLES.map(
    (table) =>
      sql`exists (select 1 from ${sql.identifier(table)} where customer_id = ${customerId}::uuid)`,
  );
  const result: unknown = await tx.execute(sql`select (${sql.join(checks, sql` or `)}) as found`);
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
    found: boolean;
  }[];
  return rows[0]?.found === true;
}

export type DoorAnswer =
  | { kind: "closed"; deletionId: string; step: DeletionStep }
  | { kind: "refused"; reason: "has_pass_rows" | "has_repair_job" }
  | { kind: "not_found" };

/**
 * Closes the door, in the caller's owner transaction. The buyer's lock comes first, then the
 * customer's row FOR UPDATE, then the rows of the buyer's unfinished events. The buyer's lock has
 * to come first: the door must hold the buyer before it can know which events to end, while new
 * ones can still be claimed. Every other transaction that takes the buyer's lock and an event's
 * row takes them in the same order: a scoped transaction with a run's claim takes the buyer's lock
 * before it renews the claim (src/db/scope.ts), and so does every owner-role write that renews one
 * (the runner's settleTry among them; test/architecture.test.ts holds each call). So the door
 * waits on nobody who waits on it. A buyer whose door is already closed is answered with their
 * deletion: a second request carries the same job on.
 */
export async function closeDoor(
  tx: Tx,
  input: { customerId: string; now: Date; vault: Vault },
): Promise<DoorAnswer> {
  const { customerId, now } = input;
  await lockCustomer(tx, customerId);
  const [buyer] = await tx
    .select({ closingAt: customers.closingAt })
    .from(customers)
    .where(eq(customers.id, customerId))
    .for("update");
  if (!buyer) {
    return { kind: "not_found" };
  }
  if (buyer.closingAt) {
    const [open] = await tx
      .select({ id: deletions.id, step: deletions.step })
      .from(deletions)
      .where(and(eq(deletions.customerId, customerId), sql`${deletions.step} <> 'done'`))
      .limit(1);
    if (open) {
      return { kind: "closed", deletionId: open.id, step: open.step };
    }
  }
  if (await hasPassRows(tx, customerId)) {
    return { kind: "refused", reason: "has_pass_rows" };
  }
  // Step 4: the refund a running or ended repair job owes is recorded only on its rows.
  if (await hasOpenJob(tx, customerId)) {
    return { kind: "refused", reason: "has_repair_job" };
  }
  await tx.update(customers).set({ closingAt: now }).where(eq(customers.id, customerId));
  const [phone] = await tx
    .select({ value: customerIdentities.value })
    .from(customerIdentities)
    .where(and(eq(customerIdentities.customerId, customerId), eq(customerIdentities.kind, "phone")))
    .limit(1);
  const [deletion] = await tx
    .insert(deletions)
    .values({
      customerId,
      requestedAt: now,
      phoneHash: phone ? input.vault.keyedHash(DELETED_NUMBER_PURPOSE, phone.value) : null,
    })
    .returning({ id: deletions.id, step: deletions.step });
  if (!deletion) {
    throw new Error("could not store the deletion");
  }
  // The website: every session ended and every sign-in link gone (docs/account.md).
  await endEverySession(tx, customerId, now);
  // Every unfinished event, ended as the runner's own claim reads it: a run that holds one finds
  // its claim gone at its next transaction and writes nothing more (src/db/scope.ts). Dropped
  // here, not by the runner's give-up, so no apology is written; and neither requeueStale nor the
  // pool's poll reads a dropped event.
  await tx
    .update(events)
    .set({ status: "dropped", error: CLOSING_NOT_RUN, processedAt: now })
    .where(
      and(
        eq(events.customerId, customerId),
        inArray(events.status, ["received", "failed", "processing"]),
      ),
    );
  // Every approved action not yet being sent, ended unsent with no notice. One being sent is left
  // to its own outcome.
  await tx
    .update(actions)
    .set({ status: "failed", error: CLOSING_NOT_SENT, updatedAt: now })
    .where(and(eq(actions.customerId, customerId), eq(actions.status, "approved")));
  // Every approval link that could still be used.
  await tx
    .update(approvals)
    .set({ expiresAt: now })
    .where(
      and(
        eq(approvals.customerId, customerId),
        isNull(approvals.usedAt),
        gt(approvals.expiresAt, now),
      ),
    );
  return { kind: "closed", deletionId: deletion.id, step: deletion.step };
}
