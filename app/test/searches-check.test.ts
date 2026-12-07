// The scheduled check of buyers' searches (docs/searches.md, rules 5 to 9 and 11, and "The
// check"): code alone, at fixed times on the buyer's clock, claimed before the provider is
// asked, and reporting only what stored rows decide, each thing once. The check looks across
// customers, so each test has a database of its own.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { customers, events, listingCalls, listings, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { visorTime } from "../src/listings/fake.js";
import {
  markDropsPassed,
  markListingsGone,
  markListingsPassed,
  markListingsShown,
  storeListings,
} from "../src/listings/store.js";
import { ListingSearchError } from "../src/listings/types.js";
import {
  FAILING_LINE,
  NEW_CARS_MOST,
  OVERLAP_MS,
  RequestPace,
  SAVE_LOOK_BACK_MS,
  SearchCheck,
  STATS_CALLS_MAX,
  TOO_MANY_NEW_LINE,
} from "../src/searches/check.js";
import { nextCheckAt } from "../src/searches/schedule.js";
import { FIRST_RESULTS } from "../src/searches/tools.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { listingQuery } from "./listing-fixtures.js";
import {
  alertsHandled,
  CRV,
  carsOf,
  checkFor,
  FakePace,
  fakeListings,
  greetedBuyer,
  once,
  PAST_OVERLAP_MINUTES,
  runningSearch,
  says,
  searchesOf,
  searchScript,
  setPlan,
} from "./search-helpers.js";
import { advanceTo, DAY, HOUR, MINUTE } from "./timer-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

/** A search id whose checks are moved on by no minutes, so its times can be written out. */
const NO_SPREAD = "00000000-0000-4000-8000-00000000000a";

async function setup(): Promise<{ h: Harness; phone: string; scope: Scope }> {
  const h = harness(database, { script: searchScript({}) });
  const buyer = await greetedBuyer(h);
  // The stand-in lists its newest made-up car at the moment it is made. An hour past the
  // check's overlap, none of its cars is new to a search made now, so each test adds the cars
  // it means.
  h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
  return { h, ...buyer };
}

/** Makes a search due now, as its time coming round would. */
async function makeDue(h: Harness, id: string): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, id)),
  );
}

const searchRow = async (h: Harness, id: string) =>
  (await systemRun(h.ambaron.db, (tx) => tx.select().from(searches).where(eq(searches.id, id))))[0];

/** The newest-cars searches a check made, as the stand-in received them. */
const newestAsked = (h: Harness) =>
  fakeListings(h).queries.filter(
    (entry) => entry.kind === "search" && entry.query.vins.length === 0,
  );

/** One car the stand-in now lists, stored for a search as shown at a price, as an earlier text left it. */
async function shownCar(h: Harness, scope: Scope, searchId: string, price = 25_000) {
  const car = fakeListings(h).add({
    make: "Honda",
    model: "CR-V",
    year: 2023,
    inventory_type: "used",
    price,
    price_with_fees: price,
  });
  const found = await h.ambaron.listings.search(listingQuery({ vins: [car.vin], limit: 1 }));
  const [row] = await scope.run((tx) =>
    storeListings(tx, scope.customerId, searchId, found.listings, h.clock.now()),
  );
  await scope.run((tx) =>
    markListingsShown(tx, [{ id: row?.id ?? "", price, seq: 1 }], h.clock.now()),
  );
  return { vin: car.vin, id: row?.id ?? "" };
}

/**
 * A check with no quiet hours, so that checks 20 hours apart can run: with the default quiet
 * hours (20 to 9) such times can fall inside them.
 */
function checkAllDay(h: Harness) {
  return new SearchCheck({
    db: h.ambaron.db,
    clock: h.clock,
    listings: h.ambaron.listings,
    settings: { ...h.ambaron.config, QUIET_HOURS_START: 0, QUIET_HOURS_END: 0 },
    ingest: (event) => h.ambaron.router.ingest(event),
    pace: new RequestPace(new FakePace()),
  });
}

/** VINs the stand-in leaves out of every answer while they are in the set, as a short answer would. */
function hideFrom(h: Harness): Set<string> {
  const hidden = new Set<string>();
  const fake = fakeListings(h);
  const search = fake.search.bind(fake);
  fake.search = async (query) => {
    const answer = await search(query);
    const listings = answer.data.listings.filter(
      (car) => !hidden.has(String((car as { vin?: unknown }).vin)),
    );
    return { ...answer, data: { ...answer.data, listings } };
  };
  return hidden;
}

describe("a search just made active", () => {
  it("is given its first check time on the buyer's clock, and no provider call", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    const asked = fakeListings(h).queries.length;
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ scheduled: 1, checked: 0 });
    expect(fakeListings(h).queries.length).toBe(asked);
    // 10:00 in New York on Friday 13 November: the next 9:00 there is Saturday's.
    expect((await searchRow(h, id))?.nextCheckAt?.toISOString()).toBe("2026-11-14T14:00:00.000Z");
    expect((await searchRow(h, id))?.checkCount).toBe(0);
  });

  it("is scheduled by housekeeping, beside the timer pass", async () => {
    const { h, scope } = await setup();
    await runningSearch(h, scope);
    const done = await h.ambaron.housekeeping();
    expect(done.checks).toMatchObject({ scheduled: 1, checked: 0, failed: 0 });
  });
});

describe("a check", () => {
  it("tells onProgress once for each search it checks, and a sign that throws changes nothing", async () => {
    const { h, scope } = await setup();
    await setPlan(h, scope, "owner_small");
    const ids = [await runningSearch(h, scope), await runningSearch(h, scope)];
    for (const id of ids) {
      await makeDue(h, id);
    }
    const onProgress = vi.fn(() => {
      throw new Error("a sign that fails");
    });
    const check = new SearchCheck({
      db: h.ambaron.db,
      clock: h.clock,
      listings: h.ambaron.listings,
      settings: { ...h.ambaron.config, QUIET_HOURS_START: 0, QUIET_HOURS_END: 0 },
      ingest: (event) => h.ambaron.router.ingest(event),
      pace: new RequestPace(new FakePace()),
      onProgress,
    });
    const pass = await check.run();
    expect(pass.checked + pass.held + pass.failed).toBe(2);
    expect(onProgress).toHaveBeenCalledTimes(2);
    for (const id of ids) {
      expect((await searchRow(h, id))?.checkCount).toBe(1);
    }
  });

  it("claims before it asks, so two passes at once run one check", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    h.clock.advanceMinutes(5);
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const [one, two] = await Promise.all([checkFor(h).run(), checkFor(h).run()]);
    expect((one?.found ?? 0) + (two?.found ?? 0)).toBe(1);
    expect(newestAsked(h)).toHaveLength(1);
    expect((await searchRow(h, id))?.checkCount).toBe(1);
    expect(await alertsHandled(h)).toHaveLength(1);
  });

  it("writes no event, and starts nothing, when it finds nothing new", async () => {
    const { h, phone, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    const texts = h.messaging.bodies(phone).length;
    const asked = h.model.requests.length;
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 0 });
    const found = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.type, "search.found")),
    );
    expect(found).toEqual([]);
    expect(await alertsHandled(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect(h.model.requests).toHaveLength(asked);
    expect(await searchRow(h, id)).toMatchObject({ checkCount: 1, failedChecks: 0 });
    expect((await searchRow(h, id))?.lastCheckedAt).toEqual(h.clock.now());
  });

  it("reports a car with no row for its VIN in the search as new, and one already stored as nothing", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    // Stored before the check, as the search's first results would be.
    const stored = fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const [known] = (
      await h.ambaron.listings.search(listingQuery({ vins: [stored.vin], limit: 1 }))
    ).listings;
    await scope.run((tx) =>
      storeListings(tx, scope.customerId, id, known ? [known] : [], h.clock.now()),
    );
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ found: 0 });

    h.clock.advanceMinutes(60);
    const fresh = fakeListings(h).add({ make: "Honda", model: "CR-V" });
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ found: 1 });
    const [event] = await alertsHandled(h);
    const cars = await carsOf(h, id);
    const freshRow = cars.find((car) => car.vin === fresh.vin);
    expect(event).toMatchObject({
      type: "search.found",
      source: "check",
      searchId: id,
      checkCount: 2,
      externalId: `${id}:2`,
      items: [{ listingId: freshRow?.id, kind: "new" }],
    });
    expect(freshRow).toMatchObject({ status: "considered", origin: "check" });
    expect(cars.find((car) => car.vin === stored.vin)?.origin).toBe("saved");
    // A second hand-over of the same check is dropped by its id.
    const again = await h.ambaron.router.ingest(event as never);
    expect(again).toEqual({ status: "duplicate" });
  });

  it("offers a newly listed car the reach shown before paying stored first as news, as if the reach had never run", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    h.clock.advanceMinutes(5);
    const fresh = fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const found = await h.ambaron.listings.search(listingQuery({ vins: [fresh.vin], limit: 1 }));
    // Stored by the reach, as the owner, before the check came round.
    await systemRun(h.ambaron.db, (tx) =>
      storeListings(tx, scope.customerId, id, found.listings, h.clock.now(), "reach"),
    );
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ found: 1 });
    const [event] = await alertsHandled(h);
    const [row] = await carsOf(h, id);
    expect(event).toMatchObject({ items: [{ listingId: row?.id, kind: "new" }] });
    // Taken over as the check's own find, with a considered car's life from now.
    expect(row).toMatchObject({
      vin: fresh.vin,
      origin: "check",
      status: "considered",
      firstSeenAt: h.clock.now(),
    });
  });

  it("never offers an old listing that only the reach shown before paying stored", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await greetedBuyer(h);
    // Listed long before the search was made: no check of it ever asks for it as newest.
    const old = fakeListings(h).add({ make: "Honda", model: "CR-V" });
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES + 24 * 60);
    const id = await runningSearch(h, buyer.scope);
    const found = await h.ambaron.listings.search(listingQuery({ vins: [old.vin], limit: 1 }));
    await systemRun(h.ambaron.db, (tx) =>
      storeListings(tx, buyer.scope.customerId, id, found.listings, h.clock.now(), "reach"),
    );
    for (let i = 0; i < 2; i += 1) {
      h.clock.advanceMinutes(60);
      await makeDue(h, id);
      expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 0 });
    }
    expect(await alertsHandled(h)).toEqual([]);
    expect((await carsOf(h, id))[0]).toMatchObject({ vin: old.vin, origin: "reach" });
  });

  it("never offers a search's first results as news, however late they were stored", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    // A first result stored after the moment the search was made, as a slow save would.
    h.clock.advanceMinutes(3);
    const first = fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const found = await h.ambaron.listings.search(listingQuery({ vins: [first.vin], limit: 1 }));
    await scope.run((tx) =>
      storeListings(tx, scope.customerId, id, found.listings, h.clock.now(), "saved"),
    );
    for (let i = 0; i < 2; i += 1) {
      h.clock.advanceMinutes(60);
      await makeDue(h, id);
      expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 0 });
    }
    expect(await alertsHandled(h)).toEqual([]);
    expect((await carsOf(h, id))[0]).toMatchObject({ status: "considered", origin: "saved" });
  });

  it("keeps at most eight new cars, the best against similar cars first and then the newest, with three statistics calls at most", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope, { models: [] });
    const fake = fakeListings(h);
    const tenDaysAgo = visorTime(new Date(h.clock.now().getTime() - 10 * DAY));
    // Similar cars for sale for some time: the median the comparison is made against.
    for (let i = 0; i < 12; i += 1) {
      fake.add({
        make: "Honda",
        model: "CR-V",
        year: 2024,
        inventory_type: "used",
        price: 30_000,
        listed_at: tenDaysAgo,
      });
    }
    await makeDue(h, id);
    h.clock.advanceMinutes(30);
    // The cheap one is listed first, so nine newer cars come after it.
    const cheap = fake.add({
      make: "Honda",
      model: "CR-V",
      year: 2024,
      inventory_type: "used",
      price: 24_000,
    });
    const groups = [
      ["CR-V", 2023],
      ["Civic", 2024],
      ["Civic", 2022],
      ["CR-V", 2024],
    ] as const;
    for (let i = 0; i < 9; i += 1) {
      h.clock.advanceMinutes(1);
      const [model, year] = groups[i % groups.length] as (typeof groups)[number];
      fake.add({ make: "Honda", model, year, inventory_type: "used", price: 26_000 + i });
    }
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ found: 1 });
    const stats = fake.queries.filter((entry) => entry.kind === "priceStats");
    expect(stats.length).toBeLessThanOrEqual(STATS_CALLS_MAX);
    expect(stats.length).toBe(3);
    for (const entry of stats) {
      // Similar cars are of one make, model and year, of the same class, in the search's radius.
      expect(entry.query).toMatchObject({
        makes: ["Honda"],
        inventory: ["used", "certified"],
        postalCode: "33101",
        radiusMiles: 50,
        priceMax: null,
        colors: [],
      });
      expect(entry.query.models).toHaveLength(1);
      expect(entry.query.years).toHaveLength(1);
    }
    const [event] = await alertsHandled(h);
    expect(event?.items).toHaveLength(8);
    // Every fresh car is kept: the two the event had no room for are the search's backlog.
    const cars = await carsOf(h, id);
    expect(cars).toHaveLength(10);
    expect(cars.every((car) => car.status === "considered" && car.origin === "check")).toBe(true);
    const first = cars.find((car) => car.id === event?.items[0]?.listingId);
    expect(first).toMatchObject({ vin: cheap.vin, similarMedian: 30_000 });
    expect(first?.similarCount).toBeGreaterThanOrEqual(10);
    // The costs went on the ledger against this buyer and this search.
    const calls = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(listingCalls).where(eq(listingCalls.searchId, id)),
    );
    expect(calls.map((entry) => entry.kind).sort()).toEqual([
      "price_stats",
      "price_stats",
      "price_stats",
      "search",
    ]);
  });

  it("offers new cars without a comparison when the statistics call fails, and keeps the check", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    h.clock.advanceMinutes(1);
    const car = fakeListings(h).add({ make: "Honda", model: "CR-V", inventory_type: "used" });
    const fake = fakeListings(h);
    fake.priceStats = async (query) => {
      fake.queries.push({ kind: "priceStats", query });
      throw new ListingSearchError("the stand-in's statistics are down");
    };
    const logged: string[] = [];
    expect(await checkFor(h, new FakePace(), (line) => logged.push(line)).run()).toMatchObject({
      checked: 1,
      found: 1,
      failed: 0,
    });
    expect(fake.queries.filter((entry) => entry.kind === "priceStats")).toHaveLength(1);
    const [row] = await carsOf(h, id);
    expect(row).toMatchObject({ vin: car.vin, status: "considered", similarCount: null });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([{ listingId: row?.id, kind: "new" }]);
    expect(await searchRow(h, id)).toMatchObject({ failedChecks: 0, lastCheckedAt: h.clock.now() });
    expect(logged).toEqual([]);
  });

  it("offers new cars without a comparison when the statistics' count is past what the column holds, and keeps the check", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    h.clock.advanceMinutes(1);
    const car = fakeListings(h).add({ make: "Honda", model: "CR-V", inventory_type: "used" });
    const fake = fakeListings(h);
    // 2^31, one past the Postgres integer similar_count is.
    fake.priceStats = async (query) => {
      fake.queries.push({ kind: "priceStats", query });
      return {
        data: { count: 2_147_483_648, median: 25_000 },
        usageClass: "facet_counts",
        costMicros: 3_000,
      };
    };
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 1, failed: 0 });
    const [row] = await carsOf(h, id);
    expect(row).toMatchObject({ vin: car.vin, status: "considered", similarCount: null });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([{ listingId: row?.id, kind: "new" }]);
  });

  it("never skips a car it found: the ninth of nine is offered once the eight before it are settled, and none twice", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    const added: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      h.clock.advanceMinutes(1);
      added.push(
        fakeListings(h).add({
          make: "Honda",
          model: "CR-V",
          year: 2023,
          inventory_type: "used",
          price: 25_000,
        }).vin,
      );
    }
    const check = checkFor(h);
    expect(await check.run()).toMatchObject({ found: 1 });
    const first = (await alertsHandled(h)).at(-1)?.items ?? [];
    expect(first).toHaveLength(8);
    const cars = await carsOf(h, id);
    const idOf = (vin: string) => cars.find((car) => car.vin === vin)?.id;
    // With no figure against similar cars, the newest first: the oldest waits.
    expect(first.map((item) => item.listingId)).toEqual([...added].reverse().slice(0, 8).map(idOf));
    expect(cars).toHaveLength(9);

    // An alert settles the eight: two shown, six left out. The next check offers the ninth.
    await scope.run((tx) =>
      markListingsShown(
        tx,
        first.slice(0, 2).map((item, at) => ({ id: item.listingId, price: 25_000, seq: at + 1 })),
        h.clock.now(),
      ),
    );
    await scope.run((tx) =>
      markListingsPassed(
        tx,
        first.slice(2).map((item) => item.listingId),
      ),
    );
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([
      { listingId: idOf(added[0] as string), kind: "new" },
    ]);

    // Once it is settled too, nothing is offered again.
    await scope.run((tx) => markListingsPassed(tx, [idOf(added[0] as string) ?? ""]));
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect(await alertsHandled(h)).toHaveLength(2);
  });

  it("reads further pages while more new cars matched, and logs one fixed line past its bound", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    for (let i = 0; i < 60; i += 1) {
      fakeListings(h).add({ make: "Honda", model: "CR-V" });
    }
    const logged: string[] = [];
    const check = checkFor(h, new FakePace(), (line) => logged.push(line));
    await check.run();
    expect(newestAsked(h).map((entry) => entry.query.offset ?? 0)).toEqual([0, 45]);
    expect(await carsOf(h, id)).toHaveLength(60);
    expect(logged).toEqual([]);

    // More than a check reads: three pages, the newest NEW_CARS_MOST kept, and one line.
    h.clock.advanceMinutes(60);
    for (let i = 0; i < NEW_CARS_MOST + 10; i += 1) {
      fakeListings(h).add({ make: "Honda", model: "CR-V" });
    }
    await makeDue(h, id);
    await check.run();
    expect(
      newestAsked(h)
        .slice(2)
        .map((entry) => entry.query.offset ?? 0),
    ).toEqual([0, 45, 90]);
    expect(await carsOf(h, id)).toHaveLength(60 + NEW_CARS_MOST);
    expect(logged).toEqual([TOO_MANY_NEW_LINE]);
  });

  it("keeps room in the recheck for the backlog, however many cars the buyer was shown", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const fake = fakeListings(h);
    const longAgo = visorTime(new Date(h.clock.now().getTime() - 3 * DAY));
    const row = (vin: string, over: Partial<typeof listings.$inferInsert>) => ({
      customerId: scope.customerId,
      searchId: id,
      provider: "stand-in",
      providerRef: `ref-${vin}`,
      vin,
      year: 2023,
      make: "Honda",
      model: "CR-V",
      price: 25_000,
      expiresAt: new Date(h.clock.now().getTime() + 7 * DAY),
      ...over,
    });
    const shownVins: string[] = [];
    const backlogVins: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      shownVins.push(
        fake.add({
          make: "Honda",
          model: "CR-V",
          listed_at: longAgo,
          price: 25_000,
          price_with_fees: 25_000,
        }).vin,
      );
    }
    for (let i = 0; i < 25; i += 1) {
      backlogVins.push(
        fake.add({
          make: "Honda",
          model: "CR-V",
          listed_at: longAgo,
          price: 25_000,
          price_with_fees: 25_000,
        }).vin,
      );
    }
    await systemRun(h.ambaron.db, async (tx) => {
      await tx.insert(listings).values(
        shownVins.map((vin, at) =>
          row(vin, {
            status: "shown",
            shownAt: new Date(h.clock.now().getTime() - at * MINUTE),
            shownPrice: 25_000,
          }),
        ),
      );
      await tx
        .insert(listings)
        .values(backlogVins.map((vin) => row(vin, { origin: "check", similarCount: 0 })));
    });
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ found: 1 });
    const recheck = fake.queries.filter((entry) => entry.query.vins.length > 0).at(-1)?.query.vins;
    expect(recheck).toHaveLength(100);
    expect(recheck?.filter((vin) => backlogVins.includes(vin))).toHaveLength(20);
    expect(recheck?.slice(0, 80)).toEqual(shownVins.slice(0, 80));
    const items = (await alertsHandled(h)).at(-1)?.items ?? [];
    expect(items).toHaveLength(8);
    expect(items.every((item) => item.kind === "new")).toBe(true);
    // The backlog the recheck had no room for this time stays as it was.
    const cars = await carsOf(h, id);
    const waiting = cars.filter((car) => backlogVins.includes(car.vin));
    expect(waiting.every((car) => car.status === "considered")).toBe(true);
  });

  it("rechecks a car a change carried over as one shown: a drop from the price the buyer saw, and never news", async () => {
    const SEARCH_ID = { value: "" };
    const h = harness(database, {
      script: searchScript({
        "find me a cr-v": once("save_search", CRV),
        "any price": (_request, outputs) =>
          outputs.length === 0
            ? [call("change_search", { search_id: SEARCH_ID.value, price_max: 50_000 })]
            : undefined,
      }),
    });
    const { phone, scope } = await greetedBuyer(h);
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    await says(h, phone, "find me a cr-v");
    const [first] = await searchesOf(h, scope);
    SEARCH_ID.value = first?.id ?? "";
    h.clock.advanceMinutes(5);
    await says(h, phone, "any price");
    const changed = (await searchesOf(h, scope)).find((row) => row.replaces === first?.id);
    expect(changed?.status).toBe("active");
    const id = changed?.id ?? "";
    const carried = (await carsOf(h, id)).find((row) => row.shownSeq === 1);
    expect(carried).toMatchObject({ status: "shown", origin: "saved" });
    const seenAt = carried?.shownPrice ?? 0;
    // The price falls by $500 from the price on the card the buyer was shown under the old search.
    fakeListings(h).setPrice(carried?.vin ?? "", seenAt - 500);
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 1 });
    const [event] = await alertsHandled(h);
    expect(event?.searchId).toBe(id);
    expect(event?.items).toEqual([{ listingId: carried?.id, kind: "price_drop" }]);
    // None of the new search's first results, carried or not, is news.
    expect(event?.items.some((item) => item.kind === "new")).toBe(false);
    expect((await carsOf(h, id)).find((row) => row.id === carried?.id)).toMatchObject({
      price: seenAt - 500,
      shownPrice: seenAt,
    });
  });

  it("reports a price lower by $300 as a drop until an alert settles it, and one lower by $100 as nothing", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const car = await shownCar(h, scope, id, 25_000);
    const check = checkFor(h);
    fakeListings(h).setPrice(car.vin, 24_900);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    // The stored price follows the provider's.
    expect((await carsOf(h, id))[0]).toMatchObject({ price: 24_900, shownPrice: 25_000 });

    h.clock.advanceMinutes(60);
    fakeListings(h).setPrice(car.vin, 24_700);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([
      { listingId: car.id, kind: "price_drop" },
    ]);

    // The alert run said nothing (the scripted model has no answer for it), so the drop is
    // still unsettled and the next check reports it again.
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    expect(await alertsHandled(h)).toHaveLength(2);
    expect((await carsOf(h, id))[0]).toMatchObject({ price: 24_700, shownPrice: 25_000 });

    // An alert that left it out moves the shown price to the price now: then it is not
    // reported again until the price falls by enough from there.
    await scope.run((tx) => markDropsPassed(tx, [car.id]));
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect(await alertsHandled(h)).toHaveLength(2);
  });

  it("refreshes a shown car's dealer fee and how the listing shows it from the recheck, and reports neither as news", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const car = await shownCar(h, scope, id, 25_000);
    expect((await carsOf(h, id))[0]).toMatchObject({
      estimatedDealerFees: null,
      feeDisclosure: "not_disclosed",
    });
    const check = checkFor(h);
    fakeListings(h).setFees(car.vin, { estimated_dealer_fees: 999, fee_disclosure: "added" });
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]).toMatchObject({
      estimatedDealerFees: 999,
      feeDisclosure: "added",
      shownPrice: 25_000,
    });

    // The dealer stops giving a figure: the row follows the provider back to none.
    h.clock.advanceMinutes(60);
    fakeListings(h).setFees(car.vin, { estimated_dealer_fees: null, fee_disclosure: null });
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]).toMatchObject({
      estimatedDealerFees: null,
      feeDisclosure: null,
    });
    expect(await alertsHandled(h)).toEqual([]);
  });

  it("reports a shown car missing from the recheck as gone once it has stayed missing for 20 hours, and leaves it shown until an alert settles it", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const car = await shownCar(h, scope, id);
    const check = checkAllDay(h);
    fakeListings(h).remove(car.vin);
    // Missing from one recheck, 27 hours after it was last seen: only the clock starts.
    h.clock.advanceMinutes(27 * 60);
    const missedAt = h.clock.now();
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]).toMatchObject({ status: "shown", missingSince: missedAt });
    // Missing again a minute short of 20 hours on: not yet gone, and the clock is not moved.
    h.clock.advanceMinutes(20 * 60 - 1);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]?.missingSince).toEqual(missedAt);
    // At 20 hours: gone.
    h.clock.advanceMinutes(1);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([{ listingId: car.id, kind: "gone" }]);
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
    const rechecks = fakeListings(h).queries.filter((entry) => entry.query.vins.length > 0);
    expect(rechecks.at(-1)?.query.vins).toEqual([car.vin]);

    // No alert settled it, so the next check reports it again.
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    expect(await alertsHandled(h)).toHaveLength(2);

    // Once it is settled as gone, it is not reported again.
    await scope.run((tx) => markListingsGone(tx, [car.id]));
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect(await alertsHandled(h)).toHaveLength(2);
    expect((await carsOf(h, id))[0]?.status).toBe("gone");
  });

  it("only starts the clock when a search paused for three days first misses a car, clears it when the car is back, and reports it gone once it has stayed missing", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const car = await shownCar(h, scope, id);
    const hidden = hideFrom(h);
    const check = checkAllDay(h);
    const setStatus = (status: "active" | "paused") =>
      systemRun(h.ambaron.db, (tx) =>
        tx.update(searches).set({ status }).where(eq(searches.id, id)),
      );
    await setStatus("paused");
    h.clock.advanceMinutes(3 * 24 * 60);
    await setStatus("active");
    // Every row was last seen three days ago; one answer that leaves the car out says nothing.
    hidden.add(car.vin);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]).toMatchObject({
      status: "shown",
      missingSince: h.clock.now(),
    });

    // Back in the next answer: the clock is cleared.
    hidden.delete(car.vin);
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]?.missingSince).toBeNull();

    // Missing again: a new clock, and gone only 20 hours after it started.
    hidden.add(car.vin);
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    h.clock.advanceMinutes(20 * 60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    expect(await alertsHandled(h)).toHaveLength(1);
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([{ listingId: car.id, kind: "gone" }]);
  });

  it("reports every shown car of a search when two rechecks 20 hours apart both return nothing", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const cars = [
      await shownCar(h, scope, id),
      await shownCar(h, scope, id),
      await shownCar(h, scope, id),
    ];
    // All three went: the recheck returns nothing, and the newest pages do not have them.
    const hidden = hideFrom(h);
    for (const car of cars) {
      hidden.add(car.vin);
    }
    const check = checkAllDay(h);
    h.clock.advanceMinutes(24 * 60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id)).every((row) => row.missingSince !== null)).toBe(true);
    h.clock.advanceMinutes(20 * 60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    const items = (await alertsHandled(h)).at(-1)?.items ?? [];
    expect(items.every((item) => item.kind === "gone")).toBe(true);
    expect(items.map((item) => item.listingId).sort()).toEqual(cars.map((car) => car.id).sort());
  });

  it("neither offers nor passes a backlog car one recheck missed, and offers it again when it is back", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    const car = fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const check = checkAllDay(h);
    // Found and offered; the alert run settles nothing, so it waits as the backlog.
    expect(await check.run()).toMatchObject({ found: 1 });
    const [row] = await carsOf(h, id);
    expect(row).toMatchObject({ vin: car.vin, status: "considered", origin: "check" });

    const hidden = hideFrom(h);
    hidden.add(car.vin);
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]).toMatchObject({
      status: "considered",
      missingSince: h.clock.now(),
    });

    hidden.delete(car.vin);
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ found: 1 });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([{ listingId: row?.id, kind: "new" }]);
    expect((await carsOf(h, id))[0]).toMatchObject({ status: "considered", missingSince: null });

    // Missing from two rechecks 20 hours apart, it is passed.
    hidden.add(car.vin);
    h.clock.advanceMinutes(60);
    await makeDue(h, id);
    await check.run();
    h.clock.advanceMinutes(20 * 60);
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]?.status).toBe("passed");
  });

  it("does not store a fresh car the provider lists as not for sale", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    const fake = fakeListings(h);
    const sold = fake.add({ make: "Honda", model: "CR-V" });
    fake.remove(sold.vin);
    fake.addRaw({ ...sold, inventory_status: "sold" });
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 0 });
    expect(await carsOf(h, id)).toEqual([]);
  });

  it("reports a car the recheck finds no longer for sale as gone", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const shown = await shownCar(h, scope, id);
    const held = fakeListings(h)
      .all()
      .find((entry) => entry.vin === shown.vin);
    fakeListings(h).remove(shown.vin);
    fakeListings(h).add({ ...held, vin: shown.vin, inventory_status: "sold" });
    await makeDue(h, id);
    await checkFor(h).run();
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([{ listingId: shown.id, kind: "gone" }]);
  });

  it("changes nothing stored but its count when the provider fails, and logs the third failure in a row once", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    const car = await shownCar(h, scope, id);
    const logged: string[] = [];
    const check = checkFor(h, new FakePace(), (line) => logged.push(line));
    const before = await carsOf(h, id);
    fakeListings(h).mode = "fail";
    for (let i = 1; i <= 4; i += 1) {
      await makeDue(h, id);
      expect(await check.run()).toMatchObject({ failed: 1 });
      expect(await searchRow(h, id)).toMatchObject({ failedChecks: i, lastCheckedAt: null });
      h.clock.advanceMinutes(60);
    }
    expect(logged).toEqual([FAILING_LINE]);
    expect(await carsOf(h, id)).toEqual(before);
    expect(await alertsHandled(h)).toEqual([]);
    fakeListings(h).mode = "ok";
    await makeDue(h, id);
    expect(await check.run()).toMatchObject({ checked: 1 });
    expect((await searchRow(h, id))?.failedChecks).toBe(0);
    expect(car.vin).toBeTruthy();
  });

  it("runs for no search that is not active, and for no buyer who turned unasked texts off", async () => {
    const { h, scope } = await setup();
    const paused = await runningSearch(h, scope, { status: "paused" });
    const other = await greetedBuyer(h);
    const off = await runningSearch(h, other.scope);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, other.scope.customerId)),
    );
    await makeDue(h, paused);
    await makeDue(h, off);
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const asked = fakeListings(h).queries.length;
    expect(await checkFor(h).run()).toMatchObject({ checked: 0, found: 0, failed: 0, held: 0 });
    expect(fakeListings(h).queries.length).toBe(asked);
    expect((await searchRow(h, paused))?.checkCount).toBe(0);
    expect((await searchRow(h, off))?.checkCount).toBe(0);
    expect(await alertsHandled(h)).toEqual([]);
  });

  it("holds a free buyer to one checked search, and checks a second on a paid plan", async () => {
    const { h, scope } = await setup();
    const oldest = await runningSearch(h, scope);
    h.clock.advanceMinutes(1);
    const second = await runningSearch(h, scope, { models: ["Civic"] });
    await makeDue(h, oldest);
    await makeDue(h, second);
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, held: 1 });
    expect(newestAsked(h)).toHaveLength(1);
    expect(newestAsked(h)[0]?.query.models).toEqual(["CR-V"]);
    // The held one is moved on to its next time all the same.
    expect((await searchRow(h, second))?.checkCount).toBe(1);
    await setPlan(h, scope, "owner_small");
    await makeDue(h, oldest);
    await makeDue(h, second);
    expect(await checkFor(h).run()).toMatchObject({ checked: 2, held: 0 });
  });

  it("sets the next check from the plan and the buyer's clock at the moment of the check, across a daylight-saving change", async () => {
    const { h, scope } = await setup();
    // Saturday 31 October 2026, 9:30 in New York, still on daylight saving time.
    advanceTo(h, "2026-10-31T13:30:00.000Z");
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await makeDue(h, id);
    await checkFor(h).run();
    // Sunday's 9:00 in New York is an hour later in UTC.
    expect((await searchRow(h, id))?.nextCheckAt?.toISOString()).toBe("2026-11-01T14:00:00.000Z");
    // A buyer on a paid plan who moved to Los Angeles: the plan and the clock are read at the check.
    await setPlan(h, scope, "owner_small");
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ timezone: "America/Los_Angeles" })
        .where(eq(customers.id, scope.customerId)),
    );
    advanceTo(h, "2026-11-01T14:00:00.000Z");
    await checkFor(h).run();
    // 6:00 in Los Angeles; the next is 9:00 there.
    expect((await searchRow(h, id))?.nextCheckAt?.toISOString()).toBe(
      nextCheckAt(h.clock.now(), {
        times: [
          { hour: 9, minute: 0 },
          { hour: 18, minute: 0 },
        ],
        timezone: "America/Los_Angeles",
        searchId: id,
      }).toISOString(),
    );
    expect((await searchRow(h, id))?.nextCheckAt?.toISOString()).toBe("2026-11-01T17:00:00.000Z");
  });

  it("keeps to eight requests in any ten seconds across all searches", async () => {
    const { h, scope } = await setup();
    for (let i = 0; i < 5; i += 1) {
      const other = await greetedBuyer(h);
      const id = await runningSearch(h, other.scope);
      await shownCar(h, other.scope, id);
      await makeDue(h, id);
    }
    expect(scope).toBeDefined();
    const pace = new FakePace();
    const pass = await checkFor(h, pace).run();
    expect(pass.checked).toBe(5);
    // Five checks of two requests each: the ninth waited for the first to be ten seconds old.
    expect(pace.waits).toEqual([10_000]);
  });

  it("asks for cars listed since the last check, less an overlap of three hours, and never before an hour ahead of the save", async () => {
    const { h, scope } = await setup();
    expect(OVERLAP_MS).toBe(3 * HOUR);
    expect(SAVE_LOOK_BACK_MS).toBe(HOUR);
    const id = await runningSearch(h, scope);
    const made = (await searchRow(h, id))?.createdAt.getTime() ?? 0;
    // The first check, and one whose last check was at the save: the save's floor holds.
    for (let i = 0; i < 2; i += 1) {
      await makeDue(h, id);
      await checkFor(h).run();
      expect(newestAsked(h).at(-1)?.query.listedAfter?.getTime()).toBe(made - HOUR);
      h.clock.advanceMinutes(24 * 60);
    }
    // Past the floor, the overlap.
    await makeDue(h, id);
    await checkFor(h).run();
    expect(newestAsked(h).at(-1)?.query.listedAfter?.getTime()).toBe(
      h.clock.now().getTime() - 24 * HOUR - 3 * HOUR,
    );
    expect(MINUTE).toBe(60_000);
  });

  it("does not offer a car the save passed over as new, and finds one listed half an hour before the save that the provider showed later", async () => {
    const h = harness(database, {
      script: searchScript({ "find me a cr-v": once("save_search", CRV) }),
    });
    const { phone, scope } = await greetedBuyer(h);
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const fake = fakeListings(h);
    const saveAt = h.clock.now().getTime();
    const listedAt = (minutes: number) => visorTime(new Date(saveAt - minutes * MINUTE));
    // Two hours before the save, and older than the first results it keeps.
    const passedOver = fake.add({ make: "Honda", model: "CR-V", listed_at: listedAt(120) });
    for (let i = 0; i < FIRST_RESULTS + 2; i += 1) {
      fake.add({ make: "Honda", model: "CR-V", listed_at: listedAt(100 - i * 3) });
    }
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const id = search?.id ?? "";
    const saved = await carsOf(h, id);
    expect(saved).toHaveLength(FIRST_RESULTS);
    expect(saved.some((car) => car.vin === passedOver.vin)).toBe(false);

    // Listed half an hour before the save, and returned by the provider only after it.
    h.clock.advanceMinutes(5);
    const late = fake.add({ make: "Honda", model: "CR-V", listed_at: listedAt(30) });
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 1 });
    expect(newestAsked(h).at(-1)?.query.listedAfter?.getTime()).toBe(saveAt - SAVE_LOOK_BACK_MS);
    const cars = await carsOf(h, id);
    const row = cars.find((car) => car.vin === late.vin);
    expect(row).toMatchObject({ status: "considered", origin: "check" });
    expect(cars.some((car) => car.vin === passedOver.vin)).toBe(false);
    const [event] = await alertsHandled(h);
    expect(event).toMatchObject({ items: [{ listingId: row?.id, kind: "new" }] });
  });

  it("finds a car the provider shows late, listed two and a half hours before the last check, and keeps it once", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    // Checked a day after the save, so the save's floor is well behind the overlap.
    h.clock.advanceMinutes(24 * 60);
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 0 });
    const lastChecked = (await searchRow(h, id))?.lastCheckedAt;
    expect(lastChecked).toBeTruthy();

    // Listed before the last check, and returned by the provider only now, as a car that
    // appears late would be: with an overlap of one hour no check would ever ask for it.
    h.clock.advanceMinutes(10);
    const late = fakeListings(h).add({
      make: "Honda",
      model: "CR-V",
      listed_at: visorTime(new Date((lastChecked?.getTime() ?? 0) - 2.5 * HOUR)),
    });
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, found: 1 });
    const [event] = await alertsHandled(h);
    const row = (await carsOf(h, id)).find((car) => car.vin === late.vin);
    expect(row).toMatchObject({ status: "considered", origin: "check" });
    expect(event).toMatchObject({ items: [{ listingId: row?.id, kind: "new" }] });

    // The next check reads it again inside the overlap, and it stays one row.
    h.clock.advanceMinutes(10);
    await makeDue(h, id);
    await checkFor(h).run();
    const asked = newestAsked(h).at(-1)?.query.listedAfter?.getTime() ?? 0;
    expect(asked).toBeLessThan((lastChecked?.getTime() ?? 0) - 2.5 * HOUR);
    expect((await carsOf(h, id)).filter((car) => car.vin === late.vin)).toHaveLength(1);
  });

  it("reads the plan and the switch for unasked texts when it claims, not when the pass began", async () => {
    const { h, scope } = await setup();
    await setPlan(h, scope, "owner_small");
    const first = await runningSearch(h, scope);
    h.clock.advanceMinutes(1);
    const second = await runningSearch(h, scope, { models: ["Civic"] });
    // The oldest is due first, so the pass checks it first.
    const dueInOrder = async () => {
      await makeDue(h, second);
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(searches)
          .set({ nextCheckAt: new Date(h.clock.now().getTime() - MINUTE) })
          .where(eq(searches.id, first)),
      );
    };
    await dueInOrder();
    fakeListings(h).add({ make: "Honda", model: "Civic" });
    // While the first is asked about, the buyer goes back to free: one search is checked.
    const fake = fakeListings(h);
    const search = fake.search.bind(fake);
    fake.search = async (query) => {
      if (query.vins.length === 0) {
        await setPlan(h, scope, "free");
      }
      return search(query);
    };
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, held: 1 });
    expect(newestAsked(h).map((entry) => entry.query.models)).toEqual([["CR-V"]]);
    expect((await searchRow(h, second))?.lastCheckedAt).toBeNull();

    // And once the buyer texts stop while the first is asked about, the second is not asked.
    await setPlan(h, scope, "owner_small");
    fake.search = async (query) => {
      if (query.vins.length === 0) {
        await systemRun(h.ambaron.db, (tx) =>
          tx
            .update(customers)
            .set({ unaskedOffAt: h.clock.now() })
            .where(eq(customers.id, scope.customerId)),
        );
      }
      return search(query);
    };
    h.clock.advanceMinutes(60);
    await dueInOrder();
    expect(await checkFor(h).run()).toMatchObject({ checked: 1, held: 1, found: 0 });
    expect(newestAsked(h)).toHaveLength(2);
    expect(await alertsHandled(h)).toEqual([]);
  });

  it("keeps last_checked_at for a search paused while the provider was asked, and finds its cars after the resume", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    const car = fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const fake = fakeListings(h);
    const search = fake.search.bind(fake);
    fake.search = async (query) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(searches).set({ status: "paused" }).where(eq(searches.id, id)),
      );
      return search(query);
    };
    await checkFor(h).run();
    expect(await carsOf(h, id)).toEqual([]);
    expect((await searchRow(h, id))?.lastCheckedAt).toBeNull();

    // A day later the buyer resumes it, and the first check after finds the car.
    fake.search = search;
    h.clock.advanceMinutes(24 * 60);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ status: "active" }).where(eq(searches.id, id)),
    );
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ found: 1 });
    const found = (await carsOf(h, id)).find((row) => row.vin === car.vin);
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([{ listingId: found?.id, kind: "new" }]);
  });

  it("writes nothing for a check another pass claimed while the provider was asked", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const fake = fakeListings(h);
    const search = fake.search.bind(fake);
    // Another pass moves check_count on, as its claim would.
    const overtake = () =>
      systemRun(h.ambaron.db, (tx) =>
        tx
          .update(searches)
          .set({ checkCount: sql`${searches.checkCount} + 1` })
          .where(eq(searches.id, id)),
      );
    fake.search = async (query) => {
      await overtake();
      return search(query);
    };
    await checkFor(h).run();
    expect(await carsOf(h, id)).toEqual([]);
    expect(await alertsHandled(h)).toEqual([]);
    expect(await searchRow(h, id)).toMatchObject({ lastCheckedAt: null, failedChecks: 0 });

    // Nor does a failed check that was overtaken count a failure.
    fake.mode = "fail";
    fake.search = async (query) => {
      await overtake();
      return search(query);
    };
    await makeDue(h, id);
    expect(await checkFor(h).run()).toMatchObject({ failed: 1 });
    expect(await searchRow(h, id)).toMatchObject({ lastCheckedAt: null, failedChecks: 0 });
  });

  it("stores nothing and reports nothing for a search ended while the provider was asked", async () => {
    const { h, scope } = await setup();
    const id = await runningSearch(h, scope);
    await makeDue(h, id);
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const fake = fakeListings(h);
    const search = fake.search.bind(fake);
    fake.search = async (query) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(searches).set({ status: "ended" }).where(eq(searches.id, id)),
      );
      return search(query);
    };
    await checkFor(h).run();
    expect(await carsOf(h, id)).toEqual([]);
    expect(await alertsHandled(h)).toEqual([]);
    const shown = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(listings)
        .where(and(eq(listings.searchId, id))),
    );
    expect(shown).toEqual([]);
    expect((await searchesOf(h, scope))[0]?.status).toBe("ended");
  });
});
