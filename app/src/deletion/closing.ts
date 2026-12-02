// Whether a buyer's account is closing: the one question the other parts ask of a deletion
// (docs/deletion.md, "The door"). Everything here reads and nothing writes. It takes the caller's
// own transaction, so each part asks inside the step it decides in: the router under the buyer's
// arrival lock, the outbox in the step that claims an action, the account service and billing
// under the buyer's lock.

import { and, eq, ne, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { deletions } from "../db/schema/live.js";
import { customers } from "../db/schema.js";

/**
 * Why an approved action of a closing buyer's was ended unsent: at the door, or when its turn
 * came to be sent (docs/deletion.md, rule 3). Fixed words, stored as the action's error. It
 * raises no notice.
 */
export const CLOSING_NOT_SENT = "the buyer's account was being deleted, so it was not sent";

/**
 * Why an unfinished event of a closing buyer's was ended unrun at the door. Fixed words, stored as
 * the event's error. A run that held it loses its claim at its next transaction (src/db/scope.ts),
 * and no give-up apology is written: only the runner's own give-up writes one.
 */
export const CLOSING_NOT_RUN = "the buyer's account was being deleted, so it was not run";

/**
 * Where a customer stands: "open", "closing" (their deletion has closed the door), or "gone" (no
 * such row, which is also what a buyer whose rows were deleted is).
 */
export type Standing = "open" | "closing" | "gone";

/**
 * The customer's standing, read in the caller's transaction. With `keyShare`, the row is read FOR
 * KEY SHARE: a transaction that holds it FOR UPDATE (the deletion's door and its last step) is
 * waited for, and the row is then read as that transaction left it. The router reads it so, under
 * the buyer's arrival lock, before it stores an event: so no event is stored for a buyer whose
 * door closed while the event was on its way. FOR KEY SHARE waits on nothing an ordinary update of
 * the row takes, and the foreign key of the event's insert takes the same lock anyway.
 */
export async function standingOf(
  tx: Tx,
  customerId: string,
  options: { keyShare?: boolean } = {},
): Promise<Standing> {
  const query = tx
    .select({ closingAt: customers.closingAt })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  const [row] = await (options.keyShare ? query.for("key share") : query);
  return !row ? "gone" : row.closingAt ? "closing" : "open";
}

/** Whether the customer's account is closing. A customer who is gone is not. */
export async function isClosing(tx: Tx, customerId: string): Promise<boolean> {
  return (await standingOf(tx, customerId)) === "closing";
}

/**
 * A condition on a query that does not join customers: the customer this column names is not
 * closing. Read as the owner role, where row security does not apply.
 */
export function notClosing(customerIdColumn: AnyPgColumn): SQL {
  return sql`not exists (select 1 from ${customers} where ${customers.id} = ${customerIdColumn} and ${customers.closingAt} is not null)`;
}

/** The key of a deletion's one last text: made from the deletion's id, so it is recorded once. */
export function lastTextKey(deletionId: string): string {
  return idempotencyKey("deletion-last-text", deletionId);
}

/**
 * The key of the one text the outbox may still send for this buyer: their unfinished deletion's
 * last text, or undefined when they have none. Read as the owner role (the run role has no right
 * on deletions), in a transaction of the caller's own.
 */
export async function closingTextKey(tx: Tx, customerId: string): Promise<string | undefined> {
  const [open] = await tx
    .select({ id: deletions.id })
    .from(deletions)
    .where(and(eq(deletions.customerId, customerId), ne(deletions.step, "done")))
    .limit(1);
  return open ? lastTextKey(open.id) : undefined;
}
