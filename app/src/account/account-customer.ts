// An account's own customer (docs/account.md, "Every account has a customer"). "Continue with
// Google" and a mailed code make the account and its customer in one owner transaction, so a free
// account can keep a search and a car and delete them, with no phone at all. Such a customer has no
// phone identity and no conversation until a phone's own YES ties one (src/account/google-connect.ts).
//
// Everything here runs in the caller's owner transaction (src/account/service.ts or
// src/account/google-connect.ts) and names the customer itself: row security does not apply to the
// owner. hasPhone alone also reads correctly in the customer's own scope, where row security shows
// only their rows. Nothing here reaches google_accounts, web_sessions or signin_links; the callers do.

import { and, eq, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { customerCards, customerIdentities, customers } from "../db/schema.js";

/**
 * Makes the customer an account opens, in the caller's transaction: a customers row on Free and
 * its card with the account's address, marked unverified as every sign-up's address is (the
 * account page works out "Verified" from the account itself, docs/account.md, rule 48). No phone
 * identity and no conversation: nothing can be texted to it.
 */
export async function makeAccountCustomer(
  tx: Tx,
  input: { email: string; now: Date },
): Promise<string> {
  const [customer] = await tx
    .insert(customers)
    .values({ createdAt: input.now })
    .returning({ id: customers.id });
  if (!customer) {
    throw new Error("could not create the account's customer");
  }
  await tx.insert(customerCards).values({
    customerId: customer.id,
    data: { email: input.email, email_verified: false },
  });
  return customer.id;
}

/** Whether the customer has a phone number: the one way Ambaron can text them. */
export async function hasPhone(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: customerIdentities.id })
    .from(customerIdentities)
    .where(and(eq(customerIdentities.customerId, customerId), eq(customerIdentities.kind, "phone")))
    .limit(1);
  return row !== undefined;
}

/**
 * The tables of this customer's that hold a row, asked of the database's own catalogue: every
 * table with a customer_id column, so a table added later is seen here without a list to keep.
 * customers itself is not among them.
 */
export async function tablesHolding(tx: Tx, customerId: string): Promise<Set<string>> {
  const result = await tx.execute(sql`
    select c.table_name as name from information_schema.columns c
      join information_schema.tables t
        on t.table_schema = c.table_schema and t.table_name = c.table_name
     where c.table_schema = 'public' and c.column_name = 'customer_id'
       and t.table_type = 'BASE TABLE'
     order by c.table_name`);
  const names = rowsOf<{ name: string }>(result).map((row) => row.name);
  if (names.length === 0) {
    return new Set();
  }
  const probes: SQL[] = names.map(
    (name) =>
      sql`select ${name}::text as name where exists (select 1 from ${sql.identifier(name)} where customer_id = ${customerId}::uuid)`,
  );
  const held = await tx.execute(sql.join(probes, sql` union all `));
  return new Set(rowsOf<{ name: string }>(held).map((row) => row.name));
}

/** What a bare customer may hold: its card, and the account that opens it. */
const BARE = new Set(["customer_cards", "google_accounts"]);

/**
 * Whether an account's customer holds nothing yet: no phone, no search, no car, no plan or payment,
 * no message, no deletion; only its card and the account itself. Connect Google and the account
 * page's Verify may give such an account to the buyer who proves it, and remove the bare customer
 * (removeBareCustomer); an account whose customer holds anything is another person's Ambaron
 * account, and is never given away. A closing customer is never bare.
 */
export async function isBare(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ plan: customers.plan, closingAt: customers.closingAt })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!row || row.closingAt !== null || row.plan !== "free") {
    return false;
  }
  for (const table of await tablesHolding(tx, customerId)) {
    if (!BARE.has(table)) {
      return false;
    }
  }
  return true;
}

/**
 * Removes a bare customer (isBare), once nothing points at it any more: its card, then its row.
 * The caller has moved or removed the account that opened it.
 */
export async function removeBareCustomer(tx: Tx, customerId: string): Promise<void> {
  await tx.delete(customerCards).where(eq(customerCards.customerId, customerId));
  await tx.delete(customers).where(eq(customers.id, customerId));
}

/** The rows of a raw query, from either database driver's answer. */
function rowsOf<Row>(result: unknown): Row[] {
  if (Array.isArray(result)) {
    return result as Row[];
  }
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Row[]) : [];
}
