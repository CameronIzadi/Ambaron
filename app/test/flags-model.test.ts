// What a model is given of the red flags (docs/listings.md, "Red flags"): car_details hands a
// Plus buyer's run each car's flags as code's words, and the alert run's note lists them for a
// Plus buyer's offered cars; any other buyer's run gets no key for them at all, no run gets the
// raw recall columns, and no new tool is offered to any kind of run. The check looks across
// customers, so each test has a database of its own.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { toolsFor } from "../src/agent/tools.js";
import { ALERT_NOTE_HEAD } from "../src/alerts/runner.js";
import type { Database } from "../src/db/client.js";
import { listings, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { markListingsShown } from "../src/listings/store.js";
import { freshDatabase, type Harness, harness, toolOutputs } from "./helpers.js";
import {
  CRV,
  carsOf,
  checkFor,
  fakeListings,
  greetedBuyer,
  once,
  onceWith,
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

const CAR = { value: "" };

/** The car_details answer of the last run, as the model was shown it. */
function detailsShown(h: Harness): Record<string, unknown> {
  const request = h.model.requests.at(-1) as ModelRequest | undefined;
  const output = request ? toolOutputs(request).at(-1) : undefined;
  return (output?.car ?? {}) as Record<string, unknown>;
}

describe("car_details", () => {
  it.each(["plus", "free"] as const)(
    "gives a %s buyer's run the car's flags in words only on Plus",
    async (plan) => {
      const h = harness(database, {
        script: searchScript({
          "find me a cr-v": once("save_search", CRV),
          "tell me about it": onceWith("car_details", () => ({ listing_id: CAR.value })),
        }),
      });
      const { phone, scope } = await greetedBuyer(h);
      await setPlan(h, scope, plan);
      await says(h, phone, "find me a cr-v");
      const [search] = await searchesOf(h, scope);
      const shown = (await carsOf(h, search?.id ?? "")).filter((row) => row.status === "shown");
      // The newest of the stand-in's CR-Vs, a 2019, looked up at the save on Plus.
      const car = shown.find((row) => row.year === 2019);
      CAR.value = car?.id ?? "";
      await says(h, phone, "tell me about it");
      const details = detailsShown(h);
      expect(details.listing_id).toBe(CAR.value);
      // The raw recall columns are never handed over, on either plan.
      for (const key of ["recall_count", "recall_park", "recalls_checked_at"]) {
        expect(details, key).not.toHaveProperty(key);
      }
      if (plan === "free") {
        expect(details).not.toHaveProperty("flags");
        return;
      }
      // The stand-in's 2019 CR-V: three campaigns, one with a park warning; a former rental; its
      // price with fees lists a $799 fee, inside the typical range.
      expect(details.flags).toEqual([
        {
          code: "recalls_listed",
          words: "3 recalls on this model year, with a park warning among them",
        },
        { code: "rental", words: "former rental" },
      ]);
    },
  );

  it("is offered to the buyer's own run only, and no kind of run is offered anything new", () => {
    const names = (trust: Parameters<typeof toolsFor>[0]) =>
      toolsFor(trust)
        .map((tool) => tool.name)
        .sort();
    expect(names("third_party")).toEqual([
      "create_task",
      "remember_observation",
      "reply_to_customer",
    ]);
    expect(names("alert")).toEqual(["send_alert", "send_nothing"]);
    expect(names("third_party")).not.toContain("car_details");
  });
});

describe("the alert run's note", () => {
  /** The cars of the note, as the alert run read it. */
  function noteCars(h: Harness): Record<string, unknown>[] {
    const request = h.model.requests.find((entry) =>
      entry.tools.some((tool) => tool.name === "send_alert"),
    );
    const note = request?.messages.find(
      (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
    );
    const content = note?.role === "user" ? note.content : "";
    const marker = "within each kind of news:\n";
    return JSON.parse(content.slice(content.indexOf(marker) + marker.length));
  }

  async function checked(plan: "free" | "plus") {
    const talk = searchScript({});
    const h = harness(database, {
      script: (request: ModelRequest, turn: number): ModelResponse =>
        request.tools.some((tool) => tool.name === "send_alert")
          ? toolOutputs(request).length > 0
            ? { toolCalls: [] }
            : { toolCalls: [call("send_nothing", { reason: "A test." })] }
          : (talk as (request: ModelRequest, turn: number) => ModelResponse)(request, turn),
    });
    const { scope } = await greetedBuyer(h);
    await setPlan(h, scope, plan);
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const searchId = await runningSearch(h, scope);
    // A shown car that is gone, and a new one that is a former rental with no title stated.
    const gone = fakeListings(h).add({
      year: 2023,
      make: "Honda",
      model: "CR-V",
      price: 27_000,
      price_with_fees: 27_000,
      previous_use: "rental",
    });
    const { storeListings } = await import("../src/listings/store.js");
    const found = await h.ambaron.listings.search({
      ...(await import("./listing-fixtures.js")).listingQuery({ vins: [gone.vin], limit: 1 }),
    });
    const [row] = await scope.run((tx) =>
      storeListings(tx, scope.customerId, searchId, found.listings, h.clock.now()),
    );
    await scope.run((tx) =>
      markListingsShown(tx, [{ id: row?.id ?? "", price: 27_000, seq: 1 }], h.clock.now()),
    );
    fakeListings(h).sell(gone.vin);
    fakeListings(h).add({
      year: 2021,
      make: "Honda",
      model: "CR-V",
      price: 26_000,
      price_with_fees: 26_000,
      previous_use: "rental",
      title_status: "unknown",
    });
    h.clock.advanceMinutes(1);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, searchId)),
    );
    await checkFor(h).run();
    await h.ambaron.inlineQueue?.drain();
    return { h, searchId };
  }

  it("lists a Plus buyer's offered cars' flags as words, and none on a car no longer listed", async () => {
    const { h } = await checked("plus");
    const cars = noteCars(h);
    const gone = cars.find((car) => car.kind === "gone");
    const fresh = cars.find((car) => car.kind === "new");
    expect(gone).toBeDefined();
    expect(gone).not.toHaveProperty("flags");
    expect(fresh?.flags).toEqual([
      "title not stated",
      "2 recalls on this model year, with a park warning among them",
      "former rental",
      "dealer fee not listed",
    ]);
    for (const car of cars) {
      expect(car).not.toHaveProperty("recall_count");
    }
  });

  it("has no flags key at all for a Free buyer", async () => {
    const { h, searchId } = await checked("free");
    const cars = noteCars(h);
    expect(cars.length).toBeGreaterThan(0);
    for (const car of cars) {
      expect(car).not.toHaveProperty("flags");
    }
    // And a Free buyer's check looked nothing up.
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(listings).where(eq(listings.searchId, searchId)),
    );
    expect(rows.every((entry) => entry.recallsCheckedAt === null)).toBe(true);
  });
});
