// Work chosen before a buyer's door closed that reaches the buyer's lock after it (docs/deletion.md,
// "The door"): where code already reads the buyer again under that lock, it finds the door closed
// and writes nothing. Each test has a database of its own: the check and the timer pass look across
// customers.

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/client.js";
import {
  conversations,
  customerIdentities,
  customers,
  events,
  listings,
  searches,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { deletionApp, holdAtProvider, payments, textedBuyer } from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";
import { checkFor, fakeListings, PAST_OVERLAP_MINUTES, runningSearch } from "./search-helpers.js";

let database: TestDatabase;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

/** The timer pass's planning of one quiet buyer, as the pass calls it under the buyer's lock. */
function planIdle(h: Harness, customerId: string): Promise<number> {
  const sweep = h.ambaron.timerSweep as unknown as {
    planIdle(
      tx: Tx,
      buyer: { customerId: string; timezone: string; unaskedOffAt: Date | null },
      now: Date,
      idle: { askDays: number; pauseDays: number },
    ): Promise<number>;
  };
  return systemRun(h.ambaron.db, (tx) =>
    sweep.planIdle(
      tx,
      { customerId, timezone: "America/New_York", unaskedOffAt: null },
      h.clock.now(),
      { askDays: h.ambaron.config.IDLE_ASK_DAYS, pauseDays: h.ambaron.config.IDLE_PAUSE_DAYS },
    ),
  );
}

describe("work that reaches the buyer's lock after the door", () => {
  it("the scheduled check keeps and tells nothing when the door closed while the provider was asked", async () => {
    const h = deletionApp(database);
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const buyer = await textedBuyer(h);
    await h.ambaron.billing.providerCustomerFor(buyer.customerId);
    const searchId = await runningSearch(h, buyer.scope, {
      nextCheckAt: new Date(h.clock.now().getTime() - 60_000),
    });
    const stand = fakeListings(h);
    const search = stand.search.bind(stand);
    let closed = false;
    stand.search = async (...args: Parameters<typeof search>) => {
      if (!closed) {
        closed = true;
        payments(h).failing = true;
        await h.ambaron.deletions.deleteBuyer(buyer.customerId);
      }
      return search(...args);
    };
    await checkFor(h).run();
    expect(closed).toBe(true);
    const stored = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: listings.id }).from(listings).where(eq(listings.searchId, searchId)),
    );
    expect(stored).toEqual([]);
    const found = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: events.id }).from(events).where(eq(events.type, "search.found")),
    );
    expect(found).toEqual([]);
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ last: searches.lastCheckedAt }).from(searches).where(eq(searches.id, searchId)),
    );
    expect(row?.last).toBeNull();
  });

  it("the timer pass plans nothing for a quiet buyer whose door has closed, and still plans for one whose has not", async () => {
    const h = deletionApp(database);
    const [closing, open] = [await textedBuyer(h), await textedBuyer(h)];
    for (const buyer of [closing, open]) {
      await runningSearch(h, buyer.scope);
    }
    h.clock.advanceMinutes((h.ambaron.config.IDLE_ASK_DAYS + 1) * 24 * 60);
    await holdAtProvider(h, closing);
    await h.ambaron.deletions.deleteBuyer(closing.customerId);
    expect(await planIdle(h, closing.customerId)).toBe(0);
    expect(await planIdle(h, open.customerId)).toBe(1);
  });

  it("a sign-in link asked for a closing buyer's number makes no thread for them", async () => {
    const h = deletionApp(database);
    const phone = "+15550008888";
    const [made] = await systemRun(h.ambaron.db, async (tx) => {
      const rows = await tx.insert(customers).values({}).returning({ id: customers.id });
      await tx.insert(customerIdentities).values({
        customerId: rows[0]?.id ?? "",
        kind: "phone",
        value: phone,
        verifiedAt: h.clock.now(),
      });
      return rows;
    });
    const customerId = made?.id ?? "";
    await h.ambaron.billing.providerCustomerFor(customerId);
    payments(h).failing = true;
    expect((await h.ambaron.deletions.deleteBuyer(customerId)).status).toBe("started");
    h.ambaron.account.requestLink(phone);
    await h.ambaron.account.settled();
    const threads = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.customerId, customerId))),
    );
    expect(threads).toEqual([]);
    expect(h.messaging.sent).toEqual([]);
  });
});
