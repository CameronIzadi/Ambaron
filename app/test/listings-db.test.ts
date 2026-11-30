// What the database holds to for stored cars and for what listings calls cost
// (docs/listings.md, rules 4 and 8, "Stored rows"), and the housekeeping that deletes cars
// whose time is up.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { listingCalls, listings, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { ListingCalls } from "../src/listings/calls.js";
import { cleanListing, ListingDesk } from "../src/listings/desk.js";
import {
  CONSIDERED_LIFE_MS,
  LIST_NUMBERS_CARRY_MS,
  loadListings,
  markListingsGone,
  markListingsPassed,
  markListingsShown,
  nextListNumber,
  recordSimilar,
  refreshListings,
  SHOWN_LIFE_MS,
  searchListings,
  storeListings,
} from "../src/listings/store.js";
import { ListingSweep } from "../src/listings/sweep.js";
import type { CleanListing } from "../src/listings/types.js";
import { freshDatabase, harness, newPhone, refusal, replyOnce } from "./helpers.js";
import { listingQuery, StubProvider, visorRow } from "./listing-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const NOW = new Date("2026-11-27T15:00:00.000Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

function clean(over: Record<string, unknown> = {}): CleanListing {
  const car = cleanListing(visorRow(over), { provider: "visor", now: NOW, photosMinForReal: 4 });
  if (!car) {
    throw new Error("the fixture did not clean");
  }
  return car;
}

/** Two customers, each set up by their own text, and a saved search for each. */
async function twoBuyers() {
  const h = harness(database, { script: replyOnce("Hello.") });
  const [phoneA, phoneB] = [newPhone(), newPhone()];
  await h.text(phoneA, "hi");
  await h.text(phoneB, "hi");
  const a = await h.scopeFor(phoneA);
  const b = await h.scopeFor(phoneB);
  return { h, a, b, searchA: await newSearch(a), searchB: await newSearch(b) };
}

/**
 * A running search. Written as the owner role: a run stores a search as pending, and only the
 * step that records its read-back as sent makes it active (drizzle/0002_search_read_back.sql).
 */
async function newSearch(scope: Scope): Promise<string> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode: "33101", status: "active" })
      .returning({ id: searches.id }),
  );
  if (!row) {
    throw new Error("no search");
  }
  return row.id;
}

const reread = async (scope: Scope, id: string) =>
  (await scope.run((tx) => tx.select().from(listings).where(eq(listings.id, id))))[0];

describe("stored cars", () => {
  it("stores the cleaned fields of a car as considered, with a seven-day end", async () => {
    const { a, searchA } = await twoBuyers();
    const car = clean();
    const [row] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [car], NOW));
    expect(row).toMatchObject({
      customerId: a.customerId,
      searchId: searchA,
      provider: "visor",
      providerRef: car.ref,
      vin: car.vin,
      price: 25250,
      dealerCity: "Miami",
      dealerState: "FL",
      status: "considered",
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      shownAt: null,
      expiresAt: new Date(NOW.getTime() + CONSIDERED_LIFE_MS),
    });
  });

  it("stores the cars a change named as already shown with a shown car's end, and the rest as before", async () => {
    const { a, searchA } = await twoBuyers();
    const [seen, unseen] = [clean(), clean()];
    const rows = await a.run((tx) =>
      storeListings(tx, a.customerId, searchA, [seen, unseen], NOW, "saved", {
        shownLife: new Set([seen.vin]),
      }),
    );
    expect(rows.map((row) => [row.vin, row.status, row.expiresAt])).toEqual([
      [seen.vin, "considered", new Date(NOW.getTime() + SHOWN_LIFE_MS)],
      [unseen.vin, "considered", new Date(NOW.getTime() + CONSIDERED_LIFE_MS)],
    ]);
  });

  it("shows a buyer their own cars and nobody else's", async () => {
    const { a, b, searchA } = await twoBuyers();
    const [row] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [clean()], NOW));
    const id = row?.id ?? "";
    expect(await b.run((tx) => tx.select().from(listings))).toEqual([]);
    expect(await b.run((tx) => loadListings(tx, [id], NOW))).toEqual([]);
    expect(await b.run((tx) => searchListings(tx, searchA, NOW))).toEqual([]);
    // Marking it shown from the other buyer's scope changes nothing.
    await b.run((tx) => markListingsShown(tx, [{ id, price: 1, seq: 1 }], NOW));
    expect((await reread(a, id))?.status).toBe("considered");
    expect((await a.run((tx) => loadListings(tx, [id], NOW))).map((car) => car.id)).toEqual([id]);
  });

  it("does not let a run store a car for another buyer, or under another buyer's search", async () => {
    const { a, b, searchA, searchB } = await twoBuyers();
    expect(
      await refusal(a.run((tx) => storeListings(tx, b.customerId, searchB, [clean()], NOW))),
    ).toMatch(/row-level security/);
    // Its own customer id with the other buyer's search: the paired key refuses it.
    expect(
      await refusal(a.run((tx) => storeListings(tx, a.customerId, searchB, [clean()], NOW))),
    ).toMatch(/foreign key|violates/);
    expect(await b.run((tx) => searchListings(tx, searchB, NOW))).toEqual([]);
    expect(await a.run((tx) => searchListings(tx, searchA, NOW))).toEqual([]);
  });

  it("keeps one row for a VIN in a search, and leaves the first as it was", async () => {
    const { a, searchA } = await twoBuyers();
    const car = clean({ price: 20000 });
    await a.run((tx) => storeListings(tx, a.customerId, searchA, [car], NOW));
    const again = await a.run((tx) =>
      storeListings(tx, a.customerId, searchA, [{ ...car, price: 1 }, clean()], at(1)),
    );
    expect(again).toHaveLength(1);
    const rows = await a.run((tx) => searchListings(tx, searchA, at(1)));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.vin === car.vin)?.price).toBe(20000);
  });

  it.each([
    ["its price", { price: 1 }],
    ["its photo", { photoUrl: "https://evil.test/a.jpg" }],
    ["its page", { pageUrl: "https://evil.test/p" }],
    ["when it was last seen", { lastSeenAt: new Date("2030-01-01T00:00:00Z") }],
    ["when it ends", { expiresAt: new Date("2030-01-01T00:00:00Z") }],
    ["the figure against similar cars", { similarMedian: 1 }],
    ["whose it is", { provider: "other" }],
  ])("does not let a run change %s", async (_what, change) => {
    const { a, searchA } = await twoBuyers();
    const [row] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [clean()], NOW));
    const said = await refusal(
      a.run((tx) =>
        tx
          .update(listings)
          .set(change)
          .where(eq(listings.id, row?.id ?? "")),
      ),
    );
    expect(said).toMatch(/permission denied/);
    expect(await reread(a, row?.id ?? "")).toEqual(row);
  });

  it("does not let a run delete a car", async () => {
    const { a, searchA } = await twoBuyers();
    const [row] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [clean()], NOW));
    expect(
      await refusal(a.run((tx) => tx.delete(listings).where(eq(listings.id, row?.id ?? "")))),
    ).toMatch(/permission denied/);
  });

  it("refuses an http photo address, even from code that skipped the desk", async () => {
    const { a, searchA } = await twoBuyers();
    const said = await refusal(
      a.run((tx) =>
        storeListings(
          tx,
          a.customerId,
          searchA,
          [{ ...clean(), photoUrl: "http://content.example-cdn.test/a.jpg" }],
          NOW,
        ),
      ),
    );
    expect(said).toMatch(/check constraint/);
  });

  it("marks a car shown with the price and number on its card, and passes over the rest", async () => {
    const { a, searchA } = await twoBuyers();
    const [one, two] = await a.run((tx) =>
      storeListings(tx, a.customerId, searchA, [clean(), clean()], NOW),
    );
    await a.run((tx) => markListingsShown(tx, [{ id: one?.id ?? "", price: 25250, seq: 3 }], NOW));
    await a.run((tx) => markListingsPassed(tx, [one?.id ?? "", two?.id ?? ""]));
    expect(await reread(a, one?.id ?? "")).toMatchObject({
      status: "shown",
      shownAt: NOW,
      shownSeq: 3,
      shownPrice: 25250,
    });
    expect((await reread(a, two?.id ?? ""))?.status).toBe("passed");
  });

  it("keeps a car's list number when a text shows it again with none", async () => {
    // An alert's card has no number: "the second one" still means the car numbered 2.
    const { a, searchA } = await twoBuyers();
    const [row] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [clean()], NOW));
    await a.run((tx) => markListingsShown(tx, [{ id: row?.id ?? "", price: 25250, seq: 2 }], NOW));
    await a.run((tx) =>
      markListingsShown(tx, [{ id: row?.id ?? "", price: 24500, seq: null }], at(1)),
    );
    expect(await reread(a, row?.id ?? "")).toMatchObject({
      status: "shown",
      shownAt: at(1),
      shownSeq: 2,
      shownPrice: 24500,
    });
  });

  it("clears a car's list number when a text shows it again with none after its number stopped carrying on", async () => {
    // Shown as 1, then three days later a new list starts again at 1 with another car. An
    // alert's card for the first car must not leave two cars numbered 1.
    const { a, searchA } = await twoBuyers();
    const [first, second] = await a.run((tx) =>
      storeListings(tx, a.customerId, searchA, [clean(), clean()], NOW),
    );
    await a.run((tx) =>
      markListingsShown(tx, [{ id: first?.id ?? "", price: 25250, seq: 1 }], NOW),
    );
    const later = new Date(NOW.getTime() + LIST_NUMBERS_CARRY_MS + 60_000);
    expect(await a.run((tx) => nextListNumber(tx, later))).toBe(1);
    await a.run((tx) =>
      markListingsShown(tx, [{ id: second?.id ?? "", price: 25250, seq: 1 }], later),
    );
    await a.run((tx) =>
      markListingsShown(tx, [{ id: first?.id ?? "", price: 24500, seq: null }], later),
    );
    expect(await reread(a, first?.id ?? "")).toMatchObject({
      status: "shown",
      shownAt: later,
      shownSeq: null,
      shownPrice: 24500,
    });
    expect((await reread(a, second?.id ?? ""))?.shownSeq).toBe(1);
  });

  it("leaves a car told as gone as it is when a text that also showed it is recorded as sent", async () => {
    // A text can name a car that another text, sent while this one was with the provider,
    // told the buyer is gone. Recording this one as sent must not fail on it, nor bring the
    // car back as shown (drizzle/0005_listing_rules.sql).
    const { a, searchA } = await twoBuyers();
    const [gone, other] = await a.run((tx) =>
      storeListings(tx, a.customerId, searchA, [clean(), clean()], NOW),
    );
    await a.run((tx) => markListingsShown(tx, [{ id: gone?.id ?? "", price: 25250, seq: 1 }], NOW));
    await a.run((tx) => markListingsGone(tx, [gone?.id ?? ""]));
    await a.run((tx) =>
      markListingsShown(
        tx,
        [
          { id: gone?.id ?? "", price: 24000, seq: 5 },
          { id: other?.id ?? "", price: 25000, seq: 6 },
        ],
        at(1),
      ),
    );
    expect(await reread(a, gone?.id ?? "")).toMatchObject({
      status: "gone",
      shownSeq: 1,
      shownPrice: 25250,
      shownAt: NOW,
    });
    expect(await reread(a, other?.id ?? "")).toMatchObject({ status: "shown", shownSeq: 6 });
  });

  it("carries list numbers on for two days, for this buyer only", async () => {
    const { a, b, searchA } = await twoBuyers();
    expect(await a.run((tx) => nextListNumber(tx, NOW))).toBe(1);
    const [one, two] = await a.run((tx) =>
      storeListings(tx, a.customerId, searchA, [clean(), clean()], NOW),
    );
    await a.run((tx) =>
      markListingsShown(
        tx,
        [
          { id: one?.id ?? "", price: 1, seq: 1 },
          { id: two?.id ?? "", price: 1, seq: 2 },
        ],
        NOW,
      ),
    );
    expect(await a.run((tx) => nextListNumber(tx, at(1)))).toBe(3);
    expect(await b.run((tx) => nextListNumber(tx, at(1)))).toBe(1);
    expect(await a.run((tx) => nextListNumber(tx, at(2.01)))).toBe(1);
  });

  it("refreshes a car's facts and its end as the owner role, by VIN", async () => {
    const { h, a, searchA } = await twoBuyers();
    const car = clean();
    const [row] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [car], NOW));
    await a.run((tx) => markListingsShown(tx, [{ id: row?.id ?? "", price: 25250, seq: 1 }], NOW));
    const [fresh] = await systemRun(h.ambaron.db, (tx) =>
      refreshListings(tx, searchA, [{ ...car, price: 24000 }, clean()], at(3)),
    );
    expect(fresh).toMatchObject({
      id: row?.id,
      price: 24000,
      shownPrice: 25250,
      status: "shown",
      firstSeenAt: NOW,
      lastSeenAt: at(3),
      expiresAt: new Date(at(3).getTime() + SHOWN_LIFE_MS),
    });
    await systemRun(h.ambaron.db, (tx) =>
      recordSimilar(tx, [row?.id ?? ""], { median: 26000, count: 40 }),
    );
    expect(await reread(a, row?.id ?? "")).toMatchObject({
      similarMedian: 26000,
      similarCount: 40,
    });
    // The run role may not.
    expect(await refusal(a.run((tx) => refreshListings(tx, searchA, [car], at(4))))).toMatch(
      /permission denied/,
    );
  });

  it("stores the dealer's fee and how the listing shows it, and the check's refresh brings both up to date", async () => {
    const { h, a, searchA } = await twoBuyers();
    const car = clean({ estimated_dealer_fees: 999, fee_disclosure: "added" });
    const bare = clean();
    const rows = await a.run((tx) => storeListings(tx, a.customerId, searchA, [car, bare], NOW));
    expect(rows.map((row) => [row.estimatedDealerFees, row.feeDisclosure])).toEqual([
      [999, "added"],
      [null, null],
    ]);
    // The dealer now lists its fees; the other car's dealer says it charges none.
    const refreshed = await systemRun(h.ambaron.db, (tx) =>
      refreshListings(
        tx,
        searchA,
        [
          { ...car, estimatedDealerFees: null, feeDisclosure: "itemized", priceWithFees: 26_249 },
          { ...bare, estimatedDealerFees: 0, feeDisclosure: "no_dealer_fees" },
        ],
        at(1),
      ),
    );
    expect(refreshed.map((row) => [row.vin, row.estimatedDealerFees, row.feeDisclosure])).toEqual([
      [car.vin, null, "itemized"],
      [bare.vin, 0, "no_dealer_fees"],
    ]);
    expect(await reread(a, rows[0]?.id ?? "")).toMatchObject({
      estimatedDealerFees: null,
      feeDisclosure: "itemized",
      priceWithFees: 26_249,
    });
    // A car the provider no longer gives either for loses both: the row follows the provider.
    await systemRun(h.ambaron.db, (tx) =>
      refreshListings(
        tx,
        searchA,
        [{ ...bare, estimatedDealerFees: null, feeDisclosure: null }],
        at(2),
      ),
    );
    expect(await reread(a, rows[1]?.id ?? "")).toMatchObject({
      estimatedDealerFees: null,
      feeDisclosure: null,
    });
  });

  it("gives the run role no right on cars beyond reading, adding and the four columns", async () => {
    const { h } = await twoBuyers();
    const rights = await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`
        select privilege_type as right, null as col from information_schema.role_table_grants
          where grantee = 'ambaron_app' and table_name = 'listings'
        union all
        select privilege_type, column_name from information_schema.role_column_grants
          where grantee = 'ambaron_app' and table_name = 'listings' and privilege_type = 'UPDATE'
      `),
    );
    const rows = (Array.isArray(rights) ? rights : (rights as { rows: unknown[] }).rows) as {
      right: string;
      col: string | null;
    }[];
    expect(
      rows
        .filter((row) => row.col === null)
        .map((row) => row.right)
        .sort(),
    ).toEqual(["INSERT", "SELECT"]);
    expect(
      rows
        .filter((row) => row.col !== null)
        .map((row) => row.col)
        .sort(),
    ).toEqual(["shown_at", "shown_price", "shown_seq", "status"]);
  });
});

describe("what listings calls cost (rule 8)", () => {
  it("writes each call's cost to listing_calls, as the owner role, and caps the day on it", async () => {
    const { h, a } = await twoBuyers();
    const clock = new ManualClock("2026-11-27T10:00:00.000Z");
    // Calls from other tests sharing the database are in the table too, so the count is
    // taken from here on.
    const before = await systemRun(h.ambaron.db, (tx) => tx.select().from(listingCalls));
    const provider = new StubProvider();
    provider.rows = [visorRow()];
    const logged: string[] = [];
    const desk = new ListingDesk({
      provider,
      ledger: new ListingCalls(h.ambaron.db),
      clock,
      dailyBudgetCents: 1,
      photosMinForReal: 4,
      log: (line) => logged.push(line),
    });
    for (let i = 0; i < 5; i += 1) {
      await desk.search(listingQuery(), { customerId: a.customerId });
    }
    await expect(desk.search(listingQuery(), { customerId: a.customerId })).rejects.toThrow(
      "reached its cap",
    );
    await expect(desk.priceStats(listingQuery())).rejects.toThrow("reached its cap");
    expect(provider.calls).toBe(5);
    expect(logged).toHaveLength(1);
    const after = await systemRun(h.ambaron.db, (tx) => tx.select().from(listingCalls));
    const mine = after.filter((row) => !before.some((old) => old.id === row.id));
    expect(mine).toHaveLength(5);
    expect(mine.every((row) => row.customerId === a.customerId && row.costMicros === 2000)).toBe(
      true,
    );
    expect(mine.every((row) => row.kind === "search" && row.usageClass === "listing_search")).toBe(
      true,
    );
    // No run can read what calls cost.
    expect(await refusal(a.run((tx) => tx.select().from(listingCalls)))).toMatch(
      /permission denied/,
    );
  });
});

describe("the listings pass of housekeeping (rule 4)", () => {
  it("deletes cars past their end and keeps live ones", async () => {
    const { h, a, searchA } = await twoBuyers();
    const [considered, shown, recent] = await a.run((tx) =>
      storeListings(tx, a.customerId, searchA, [clean(), clean(), clean()], NOW),
    );
    await a.run((tx) =>
      markListingsShown(tx, [{ id: shown?.id ?? "", price: 25250, seq: null }], NOW),
    );
    // The third was seen again later by a check.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ lastSeenAt: at(5), expiresAt: at(12) })
        .where(eq(listings.id, recent?.id ?? "")),
    );
    const sweep = (days: number) =>
      new ListingSweep({ db: h.ambaron.db, clock: new ManualClock(at(days)) }).run();
    const left = async () =>
      (await a.run((tx) => tx.select({ id: listings.id }).from(listings))).map((row) => row.id);

    await sweep(6.9);
    expect((await left()).sort()).toEqual(
      [considered?.id, shown?.id, recent?.id].map(String).sort(),
    );
    // Seven days after it was last seen, the car that was only considered goes. The one shown
    // stays: the pass gave it a shown car's 45 days, which a run could not.
    await sweep(7);
    expect((await left()).sort()).toEqual([shown?.id, recent?.id].map(String).sort());
    expect((await reread(a, shown?.id ?? ""))?.expiresAt).toEqual(at(45));
    await sweep(12);
    expect(await left()).toEqual([shown?.id]);
    await sweep(44.9);
    expect(await left()).toEqual([shown?.id]);
    await sweep(45);
    expect(await left()).toEqual([]);
  });

  it("deletes the cars of a search ended 14 days ago, and no one else's", async () => {
    const { h, a, b, searchA, searchB } = await twoBuyers();
    const [mine] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [clean()], NOW));
    const [theirs] = await b.run((tx) => storeListings(tx, b.customerId, searchB, [clean()], NOW));
    await a.run((tx) => markListingsShown(tx, [{ id: mine?.id ?? "", price: 1, seq: 1 }], NOW));
    await b.run((tx) => markListingsShown(tx, [{ id: theirs?.id ?? "", price: 1, seq: 1 }], NOW));
    await a.run((tx) =>
      tx
        .update(searches)
        .set({ status: "ended", endedAt: at(1) })
        .where(eq(searches.id, searchA)),
    );
    const sweep = (days: number) =>
      new ListingSweep({ db: h.ambaron.db, clock: new ManualClock(at(days)) }).run();
    await sweep(14.9);
    expect(await a.run((tx) => tx.select().from(listings))).toHaveLength(1);
    expect((await sweep(15)).deleted).toBeGreaterThanOrEqual(1);
    expect(await a.run((tx) => tx.select().from(listings))).toEqual([]);
    expect(await b.run((tx) => tx.select().from(listings))).toHaveLength(1);
  });

  it("deletes the cars of a search a change replaced 14 days ago, as of an ended one", async () => {
    const { h, a, searchA } = await twoBuyers();
    const [mine] = await a.run((tx) => storeListings(tx, a.customerId, searchA, [clean()], NOW));
    await a.run((tx) => markListingsShown(tx, [{ id: mine?.id ?? "", price: 1, seq: 1 }], NOW));
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(searches)
        .set({ status: "replaced", endedAt: at(1) })
        .where(eq(searches.id, searchA)),
    );
    const sweep = (days: number) =>
      new ListingSweep({ db: h.ambaron.db, clock: new ManualClock(at(days)) }).run();
    await sweep(14.9);
    expect(await a.run((tx) => tx.select().from(listings))).toHaveLength(1);
    await sweep(15);
    expect(await a.run((tx) => tx.select().from(listings))).toEqual([]);
  });

  it("runs as part of housekeeping", async () => {
    const { h, a, searchA } = await twoBuyers();
    await a.run((tx) => storeListings(tx, a.customerId, searchA, [clean()], NOW));
    // The harness clock starts long before NOW; move it past the car's end.
    h.clock.advanceMinutes((at(8).getTime() - h.clock.now().getTime()) / 60_000);
    await h.ambaron.housekeeping();
    expect(await a.run((tx) => tx.select().from(listings))).toEqual([]);
  });
});
