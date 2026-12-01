// What the tests of a buyer's deletion share (docs/deletion.md): an app with the stand-in
// providers, a buyer who texted, the buyer's provider customer at the stand-in payment provider, and
// reads of what the deletion stored. Every number and address here is invented. Nothing reaches
// the network.

import { eq } from "drizzle-orm";
import type { Script } from "../src/agent/models/scripted.js";
import type { FakePayments } from "../src/billing/payments.js";
import type { Database } from "../src/db/client.js";
import { deletions } from "../src/db/schema/live.js";
import { customers } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { type Harness, harness, newPhone, replyOnce } from "./helpers.js";

/** An app whose model answers each text once, with the stand-in providers. */
export function deletionApp(
  database: Database,
  options: { script?: Script; queueMode?: "immediate" | "manual"; signUpRequired?: boolean } = {},
): Harness {
  return harness(database, {
    script: options.script ?? replyOnce("Hello."),
    ...(options.queueMode ? { queueMode: options.queueMode } : {}),
    ...(options.signUpRequired ? { signUpRequired: true } : {}),
  });
}

export interface Buyer {
  phone: string;
  customerId: string;
  scope: Scope;
}

/** A buyer who has texted once and been answered. */
export async function textedBuyer(h: Harness, body = "hi"): Promise<Buyer> {
  const phone = newPhone();
  await h.text(phone, body);
  await h.ambaron.inlineQueue?.drain();
  const scope = await h.scopeFor(phone);
  return { phone, customerId: scope.customerId, scope };
}

export function payments(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

/** The buyer's provider customer, made and bound as it is before any checkout link. */
export function bindProviderCustomer(h: Harness, buyer: Buyer): Promise<string> {
  return h.ambaron.billing.providerCustomerFor(buyer.customerId);
}

/**
 * Holds the job at the provider step: the buyer has a provider customer, and the stand-in cannot
 * be read, so the step waits and nothing after it runs.
 */
export async function holdAtProvider(h: Harness, buyer: Buyer): Promise<string> {
  const cus = await bindProviderCustomer(h, buyer);
  payments(h).failing = true;
  return cus;
}

/** The deletion rows, as the owner reads them. */
export function deletionRows(h: Harness) {
  return systemRun(h.ambaron.db, (tx) => tx.select().from(deletions));
}

/** One deletion, as the owner reads it. */
export async function deletionRow(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(deletions).where(eq(deletions.id, id)),
  );
  return row;
}

/** The buyer's customers row, as the owner reads it, or undefined once it is gone. */
export async function customerRow(h: Harness, customerId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(customers).where(eq(customers.id, customerId)),
  );
  return row;
}

/** The plain rows of a query, whichever driver ran it. */
export function rowsOf<Row>(result: unknown): Row[] {
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Row[];
}
