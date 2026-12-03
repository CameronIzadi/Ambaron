import { and, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "./client.js";
import { lockCustomer } from "./queries.js";
import { events } from "./schema.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Access to one customer's data and nothing else.
 *
 * Each call to run() opens a short transaction as the role ambaron_app with app.customer_id
 * set. Row security in the database then limits every query to that customer, whatever the
 * query says. Code decides which customer a scope is for. The model never does.
 */
export interface Scope {
  readonly customerId: string;
  /** The run's hold on its event, when the scope was made with one. */
  readonly claim?: Claim | undefined;
  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/**
 * A run's hold on the event it is handling. A scope made with one takes the buyer's lock and
 * then renews the hold at the start of every transaction, and refuses to go on if the hold is
 * gone.
 */
export interface Claim {
  eventId: string;
  /** The attempt number the run was given when it claimed the event. */
  attempt: number;
  now(): Date;
}

/** Thrown when a run finds that another run has taken over its event. It must stop. */
export class ClaimLost extends Error {
  override readonly name = "ClaimLost";
}

export function customerScope(db: Db, customerId: string, claim?: Claim): Scope {
  if (!UUID.test(customerId)) {
    throw new Error("customerScope needs a customer id in UUID form");
  }
  return {
    customerId,
    claim,
    run: (fn) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local role ambaron_app`);
        await tx.execute(sql`select set_config('app.customer_id', ${customerId}, true)`);
        if (claim) {
          // The buyer's lock is held to the transaction's end, so a tool's own lockCustomer
          // takes it again at no cost.
          await renewClaimForBuyer(tx, customerId, claim);
        }
        return fn(tx);
      }),
  };
}

/**
 * Renews a run's hold on its event inside a transaction, or throws ClaimLost when the run no
 * longer has it. A run that went quiet for too long may have been replaced; then a second run
 * owns the event, and this one must not write another thing. Renewing the hold also keeps a
 * run that is still working from being replaced. Every scoped transaction with a claim does
 * this first; an owner-role write made for a run (the written quote's, the runner's settleTry)
 * does it too.
 *
 * It is the only way to renew a claim, and it takes the buyer's lock first: the buyer's lock,
 * then the event's row, the one order every transaction that takes both keeps. The deletion's
 * door takes the buyer's lock and then ends the buyer's events (src/deletion/door.ts); a writer
 * that renewed its event's row and then waited for the buyer's lock would wait on the door while
 * the door waited on it. The renewal alone is not exported, so no file can take the two in the
 * other order by calling it (test/architecture.test.ts holds that as well).
 */
export async function renewClaimForBuyer(tx: Tx, customerId: string, claim: Claim): Promise<void> {
  await lockCustomer(tx, customerId);
  await renewClaim(tx, claim);
}

/** The renewal itself. Never exported: renewClaimForBuyer is the one way in. */
async function renewClaim(tx: Tx, claim: Claim): Promise<void> {
  const held = await tx
    .update(events)
    .set({ claimedAt: claim.now() })
    .where(
      and(
        eq(events.id, claim.eventId),
        eq(events.attempts, claim.attempt),
        eq(events.status, "processing"),
      ),
    )
    .returning({ id: events.id });
  if (held.length === 0) {
    throw new ClaimLost("another run has taken over this event");
  }
}

/**
 * Access across customers, as the table owner. Row security does not apply here.
 *
 * Use it only where the customer is not known yet or the job spans customers: the event
 * router, the approval-link lookup, the outbox's sweeps for unfinished work, the runner's
 * claim of an event, the housekeeping sweeps of timers (src/timers/sweep.ts) and of stored
 * cars (src/listings/sweep.ts), the scheduled check of searches (src/searches/check.ts), the
 * ledger of what listings calls cost
 * (src/listings/calls.ts), the buyer's switch for unasked texts (src/alerts/store.ts), whose
 * column the run role cannot write, the website's account service, and the development pages for
 * reading conversations. Never pass it to a tool. test/architecture.test.ts holds the list of files
 * that may use it, and fails when another file does.
 */
export function systemRun<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}
