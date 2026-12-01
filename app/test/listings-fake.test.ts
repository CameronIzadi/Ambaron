// The stand-in listings provider, and how src/app.ts wires a provider and the desk from the
// settings (docs/listings.md, "The stand-in" and "Settings").

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAmbaron } from "../src/app.js";
import { loadConfig, SettingsError } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { ListingDesk } from "../src/listings/desk.js";
import { FAKE_COSTS, FAKE_POSTAL_CODE, FakeListings } from "../src/listings/fake.js";
import { redFlags } from "../src/listings/flags.js";
import { VisorListings } from "../src/listings/visor.js";
import { freshDatabase } from "./helpers.js";
import { listingQuery, MemoryLedger } from "./listing-fixtures.js";

type Fetch = typeof globalThis.fetch;

const NOW = "2026-11-27T15:00:00.000Z";

function standIn() {
  const clock = new ManualClock(NOW);
  const fake = new FakeListings({ clock });
  const desk = new ListingDesk({
    provider: fake,
    ledger: new MemoryLedger(),
    clock,
    dailyBudgetCents: 200,
    photosMinForReal: 4,
  });
  return { clock, fake, desk };
}

describe("the stand-in listings provider", () => {
  it("holds a few dozen made-up cars around one ZIP code, every one of which the desk keeps", async () => {
    const { fake, desk } = standIn();
    expect(fake.all().length).toBeGreaterThanOrEqual(24);
    const found = await desk.search(listingQuery({ postalCode: FAKE_POSTAL_CODE, limit: 100 }));
    expect(found.listings).toHaveLength(fake.all().length);
    expect(found.total).toBe(fake.all().length);
    // Some have real photos, some none, some only a stock picture: the spread rule 10 is for.
    expect(found.listings.some((car) => car.photoUrl !== null)).toBe(true);
    expect(found.listings.some((car) => car.photoCount === 0)).toBe(true);
    expect(found.listings.some((car) => car.photoCount > 0 && car.photoUrl === null)).toBe(true);
  });

  it("filters as a search asks", async () => {
    const { fake } = standIn();
    const answer = await fake.search(
      listingQuery({
        makes: ["honda"],
        models: ["CR-V"],
        years: [2022, 2023, 2024],
        inventory: ["used", "certified"],
        priceMax: 40_000,
        excludeColors: ["White"],
        radiusMiles: 40,
        limit: 100,
      }),
    );
    const rows = answer.data.listings as Record<string, unknown>[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(fake.all().length);
    for (const row of rows) {
      expect(row).toMatchObject({ make: "Honda", model: "CR-V" });
      expect([2022, 2023, 2024]).toContain(row.year);
      expect(["used", "certified"]).toContain(row.inventory_type);
      expect(row.base_exterior_color).not.toBe("White");
      expect(row.distance_miles as number).toBeLessThanOrEqual(40);
    }
    // A row holds the fields Visor would return, and the stand-in's own filters are not among them.
    expect(rows[0]).not.toHaveProperty("transmission");
    expect(rows[0]).not.toHaveProperty("features");
  });

  it("orders by price, by distance and newest first, and holds to the limit", async () => {
    const { fake } = standIn();
    const prices = (
      (await fake.search(listingQuery({ sort: "price", limit: 100 }))).data.listings as {
        price: number;
      }[]
    ).map((row) => row.price);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    const listed = (
      (await fake.search(listingQuery({ sort: "newest", limit: 5 }))).data.listings as {
        listed_at: string;
      }[]
    ).map((row) => row.listed_at);
    expect(listed).toHaveLength(5);
    expect(listed).toEqual([...listed].sort().reverse());
  });

  it("warns of a make or model that matches no car", async () => {
    const { desk } = standIn();
    const found = await desk.search(listingQuery({ models: ["CX-55"] }));
    expect(found.listings).toEqual([]);
    expect(found.warnings).toEqual(["No listings match model CX-55"]);
  });

  it("lets a test add a car, change a price and remove a car, on a clock it controls", async () => {
    const { fake, desk, clock } = standIn();
    const since = clock.now();
    clock.advanceMinutes(30);
    const added = fake.add({ make: "Honda", model: "CR-V", price: 19_999 });
    const fresh = await desk.search(listingQuery({ listedAfter: since }));
    expect(fresh.listings.map((car) => car.vin)).toEqual([added.vin]);
    expect(fresh.listings[0]?.listedAt).toEqual(clock.now());

    fake.setPrice(added.vin, 18_500);
    const recheck = await desk.search(listingQuery({ vins: [added.vin] }));
    expect(recheck.listings[0]?.price).toBe(18_500);

    fake.remove(added.vin);
    expect((await desk.search(listingQuery({ vins: [added.vin] }))).listings).toEqual([]);
  });

  it("gives its made-up cars a fixed spread of dealer fees, which the desk keeps", async () => {
    const { fake, desk } = standIn();
    const cars = fake.all();
    const spread: Record<string, number> = {};
    for (const car of cars) {
      const key = `${car.fee_disclosure} ${car.estimated_dealer_fees ?? "none"}`;
      spread[key] = (spread[key] ?? 0) + 1;
    }
    expect(spread).toEqual({
      "not_disclosed none": 20,
      "not_disclosed 799": 2,
      "added 1299": 4,
      "added 999": 3,
      "added none": 2,
      "itemized none": 5,
      "included none": 3,
      "no_dealer_fees none": 3,
    });
    // Most say nothing of their fees, and a car that lists them is one whose price with fees
    // is above its price; no other car's is.
    expect(cars.filter((car) => car.fee_disclosure === "not_disclosed").length).toBeGreaterThan(
      cars.length / 2,
    );
    for (const car of cars) {
      expect(car.fee_disclosure === "itemized", car.id).toBe(car.price_with_fees > car.price);
    }
    // The first Honda CR-V results around the ZIP code, newest first, which the demo and the
    // tests may rely on.
    const crv = await desk.search(
      listingQuery({ postalCode: FAKE_POSTAL_CODE, makes: ["Honda"], models: ["CR-V"] }),
    );
    expect(
      crv.listings.map((car) => [car.ref.slice(0, 8), car.feeDisclosure, car.estimatedDealerFees]),
    ).toEqual([
      ["fake0000", "itemized", null],
      ["fake0035", "no_dealer_fees", null],
      ["fake0014", "added", 1_299],
      ["fake0028", "not_disclosed", null],
      ["fake0007", "added", 999],
      ["fake0021", "included", null],
    ]);
    // The same every time.
    expect(new FakeListings({ clock: new ManualClock(NOW) }).all()).toEqual(cars);
  });

  it("gives most made-up cars a stock number and some none, which the desk keeps", async () => {
    const { fake, desk } = standIn();
    const cars = fake.all();
    const without = cars.filter((car) => car.stock_number === null);
    expect(without.length).toBeGreaterThan(0);
    expect(without.length).toBeLessThan(cars.length / 2);
    const found = await desk.search(listingQuery({ postalCode: FAKE_POSTAL_CODE, limit: 100 }));
    for (const car of found.listings) {
      const made = cars.find((one) => one.vin === car.vin);
      expect(car.stockNumber, car.vin).toBe(made?.stock_number ?? null);
    }
    expect(found.listings.some((car) => car.stockNumber === null)).toBe(true);
    expect(found.listings.some((car) => car.stockNumber !== null)).toBe(true);
  });

  it("adds a car that says nothing of its fees unless a test gives them, and changes them on request", async () => {
    const { fake, desk } = standIn();
    const plain = fake.add({ make: "Honda", model: "CR-V" });
    expect(plain).toMatchObject({ estimated_dealer_fees: null, fee_disclosure: "not_disclosed" });
    const given = fake.add({ estimated_dealer_fees: 1_299, fee_disclosure: "added" });
    const [stored] = (await desk.search(listingQuery({ vins: [given.vin] }))).listings;
    expect(stored).toMatchObject({ estimatedDealerFees: 1_299, feeDisclosure: "added" });
    fake.setFees(given.vin, { fee_disclosure: "itemized", estimated_dealer_fees: null });
    const [changed] = (await desk.search(listingQuery({ vins: [given.vin] }))).listings;
    expect(changed).toMatchObject({ estimatedDealerFees: null, feeDisclosure: "itemized" });
    fake.setFees(given.vin, { estimated_dealer_fees: 999 });
    expect(fake.all().find((car) => car.vin === given.vin)).toMatchObject({
      estimated_dealer_fees: 999,
      fee_disclosure: "itemized",
    });
  });

  it("gives its made-up cars the red flags their fields make, and lets an added car keep its own days on the market", async () => {
    const { fake, desk, clock } = standIn();
    const found = await desk.search(listingQuery({ postalCode: FAKE_POSTAL_CODE, limit: 100 }));
    const settings = loadConfig({ AMBARON_ENV: "test" } as NodeJS.ProcessEnv);
    const counts: Record<string, number> = {};
    for (const car of found.listings) {
      // No recall is stored and no car has been shown, as on a card before either.
      const flags = redFlags(
        {
          ...car,
          recallCount: null,
          recallPark: null,
          similarMedian: null,
          similarCount: null,
          shownPrice: null,
        },
        settings,
        clock.now(),
      );
      for (const flag of flags) {
        counts[flag.code] = (counts[flag.code] ?? 0) + 1;
      }
    }
    // Every made-up Honda CR-V (the 0th, 7th, ... car) is a former rental. Every dealer is in
    // Florida, so the 22 cars whose fee is neither shown nor given as a figure (20 that say
    // not_disclosed and 2 that say added) are flagged for it; the 2 not_disclosed with a figure of
    // $799 are not. No fee is above the typical range, no title is branded or unknown, and none
    // has been listed long.
    expect(counts).toEqual({ rental: 6, fee_not_listed: 22 });
    const kept = fake.add({ make: "Honda", model: "CR-V", days_on_market: 97 });
    const [stored] = (await desk.search(listingQuery({ vins: [kept.vin] }))).listings;
    expect(stored?.daysOnMarket).toBe(97);
    const counted = fake.add({ make: "Honda", model: "CR-V" });
    const [fresh] = (await desk.search(listingQuery({ vins: [counted.vin] }))).listings;
    expect(fresh?.daysOnMarket).toBe(0);
  });

  it("works out the median price of what a query matches", async () => {
    const clock = new ManualClock(NOW);
    const fake = new FakeListings({ clock, cars: [] });
    for (const price of [20_000, 22_000, 30_000]) {
      fake.add({ make: "Honda", model: "CR-V", price });
    }
    fake.add({ make: "Toyota", model: "RAV4", price: 99_000 });
    const answer = await fake.priceStats(listingQuery({ makes: ["Honda"] }));
    expect(answer.data).toEqual({ count: 3, median: 22_000 });
    fake.add({ make: "Honda", model: "CR-V", price: 24_000 });
    expect((await fake.priceStats(listingQuery({ makes: ["Honda"] }))).data.median).toBe(23_000);
  });

  it("reports Visor's costs, so that the cap can be tested", async () => {
    const { fake } = standIn();
    const search = await fake.search(listingQuery());
    const stats = await fake.priceStats(listingQuery());
    expect([search.usageClass, search.costMicros]).toEqual(["listing_search", FAKE_COSTS.search]);
    expect([stats.usageClass, stats.costMicros]).toEqual(["facet_counts", FAKE_COSTS.priceStats]);
    expect(FAKE_COSTS).toEqual({ search: 2_000, priceStats: 3_000 });
  });

  it("can be told to fail, or to be busy", async () => {
    const { fake, desk } = standIn();
    fake.mode = "fail";
    await expect(desk.search(listingQuery())).rejects.toThrow("told to fail");
    fake.mode = "busy";
    await expect(desk.search(listingQuery())).rejects.toThrow("busy");
  });
});

describe("wiring listings from the settings", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  const settings = (extra: Record<string, string>) =>
    loadConfig({
      AMBARON_ENV: "test",
      PUBLIC_BASE_URL: "https://ambaron.test",
      ...extra,
    } as NodeJS.ProcessEnv);

  it("uses the stand-in outside production when LISTINGS is unset", () => {
    const ambaron = createAmbaron(settings({}), { database });
    expect(ambaron.fakeListings).toBeInstanceOf(FakeListings);
    expect(ambaron.listings.connected).toBe(true);
  });

  it("uses Visor when it is configured, with the stand-in nowhere", async () => {
    const seen: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ data: [], pagination: { total: 0 }, meta: {} }), {
        status: 200,
        headers: { "X-Usage-Class": "listing_search", "X-Usage-Cost-Micros": "2000" },
      });
    }) as Fetch;
    const ambaron = createAmbaron(
      settings({
        LISTINGS: "visor",
        VISOR_API_KEY: "vk_test_0123456789abcdef",
        VISOR_BASE_URL: "https://visor.example.test/v1",
      }),
      { database, fetch },
    );
    expect(ambaron.fakeListings).toBeUndefined();
    const desk = ambaron.listings as unknown as { deps: { provider: unknown } };
    expect(desk.deps.provider).toBeInstanceOf(VisorListings);
    await ambaron.listings.search(listingQuery());
    expect(seen[0]).toMatch(/^https:\/\/visor\.example\.test\/v1\/listings\?/);
  });

  it("has no listings in production unless Visor is configured, and never the stand-in", () => {
    const production = {
      AMBARON_ENV: "production",
      PUBLIC_BASE_URL: "https://ambaron.test",
      DATABASE_URL: "postgres://ambaron:x@db.ambaron.test/ambaron",
      AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    expect(() => loadConfig({ ...production, LISTINGS: "stand-in" } as NodeJS.ProcessEnv)).toThrow(
      new SettingsError("production needs LISTINGS to be visor or unset"),
    );
    // Settings that got past loadConfig are refused again where the provider is wired.
    const forced = {
      ...settings({}),
      AMBARON_ENV: "production" as const,
      LISTINGS: "stand-in" as const,
    };
    expect(() => createAmbaron(forced, { database, adapters: { messaging: {} as never } })).toThrow(
      "production needs LISTINGS to be visor or unset",
    );
    const off = createAmbaron(
      { ...settings({}), AMBARON_ENV: "production" as const },
      { database, adapters: { messaging: {} as never } },
    );
    expect(off.fakeListings).toBeUndefined();
    expect(off.listings.connected).toBe(false);
  });
});
