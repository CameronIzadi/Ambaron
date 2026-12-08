// The last step of a buyer's deletion (docs/deletion.md, "The rows"): one owner transaction that
// removes every row of the buyer's, children first, in the order declared once below, and what
// holds something of theirs without their id. test/deletion-coverage.test.ts asks the database
// itself for every table with a customer id and every foreign key to customers, and fails on one
// that is in neither this list nor the Buying Pass's ten: a new table cannot hide.

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { removeAccountRows } from "../account/service.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { deletions, pictureUploads } from "../db/schema/live.js";
import {
  actions,
  customerCards,
  customerIdentities,
  customers,
  events,
  turnedAway,
} from "../db/schema.js";
// Step 4: a repair job whose money is not settled holds the rows as it holds the door.
import { hasOpenJob } from "../repair-jobs/open.js";
import { hasPassRows } from "./door.js";

/** One table of the buyer's, how its rows are found, and what is done with them. */
export interface DeletionEntry {
  readonly table: string;
  /** The column that names the buyer. */
  readonly found: "customer_id" | "id";
  /**
   * "delete" removes the rows. "unlink" keeps them and sets these columns to null, so what is kept
   * says nothing of a person.
   */
  readonly does: "delete" | { readonly unlink: readonly string[] };
  /** The account service removes these, the one file that may reach them (AGENTS.md, rule 13). */
  readonly byAccount?: true;
}

/**
 * Every table that holds a buyer's id, children before the tables they point at, as the foreign
 * keys need. pass_asks is not here: it goes with the customers row, by its cascade.
 */
export const DELETION_ORDER: readonly DeletionEntry[] = [
  { table: "approvals", found: "customer_id", does: "delete" },
  { table: "run_steps", found: "customer_id", does: "delete" },
  // Kept, with both ids taken off: the day's spending the listings budget counts stays whole and
  // says nothing of a person.
  { table: "listing_calls", found: "customer_id", does: { unlink: ["customer_id", "search_id"] } },
  { table: "listings", found: "customer_id", does: "delete" },
  // In one statement: a replaced search points at another, and the key is checked at its end.
  { table: "searches", found: "customer_id", does: "delete" },
  // Step 4: owner alerts. The alerts about the saved vehicles (docs/owner-alerts.md), before the
  // vehicles they point at, and the customer's choices for them. None names anything but the buyer.
  { table: "vehicle_recall_campaigns", found: "customer_id", does: "delete" },
  { table: "vehicle_watch", found: "customer_id", does: "delete" },
  { table: "vehicle_renewals", found: "customer_id", does: "delete" },
  { table: "vehicle_alert_prefs", found: "customer_id", does: "delete" },
  // Step 4: owner agent. The vehicles the owner chose for their plan to cover, before the
  // vehicles; the owner's own estimates and the savings counted, before the shop searches they
  // name (docs/owner-agent.md). None names anything but the buyer.
  { table: "covered_cars", found: "customer_id", does: "delete" },
  { table: "shop_estimates", found: "customer_id", does: "delete" },
  { table: "owner_savings", found: "customer_id", does: "delete" },
  // The cars the household keeps (docs/vehicles.md), which name nothing but the buyer.
  { table: "household_cars", found: "customer_id", does: "delete" },
  // Step 4: a repair job's call outcomes, then its jobs (docs/repair-job.md). The door refuses
  // while a job's money is not settled, so what goes here owes nothing.
  { table: "repair_job_outcomes", found: "customer_id", does: "delete" },
  { table: "repair_jobs", found: "customer_id", does: "delete" },
  // Step 4: the customer's searches for repair shops, the questions that asked to approve calls
  // and the calls (docs/shops.md). Before actions, which the questions and calls point at. The
  // shared shop list keeps the shops and what calls came to, which names no customer.
  { table: "shop_calls", found: "customer_id", does: "delete" },
  { table: "shop_call_asks", found: "customer_id", does: "delete" },
  { table: "shop_searches", found: "customer_id", does: "delete" },
  // The voice engine's calls (docs/voice.md). A call to a dealer names a pass's thread, whose
  // buyer the door refuses; a call to a shop names nothing but the buyer. The buyer's YES that a
  // call waited for (reach_asks) cascades with it.
  { table: "voice_calls", found: "customer_id", does: "delete" },
  { table: "actions", found: "customer_id", does: "delete" },
  { table: "runs", found: "customer_id", does: "delete" },
  { table: "events", found: "customer_id", does: "delete" },
  { table: "messages", found: "customer_id", does: "delete" },
  { table: "conversations", found: "customer_id", does: "delete" },
  { table: "timers", found: "customer_id", does: "delete" },
  { table: "tasks", found: "customer_id", does: "delete" },
  { table: "observations", found: "customer_id", does: "delete" },
  { table: "customer_cards", found: "customer_id", does: "delete" },
  { table: "customer_identities", found: "customer_id", does: "delete" },
  { table: "billing_accounts", found: "customer_id", does: "delete" },
  { table: "signin_links", found: "customer_id", does: "delete", byAccount: true },
  // The sessions a texted link started, which name the customer. A session "Continue with
  // Google" or a mailed code started names the account and no customer: it goes with the account
  // below, by the foreign key's cascade.
  { table: "web_sessions", found: "customer_id", does: "delete", byAccount: true },
  // The buyer's account on the website (Google's or a mailed code's), with its Google side and the
  // address a code proved on it, both of which are on this one row. After web_sessions, whose
  // google_account_id points at it. Its unused codes (signups, which cascade too) go first, and the
  // question on the phone of any other account asked of this customer (asked_customer_id) is taken
  // off that account, which stays (removeAccountRows).
  { table: "google_accounts", found: "customer_id", does: "delete", byAccount: true },
  { table: "customers", found: "id", does: "delete" },
];

export type RowsAnswer = "done" | "pass_rows";

/**
 * Removes the buyer's rows and marks the deletion done, in the caller's owner transaction, or
 * changes nothing when a Buying Pass row has appeared (it cannot with the door closed; then the
 * hour's fault tells the owner). The buyer's lock comes first and the row lock after, as at the
 * door. A writer that was waiting on the customers row fails on its foreign key once this commits:
 * every child insert needs the parent.
 */
export async function deleteRows(
  tx: Tx,
  input: { customerId: string; deletionId: string; now: Date },
): Promise<RowsAnswer> {
  const { customerId } = input;
  await lockCustomer(tx, customerId);
  await tx
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.id, customerId))
    .for("update");
  if (await hasPassRows(tx, customerId)) {
    return "pass_rows";
  }
  // Step 4: a job paid after the door closed (its checkout was still open) is not deleted: the
  // deletion waits, and its hour's fault tells the owner (docs/repair-job.md, "Deletion").
  if (await hasOpenJob(tx, customerId)) {
    return "pass_rows";
  }
  // What holds something of the buyer's without their id is found from these first.
  const phones = (
    await tx
      .select({ value: customerIdentities.value })
      .from(customerIdentities)
      .where(
        and(eq(customerIdentities.customerId, customerId), eq(customerIdentities.kind, "phone")),
      )
  ).map((row) => row.value);
  const [card] = await tx
    .select({ data: customerCards.data })
    .from(customerCards)
    .where(eq(customerCards.customerId, customerId))
    .limit(1);
  const email = typeof card?.data.email === "string" ? card.data.email : undefined;

  // The pictures uploaded to the texting provider for the buyer's texts name the text's action and
  // no buyer, so they outlive these rows and are still deleted at the provider: made due now, they
  // go at housekeeping's next pass (docs/listings.md, "Photos sent as bytes").
  await tx
    .update(pictureUploads)
    .set({ dueAt: input.now })
    .where(
      and(
        isNull(pictureUploads.claimedAt),
        inArray(
          pictureUploads.actionId,
          tx.select({ id: actions.id }).from(actions).where(eq(actions.customerId, customerId)),
        ),
      ),
    );
  let accountDone = false;
  for (const entry of DELETION_ORDER) {
    if (entry.byAccount) {
      if (!accountDone) {
        // Their links, sessions and account, every sign-up with the email on their card, and every
        // code mailed to their account's or their card's address (email_codes, found by address).
        await removeAccountRows(tx, { customerId, email });
        accountDone = true;
      }
      continue;
    }
    const where = sql`${sql.identifier(entry.found)} = ${customerId}::uuid`;
    if (entry.does === "delete") {
      await tx.execute(sql`delete from ${sql.identifier(entry.table)} where ${where}`);
    } else {
      const set = sql.join(
        entry.does.unlink.map((column) => sql`${sql.identifier(column)} = null`),
        sql`, `,
      );
      await tx.execute(sql`update ${sql.identifier(entry.table)} set ${set} where ${where}`);
    }
  }
  // The number's own row, kept when it texted after the door (it was turned away as nobody's).
  if (phones.length > 0) {
    await tx.delete(turnedAway).where(inArray(turnedAway.phone, phones));
  }
  // An event stored as dropped with no customer, from before the router left none, naming them.
  await tx
    .delete(events)
    .where(and(isNull(events.customerId), sql`${events.payload}->>'customerId' = ${customerId}`));
  await tx
    .update(deletions)
    .set({ step: "done", doneAt: input.now, customerId: null, waitingReason: null })
    .where(and(eq(deletions.id, input.deletionId), eq(deletions.step, "rows")));
  return "done";
}
