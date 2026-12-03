// The listings sweep and a live Buying Pass (docs/listings.md, rule 4): a car a plan's dealer is to
// be or was emailed about, or an open dealer thread of a live pass names, is kept while the pass is
// live, and goes by the ordinary rule once it is not. Nothing reaches the network.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { passPlanDealers } from "../src/db/schema/pass.js";
import { listings } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import type { FakeDealerEmail } from "../src/dealers/fake.js";
import { listApp, listedDealer } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness } from "./helpers.js";
import {
  endEarlierPasses,
  endPassNow,
  members,
  passBuyer,
  planCar,
  storePlan,
} from "./pass-plan-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await endEarlierPasses(database);
});

function app(settings: Record<string, string> = {}): { h: Harness; fake: FakeDealerEmail } {
  return listApp(database, settings);
}

const send = (h: Harness) => h.ambaron.passSending.sendDealerEmails();

describe("the listings sweep", () => {
  it("keeps a car a live pass is working on, and lets it go once the pass has ended", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    const planned = await members(h, buyer, 2);
    const plan = await storePlan(h, buyer, planned);
    // The second car is asked about and so in an open thread; the first only planned.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passPlanDealers)
        .set({ state: "not_asked", reason: "wave_full", decidedAt: sql`now()` })
        .where(eq(passPlanDealers.id, plan.rows[0]?.id ?? "")),
    );
    await send(h);
    const unplanned = await planCar(h, buyer, planned[0]?.dealer ?? (await listedDealer(h)));
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`update listings set expires_at = ${new Date(h.clock.now().getTime() - 86_400_000).toISOString()}::timestamptz
        where customer_id = ${buyer.scope.customerId}`),
    );
    await h.ambaron.listingSweep.run();
    const left = async () =>
      (
        await systemRun(h.ambaron.db, (tx) =>
          tx
            .select({ id: listings.id })
            .from(listings)
            .where(eq(listings.customerId, buyer.scope.customerId)),
        )
      ).map((row) => row.id);
    expect(await left()).toEqual([planned[1]?.listingId]);
    expect(await left()).not.toContain(unplanned);
    await endPassNow(h.ambaron.db, buyer);
    await h.ambaron.listingSweep.run();
    expect(await left()).toEqual([]);
  });

  it("keeps a car of a released plan's planned dealer", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    const planned = await members(h, buyer, 1);
    await storePlan(h, buyer, planned);
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`update listings set expires_at = ${new Date(h.clock.now().getTime() - 86_400_000).toISOString()}::timestamptz
        where customer_id = ${buyer.scope.customerId}`),
    );
    await h.ambaron.listingSweep.run();
    const [kept] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: listings.id })
        .from(listings)
        .where(eq(listings.id, planned[0]?.listingId ?? "")),
    );
    expect(kept?.id).toBe(planned[0]?.listingId);
  });

  it("keeps nothing for a pass past its end on the database's clock whose row still says live", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    const planned = await members(h, buyer, 2);
    const plan = await storePlan(h, buyer, planned);
    // One car only planned, one in an open thread: both exceptions are asked.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passPlanDealers)
        .set({ state: "not_asked", reason: "wave_full", decidedAt: sql`now()` })
        .where(eq(passPlanDealers.id, plan.rows[0]?.id ?? "")),
    );
    await send(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`update listings set expires_at = ${new Date(h.clock.now().getTime() - 86_400_000).toISOString()}::timestamptz
        where customer_id = ${buyer.scope.customerId}`),
    );
    // The pass's end has passed; housekeeping has not ended its row.
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(
        sql`update passes set starts_at = now() - interval '90 days', ends_at = now() - interval '1 minute'
          where id = ${buyer.passId}`,
      ),
    );
    await h.ambaron.listingSweep.run();
    const left = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: listings.id })
        .from(listings)
        .where(eq(listings.customerId, buyer.scope.customerId)),
    );
    expect(left).toEqual([]);
  });
});
