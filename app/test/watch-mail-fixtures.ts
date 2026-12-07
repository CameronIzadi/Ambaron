// Customers of the free watch by email, for its tests (docs/alerts.md, "Alerts by email"): a web
// account with a proved address and no phone, its customer, a search and stored cars, written as
// the owner the way the website and the check write them. Every address is on an .example or .test
// name, and every car is made up.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { actions, customers, type listings, searches, webAccounts } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { cleanListing } from "../src/listings/desk.js";
import { storeListings } from "../src/listings/store.js";
import type { CleanListing } from "../src/listings/types.js";
import { visorRow } from "./listing-fixtures.js";

/** A car as the desk cleans it from a Visor row with these fields. */
export function cleanCar(over: Record<string, unknown> = {}, now = new Date()): CleanListing {
  const car = cleanListing(visorRow(over), {
    provider: "visor",
    now,
    photosMinForReal: 4,
  });
  if (!car) {
    throw new Error("the fixture did not clean");
  }
  return car;
}

/** A customer made from the website alone: a proved address, no phone, no conversation. */
export async function webCustomer(
  db: Db,
  email = `buyer-${randomUUID().slice(0, 8)}@example.test`,
): Promise<{ customerId: string; email: string }> {
  return systemRun(db, async (tx) => {
    const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
    if (!customer) {
      throw new Error("no customer");
    }
    await tx.insert(webAccounts).values({
      provedEmail: email,
      provedEmailKey: email.toLowerCase(),
      emailProvedAt: new Date(),
      customerId: customer.id,
    });
    return { customerId: customer.id, email };
  });
}

/** An active search of the customer's, at a ZIP code, as the website saves one. */
export async function activeSearch(
  db: Db,
  customerId: string,
  over: Partial<typeof searches.$inferInsert> = {},
): Promise<string> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .insert(searches)
      .values({
        customerId,
        makes: ["Honda"],
        postalCode: "33101",
        status: "active",
        ...over,
      })
      .returning({ id: searches.id }),
  );
  if (!row) {
    throw new Error("no search");
  }
  return row.id;
}

/** Stores these cars in the customer's search, as a check stores what it found. */
export async function storedCars(
  db: Db,
  customerId: string,
  searchId: string,
  cars: readonly CleanListing[],
  now: Date,
): Promise<(typeof listings.$inferSelect)[]> {
  return systemRun(db, (tx) => storeListings(tx, customerId, searchId, cars, now, "check"));
}

/** A mail.send of the customer's that showed these cars, as the outbox records one. */
export async function mailAction(
  db: Db,
  customerId: string,
  payload: Record<string, unknown>,
  status: "approved" | "sent" = "sent",
): Promise<string> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .insert(actions)
      .values({
        customerId,
        kind: "mail.send",
        idempotencyKey: `test-mail-${randomUUID()}`,
        payload,
        status,
        policyReason: "for a test",
      })
      .returning({ id: actions.id }),
  );
  if (!row) {
    throw new Error("no action");
  }
  return row.id;
}

/** The customer's row: the switches and the last sign of reading email. */
export async function customerRow(db: Db, customerId: string) {
  const [row] = await systemRun(db, (tx) =>
    tx.select().from(customers).where(eq(customers.id, customerId)),
  );
  return row;
}

/** A search's row. */
export async function searchRow(db: Db, searchId: string) {
  const [row] = await systemRun(db, (tx) =>
    tx.select().from(searches).where(eq(searches.id, searchId)),
  );
  return row;
}
