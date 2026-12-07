// Where the recalls desk is asked (docs/recalls.md, "Where the lookups are made"): at a save
// or change of a paying buyer's search, for the read-back's cards, and at a paying buyer's scheduled
// check, for the cars it will offer or tell of that have no answer yet. A Free buyer costs no
// lookup, an answer is stored once and never asked for again, and a lookup that could not be
// made fails neither the save nor the check. The check looks across customers, so each test has
// a database of its own.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeTool, keyMaker, type ToolContext } from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { listings, runs, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import type { FakeRecalls } from "../src/recalls/fake.js";
import { freshDatabase, type Harness, harness, refusal } from "./helpers.js";
import {
  CRV,
  carsOf,
  checkFor,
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

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

function withSearch(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    script: searchScript({ "find me a cr-v": once("save_search", CRV) }),
    settings,
  });
}

function recallsOf(h: Harness): FakeRecalls {
  if (!h.ambaron.fakeRecalls) {
    throw new Error("the harness should have the stand-in recalls provider");
  }
  return h.ambaron.fakeRecalls;
}

/** The recall columns of each stored car of a search, by model year, oldest year first. */
async function recallColumns(h: Harness, searchId: string) {
  const rows = await carsOf(h, searchId);
  return rows
    .map((row) => ({
      year: row.year,
      vin: row.vin,
      recallCount: row.recallCount,
      recallPark: row.recallPark,
      checked: row.recallsCheckedAt !== null,
    }))
    .sort((a, b) => a.year - b.year || (a.vin < b.vin ? -1 : 1));
}

/** A paying buyer who has been greeted, with a 2019 CR-V added so that one group holds two cars. */
async function plusBuyer(h: Harness): Promise<{ phone: string; scope: Scope }> {
  const buyer = await greetedBuyer(h);
  await setPlan(h, buyer.scope, "owner_small");
  return buyer;
}

describe("a save or a change of a paying buyer's search", () => {
  it("looks up each distinct model year of the read-back's cards once, and stores the answer on every first result of the group", async () => {
    const h = withSearch();
    const { phone, scope } = await plusBuyer(h);
    // The newest three CR-Vs are then this one, the made-up 2019 and the made-up 2024: two
    // groups, with two cars in 2019's.
    fakeListings(h).add({
      year: 2019,
      make: "Honda",
      model: "CR-V",
      trim: "LX",
      price: 21_000,
      price_with_fees: 21_000,
    });
    const before = recallsOf(h).calls;
    await says(h, phone, "find me a cr-v");
    expect(recallsOf(h).queries.slice(before)).toEqual([
      { year: 2019, make: "Honda", model: "CR-V" },
      { year: 2024, make: "Honda", model: "CR-V" },
    ]);
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const columns = await recallColumns(h, search?.id ?? "");
    // The stand-in lists three campaigns for 2019, one with a park warning, and one for 2024.
    expect(columns.filter((row) => row.year === 2019)).toEqual([
      expect.objectContaining({ recallCount: 3, recallPark: true, checked: true }),
      expect.objectContaining({ recallCount: 3, recallPark: true, checked: true }),
    ]);
    expect(columns.filter((row) => row.year === 2024)).toEqual([
      expect.objectContaining({ recallCount: 1, recallPark: false, checked: true }),
    ]);
    // A first result of a group no card was of is stored with no answer.
    for (const row of columns.filter((entry) => entry.year !== 2019 && entry.year !== 2024)) {
      expect(row).toMatchObject({ recallCount: null, recallPark: null, checked: false });
    }
  });

  it.each([
    ["3", 3],
    ["2", 2],
    ["1", 1],
    ["0", 0],
  ] as const)("makes at most RECALL_LOOKUPS_AT_SAVE=%s lookups", async (setting, made) => {
    const h = withSearch({ RECALL_LOOKUPS_AT_SAVE: setting });
    const { phone, scope } = await plusBuyer(h);
    const before = recallsOf(h).calls;
    await says(h, phone, "find me a cr-v");
    // The three cards are three years of CR-V: 2019, 2024 and 2021.
    expect(recallsOf(h).calls - before).toBe(made);
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const checked = (await recallColumns(h, search?.id ?? "")).filter((row) => row.checked);
    expect(checked).toHaveLength(made);
  });

  it("stores a name the safety agency did not match with a null count, so it is not asked again", async () => {
    const h = withSearch();
    const { phone, scope } = await plusBuyer(h);
    recallsOf(h).setAnswer({ year: 2019, make: "Honda", model: "CR-V" }, "not_matched");
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    const columns = await recallColumns(h, search?.id ?? "");
    expect(columns.find((row) => row.year === 2019)).toMatchObject({
      recallCount: null,
      recallPark: null,
      checked: true,
    });
    // Two days on, past the desk's day of cache, the same car drops in price: a check now tells
    // of it, and would look up a car with no answer. The miss is an answer, so it is not asked.
    const [car] = (await carsOf(h, search?.id ?? "")).filter(
      (row) => row.year === 2019 && row.status === "shown",
    );
    expect(car).toBeDefined();
    h.clock.advanceMinutes(2 * 24 * 60);
    fakeListings(h).setPrice(car?.vin ?? "", (car?.price ?? 0) - 1_000);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(searches)
        .set({ nextCheckAt: h.clock.now() })
        .where(eq(searches.id, search?.id ?? "")),
    );
    const before = recallsOf(h).calls;
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ checked: 1, found: 1 });
    expect(recallsOf(h).calls).toBe(before);
    expect(
      (await recallColumns(h, search?.id ?? "")).find((row) => row.year === 2019),
    ).toMatchObject({ recallCount: null, checked: true });
  });

  it("stops at a lookup that could not be made, stores nothing for it, and still saves the search", async () => {
    const h = withSearch();
    const { phone, scope } = await plusBuyer(h);
    recallsOf(h).failNext();
    const before = recallsOf(h).calls;
    await says(h, phone, "find me a cr-v");
    expect(recallsOf(h).calls - before).toBe(1);
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    expect((await recallColumns(h, search?.id ?? "")).filter((row) => row.checked)).toEqual([]);
    // The read-back still went out with its three cards.
    expect(h.messaging.bodies(phone).at(-1)).toContain("\n\n3. ");
  });

  it("makes no lookup for a Free buyer", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    const before = recallsOf(h).calls;
    await says(h, phone, "find me a cr-v");
    expect(recallsOf(h).calls).toBe(before);
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    expect((await recallColumns(h, search?.id ?? "")).filter((row) => row.checked)).toEqual([]);
  });

  it("stores no answer for a buyer who left the paid plan while the statistics were asked", async () => {
    const h = withSearch();
    const { phone, scope } = await plusBuyer(h);
    const fake = fakeListings(h);
    const stats = fake.priceStats.bind(fake);
    const spy = vi.spyOn(fake, "priceStats").mockImplementation(async (query) => {
      await setPlan(h, scope, "free");
      return stats(query);
    });
    try {
      await says(h, phone, "find me a cr-v");
    } finally {
      spy.mockRestore();
    }
    // The plan was read as a paid plan before the provider was asked, so the lookups were made; the
    // transaction read it as Free and stored none of them.
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    expect((await recallColumns(h, search?.id ?? "")).filter((row) => row.checked)).toEqual([]);
    expect(h.messaging.bodies(phone).at(-1)).not.toContain("Flags:");
  });

  it("makes no lookup when the event is tried again and finds its text", async () => {
    const h = withSearch();
    const { scope } = await plusBuyer(h);
    const eventId = randomUUID();
    const ctx = async (): Promise<ToolContext> => ({
      ...(await toolContext(h, scope)),
      recalls: h.ambaron.recalls,
      recallLookupsAtSave: 3,
      nextKey: keyMaker(eventId),
    });
    const args = JSON.stringify({ ...CRV });
    const before = recallsOf(h).calls;
    expect(await executeTool(await ctx(), "save_search", args)).toMatchObject({
      ok: true,
      status: "saved",
    });
    expect(recallsOf(h).calls - before).toBe(3);
    const after = recallsOf(h).calls;
    expect(await executeTool(await ctx(), "save_search", args)).toMatchObject({
      ok: true,
      status: "saved",
    });
    expect(recallsOf(h).calls).toBe(after);
    expect(await searchesOf(h, scope)).toHaveLength(1);
  });

  it("makes no lookup when the tools' context has no cap or no desk", async () => {
    const h = withSearch();
    const { scope } = await plusBuyer(h);
    const before = recallsOf(h).calls;
    const ctx = await toolContext(h, scope);
    expect(ctx.recallLookupsAtSave).toBeUndefined();
    await executeTool(
      { ...ctx, recalls: h.ambaron.recalls },
      "save_search",
      JSON.stringify({ ...CRV }),
    );
    await executeTool(
      { ...(await toolContext(h, scope)), recallLookupsAtSave: 3 },
      "save_search",
      JSON.stringify({ ...CRV, models: ["CR-V"], price_max: 40_000 }),
    );
    expect(recallsOf(h).calls).toBe(before);
  });
});

/** A context for calling a tool directly, beside the harness's own runs. */
async function toolContext(h: Harness, scope: Scope): Promise<ToolContext> {
  const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
  if (!run) {
    throw new Error("the buyer should have had a run");
  }
  return {
    scope,
    trust: "customer",
    runId: run.id,
    eventId: run.eventId,
    conversationId: await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId)),
    clock: h.clock,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    listings: h.ambaron.listings,
    planSettings: h.ambaron.config,
    buyerWords: [],
    nextKey: keyMaker(randomUUID()),
    replied: false,
    textsTried: 0,
    textUnconfirmed: false,
    approvalsAsked: 0,
    toolErrors: [],
  };
}

describe("a paying buyer's scheduled check", () => {
  /** A greeted buyer, the clock past the stand-in's own cars, and a running CR-V search due now. */
  async function due(plan: "free" | "owner_small") {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await greetedBuyer(h);
    await setPlan(h, buyer.scope, plan);
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const searchId = await runningSearch(h, buyer.scope, { nextCheckAt: h.clock.now() });
    return { h, ...buyer, searchId };
  }

  const newCrv = (h: Harness, year: number, price = 24_000) =>
    fakeListings(h).add({
      year,
      make: "Honda",
      model: "CR-V",
      trim: "EX",
      price,
      price_with_fees: price,
    });

  it("looks up the new cars it found, and writes the answer as the owner role", async () => {
    const { h, searchId } = await due("owner_small");
    newCrv(h, 2021);
    newCrv(h, 2021, 24_500);
    newCrv(h, 2023);
    const before = recallsOf(h).calls;
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ checked: 1, found: 1, failed: 0 });
    expect(recallsOf(h).queries.slice(before)).toEqual(
      expect.arrayContaining([
        { year: 2021, make: "Honda", model: "CR-V" },
        { year: 2023, make: "Honda", model: "CR-V" },
      ]),
    );
    expect(recallsOf(h).calls - before).toBe(2);
    const columns = await recallColumns(h, searchId);
    expect(columns).toEqual([
      expect.objectContaining({ year: 2021, recallCount: 2, recallPark: true, checked: true }),
      expect.objectContaining({ year: 2021, recallCount: 2, recallPark: true, checked: true }),
      expect.objectContaining({ year: 2023, recallCount: 1, recallPark: false, checked: true }),
    ]);
  });

  it("makes at most RECALL_LOOKUPS_PER_CHECK lookups, and none at 0", async () => {
    for (const [setting, made] of [
      ["2", 2],
      ["0", 0],
    ] as const) {
      const h = harness(database, {
        script: searchScript({}),
        settings: { RECALL_LOOKUPS_PER_CHECK: setting },
      });
      const buyer = await greetedBuyer(h);
      await setPlan(h, buyer.scope, "owner_small");
      h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
      const searchId = await runningSearch(h, buyer.scope, { nextCheckAt: h.clock.now() });
      for (const year of [2020, 2021, 2022, 2023]) {
        newCrv(h, year);
      }
      const before = recallsOf(h).calls;
      await checkFor(h).run();
      expect(recallsOf(h).calls - before, setting).toBe(made);
      const checked = (await recallColumns(h, searchId)).filter((row) => row.checked);
      expect(checked, setting).toHaveLength(made);
      // The next search of another buyer starts clean.
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(searches).set({ status: "ended" }).where(eq(searches.id, searchId)),
      );
    }
  });

  it("never fails on a lookup that could not be made: the car is stored and offered unflagged", async () => {
    const { h, searchId } = await due("owner_small");
    newCrv(h, 2022);
    recallsOf(h).failNext();
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ checked: 1, found: 1, failed: 0 });
    expect(await recallColumns(h, searchId)).toEqual([
      expect.objectContaining({ year: 2022, recallCount: null, checked: false }),
    ]);
  });

  it("asks again at a later check for a car with no answer, and never for one that has one", async () => {
    const { h, searchId } = await due("owner_small");
    newCrv(h, 2022);
    recallsOf(h).failNext();
    await checkFor(h).run();
    // No alert settled the car, so it waits as backlog: the next check offers it again and
    // looks it up this time.
    expect(await carsOf(h, searchId)).toEqual([expect.objectContaining({ status: "considered" })]);
    const before = recallsOf(h).calls;
    h.clock.advanceMinutes(60);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, searchId)),
    );
    await checkFor(h).run();
    expect(recallsOf(h).calls - before).toBe(1);
    expect(await recallColumns(h, searchId)).toEqual([
      expect.objectContaining({ year: 2022, recallCount: 3, checked: true }),
    ]);
    // A third check asks nothing: the answer is stored.
    const after = recallsOf(h).calls;
    h.clock.advanceMinutes(60);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, searchId)),
    );
    await checkFor(h).run();
    expect(recallsOf(h).calls).toBe(after);
  });

  it("looks up a shown car whose price dropped and that was stored before the buyer was on a paid plan", async () => {
    const { h, scope, searchId } = await due("owner_small");
    const car = newCrv(h, 2020, 25_000);
    // Stored and shown while the buyer was on the free plan, so with no answer.
    await systemRun(h.ambaron.db, async (tx) => {
      await tx.insert(listings).values({
        customerId: scope.customerId,
        searchId,
        provider: "stand-in",
        providerRef: car.id,
        vin: car.vin,
        year: 2020,
        make: "Honda",
        model: "CR-V",
        trim: "EX",
        price: 25_000,
        status: "shown",
        origin: "saved",
        firstSeenAt: h.clock.now(),
        lastSeenAt: h.clock.now(),
        shownAt: h.clock.now(),
        shownPrice: 25_000,
        expiresAt: new Date(h.clock.now().getTime() + 30 * 86_400_000),
      });
    });
    fakeListings(h).setPrice(car.vin, 24_000);
    const before = recallsOf(h).calls;
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ found: 1 });
    expect(recallsOf(h).queries.slice(before)).toEqual([
      { year: 2020, make: "Honda", model: "CR-V" },
    ]);
    expect(await recallColumns(h, searchId)).toEqual([
      expect.objectContaining({ year: 2020, recallCount: 2, checked: true }),
    ]);
  });

  /**
   * A shown 2019 CR-V stored with 2019's answer, which the provider now lists as a 2025 at a
   * lower price: a price drop the check will tell of, of another model year.
   */
  async function regroupedCar(h: Harness, scope: Scope, searchId: string) {
    const car = newCrv(h, 2019, 25_000);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(listings).values({
        customerId: scope.customerId,
        searchId,
        provider: "stand-in",
        providerRef: car.id,
        vin: car.vin,
        year: 2019,
        make: "Honda",
        model: "CR-V",
        trim: "EX",
        price: 25_000,
        status: "shown",
        origin: "saved",
        firstSeenAt: h.clock.now(),
        lastSeenAt: h.clock.now(),
        shownAt: h.clock.now(),
        shownPrice: 25_000,
        recallCount: 3,
        recallPark: true,
        recallsCheckedAt: h.clock.now(),
        expiresAt: new Date(h.clock.now().getTime() + 30 * 86_400_000),
      }),
    );
    fakeListings(h).remove(car.vin);
    fakeListings(h).add({ ...car, year: 2025, price: 24_000, price_with_fees: 24_000 });
    return car.vin;
  }

  it("looks a car up again as its new model year when the provider changes it, and keeps no other year's answer", async () => {
    const { h, scope, searchId } = await due("owner_small");
    // The stand-in lists one campaign for a 2025 CR-V here.
    recallsOf(h).setAnswer({ year: 2025, make: "Honda", model: "CR-V" }, [
      { NHTSACampaignNumber: "25V990701", ReportReceivedDate: "01/02/2025" },
    ]);
    await regroupedCar(h, scope, searchId);
    const before = recallsOf(h).calls;
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ found: 1 });
    expect(recallsOf(h).queries.slice(before)).toEqual([
      { year: 2025, make: "Honda", model: "CR-V" },
    ]);
    expect(await recallColumns(h, searchId)).toEqual([
      expect.objectContaining({ year: 2025, recallCount: 1, recallPark: false, checked: true }),
    ]);
  });

  it("clears the answer of a car whose model year changed when no lookup is made for it", async () => {
    const h = harness(database, {
      script: searchScript({}),
      settings: { RECALL_LOOKUPS_PER_CHECK: "0" },
    });
    const buyer = await greetedBuyer(h);
    await setPlan(h, buyer.scope, "owner_small");
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const searchId = await runningSearch(h, buyer.scope, { nextCheckAt: h.clock.now() });
    await regroupedCar(h, buyer.scope, searchId);
    await checkFor(h).run();
    expect(await recallColumns(h, searchId)).toEqual([
      expect.objectContaining({ year: 2025, recallCount: null, recallPark: null, checked: false }),
    ]);
  });

  it("keeps the answer of a car whose model year, make and model the provider did not change", async () => {
    const { h, scope, searchId } = await due("owner_small");
    const vin = await regroupedCar(h, scope, searchId);
    // Back to a 2019, still at the lower price: the same group as stored.
    fakeListings(h).remove(vin);
    fakeListings(h).add({
      vin,
      year: 2019,
      make: "Honda",
      model: "CR-V",
      price: 24_000,
      price_with_fees: 24_000,
    });
    const before = recallsOf(h).calls;
    await checkFor(h).run();
    expect(recallsOf(h).calls).toBe(before);
    expect(await recallColumns(h, searchId)).toEqual([
      expect.objectContaining({ year: 2019, recallCount: 3, recallPark: true, checked: true }),
    ]);
  });

  it("gives a check's only lookup to a new car, not to a shown car sold at a lower price", async () => {
    const h = harness(database, {
      script: searchScript({}),
      settings: { RECALL_LOOKUPS_PER_CHECK: "1" },
    });
    const { scope } = await greetedBuyer(h);
    await setPlan(h, scope, "owner_small");
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const searchId = await runningSearch(h, scope, { nextCheckAt: h.clock.now() });
    const sold = newCrv(h, 2020, 25_000);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(listings).values({
        customerId: scope.customerId,
        searchId,
        provider: "stand-in",
        providerRef: sold.id,
        vin: sold.vin,
        year: 2020,
        make: "Honda",
        model: "CR-V",
        price: 25_000,
        status: "shown",
        origin: "saved",
        firstSeenAt: h.clock.now(),
        lastSeenAt: h.clock.now(),
        shownAt: h.clock.now(),
        shownPrice: 25_000,
        expiresAt: new Date(h.clock.now().getTime() + 30 * 86_400_000),
      }),
    );
    fakeListings(h).setPrice(sold.vin, 23_000);
    fakeListings(h).sell(sold.vin);
    newCrv(h, 2023);
    const before = recallsOf(h).calls;
    await checkFor(h).run();
    expect(recallsOf(h).queries.slice(before)).toEqual([
      { year: 2023, make: "Honda", model: "CR-V" },
    ]);
  });

  it("stores no answer for a buyer who left the paid plan while the check asked the provider", async () => {
    const { h, scope, searchId } = await due("owner_small");
    newCrv(h, 2021);
    const fake = fakeListings(h);
    const search = fake.search.bind(fake);
    const spy = vi.spyOn(fake, "search").mockImplementation(async (query) => {
      await setPlan(h, scope, "free");
      return search(query);
    });
    const before = recallsOf(h).calls;
    try {
      const pass = await checkFor(h).run();
      expect(pass).toMatchObject({ checked: 1, found: 1 });
    } finally {
      spy.mockRestore();
    }
    // The claim read a paid plan, so the lookup was made; the write read Free and stored nothing.
    expect(recallsOf(h).calls - before).toBe(1);
    expect(await recallColumns(h, searchId)).toEqual([
      expect.objectContaining({ year: 2021, recallCount: null, checked: false }),
    ]);
  });

  it("makes no lookup for a Free buyer", async () => {
    const { h, searchId } = await due("free");
    newCrv(h, 2021);
    const before = recallsOf(h).calls;
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ checked: 1, found: 1 });
    expect(recallsOf(h).calls).toBe(before);
    expect((await recallColumns(h, searchId)).filter((row) => row.checked)).toEqual([]);
  });

  it("leaves the run role unable to write the answer itself", async () => {
    const { h, scope, searchId } = await due("owner_small");
    newCrv(h, 2021);
    await checkFor(h).run();
    const [row] = await carsOf(h, searchId);
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(listings)
            .set({ recallCount: 0, recallPark: false, recallsCheckedAt: null })
            .where(eq(listings.id, row?.id ?? "")),
        ),
      ),
    ).toMatch(/permission denied/);
  });
});
