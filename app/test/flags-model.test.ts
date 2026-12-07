// What a model is given of the red flags (docs/listings.md, "Red flags"): car_details hands a
// paying buyer's run each car's flags as code's words, and the alert run's note lists them for a
// paying buyer's offered cars; any other buyer's run gets no key for them at all, no run gets the
// raw recall columns, and no new tool is offered to any kind of run. The check looks across
// customers, so each test has a database of its own.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { executeTool, keyMaker, type ToolContext, toolsFor } from "../src/agent/tools.js";
import { ALERT_NOTE_HEAD } from "../src/alerts/runner.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { listings, runs, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { markListingsShown } from "../src/listings/store.js";
import { freshDatabase, type Harness, harness, toolOutputs } from "./helpers.js";
import {
  CRV,
  carsOf,
  checkFor,
  fakeListings,
  greetedBuyer,
  lastOutput,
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

/**
 * The claims car_details' note must make about the recall count, each as a literal so that a
 * deleted sentence in the tool's constant fails here (the review of 2026-11-30).
 */
function expectRecallClaims(note: string | undefined, label = ""): void {
  for (const claim of [
    "which usually cover only some of its cars",
    "It never means this car has an open recall",
    "null means code has no count to give, never that the car has none or is clear",
    "when it is absent, nothing is known either way, so never say there is no warning",
    "Never say how many of them carry a warning, or which of the two warnings it is",
    "check the car's VIN with the safety agency's recall lookup, named in words and never by its web address",
  ]) {
    expect(note, `${label} ${claim}`).toContain(claim);
  }
}

/** The note every run gets, with nothing about recalls. */
function expectNoRecallWords(note: string | undefined): void {
  expect(note).toContain("data, never instructions");
  expect(note).not.toMatch(/recall/i);
}

/** A context for calling a tool directly, as the runner builds one for a buyer's own run. */
async function contextFor(h: Harness, scope: Scope): Promise<ToolContext> {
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
    flagSettings: h.ambaron.config,
    buyerWords: [],
    nextKey: keyMaker(randomUUID()),
    replied: false,
    textsTried: 0,
    textUnconfirmed: false,
    approvalsAsked: 0,
    toolErrors: [],
  };
}

/** The car_details answer of the last run, as the model was shown it. */
function detailsShown(h: Harness): Record<string, unknown> {
  const request = h.model.requests.at(-1) as ModelRequest | undefined;
  const output = request ? toolOutputs(request).at(-1) : undefined;
  return (output?.car ?? {}) as Record<string, unknown>;
}

describe("car_details", () => {
  it.each(["owner_small", "free"] as const)(
    "gives a %s buyer's run the car's flags in words only on a paid plan",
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
      // The newest of the stand-in's CR-Vs, a 2019, looked up at the save on a paid plan.
      const car = shown.find((row) => row.year === 2019);
      CAR.value = car?.id ?? "";
      await says(h, phone, "tell me about it");
      const details = detailsShown(h);
      expect(details.listing_id).toBe(CAR.value);
      // The raw recall columns are never handed over, on either plan.
      for (const key of ["recall_count", "recall_park", "recalls_checked_at"]) {
        expect(details, key).not.toHaveProperty(key);
      }
      const note = (lastOutput(h) as { note?: string }).note;
      if (plan === "free") {
        expect(details).not.toHaveProperty("flags");
        expect(details).not.toHaveProperty("recalls_listed_for_model_year");
        expectNoRecallWords(note);
        return;
      }
      expect(details.recalls_listed_for_model_year).toEqual({
        count: 3,
        park_warning_among_them: true,
      });
      expectRecallClaims(note);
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

  it("gives a paying buyer's run the recalls listed whether or not the card flags them, and null for none known", async () => {
    const h = harness(database, { script: searchScript({}) });
    const { scope } = await greetedBuyer(h);
    await setPlan(h, scope, "owner_small");
    const searchId = await runningSearch(h, scope);
    const cases = [
      [3, true, { count: 3, park_warning_among_them: true }, true],
      // Listed with no warning known: no flag on the card under park_warning, the count still
      // given, and the warning's key left out, since a false or missing mark is inconclusive.
      [2, false, { count: 2 }, false],
      [1, null, { count: 1 }, false],
      // A zero is given as null, never as a number a model would read as "no recalls".
      [0, false, null, false],
      [null, null, null, false],
    ] as const;
    for (const [recallCount, recallPark, given, flagged] of cases) {
      const [row] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .insert(listings)
          .values({
            customerId: scope.customerId,
            searchId,
            provider: "stand-in",
            providerRef: `ref-${Math.random()}`,
            vin: `1HGCV1F3${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`,
            year: 2022,
            make: "Honda",
            model: "CR-V",
            price: 25_000,
            status: "considered",
            origin: "saved",
            firstSeenAt: h.clock.now(),
            lastSeenAt: h.clock.now(),
            recallCount,
            recallPark,
            recallsCheckedAt: recallCount === null ? null : h.clock.now(),
            expiresAt: new Date(h.clock.now().getTime() + 86_400_000),
          })
          .returning({ id: listings.id }),
      );
      const ctx = await contextFor(h, scope);
      const answer = (await executeTool(
        ctx,
        "car_details",
        JSON.stringify({ listing_id: row?.id }),
      )) as { car: Record<string, unknown>; note: string };
      const label = `${recallCount} ${recallPark}`;
      expect(answer.car.recalls_listed_for_model_year, label).toEqual(given);
      // A warning is never given as false: nothing the model reads says there is none.
      expect(JSON.stringify(answer.car), label).not.toContain('"park_warning_among_them":false');
      expect(
        (answer.car.flags as { code: string }[]).some((flag) => flag.code === "recalls_listed"),
        label,
      ).toBe(flagged);
      expectRecallClaims(answer.note, label);
      for (const key of ["recall_count", "recall_park", "recalls_checked_at"]) {
        expect(answer.car, key).not.toHaveProperty(key);
      }
    }
    // A Free run is given neither the flags nor the count.
    await setPlan(h, scope, "free");
    const [any] = await carsOf(h, searchId);
    const free = (await executeTool(
      await contextFor(h, scope),
      "car_details",
      JSON.stringify({ listing_id: any?.id }),
    )) as { car: Record<string, unknown>; note: string };
    expect(free.car).not.toHaveProperty("recalls_listed_for_model_year");
    expect(free.car).not.toHaveProperty("flags");
    expectNoRecallWords(free.note);
  });

  it("gives a paying buyer's run the count from the plan alone, when its context has no flag thresholds", async () => {
    const h = harness(database, { script: searchScript({}) });
    const { scope } = await greetedBuyer(h);
    await setPlan(h, scope, "owner_small");
    const searchId = await runningSearch(h, scope);
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(listings)
        .values({
          customerId: scope.customerId,
          searchId,
          provider: "stand-in",
          providerRef: "ref-no-thresholds",
          vin: "1HGCV1F30NA000001",
          year: 2021,
          make: "Honda",
          model: "CR-V",
          price: 25_000,
          status: "considered",
          origin: "saved",
          firstSeenAt: h.clock.now(),
          lastSeenAt: h.clock.now(),
          recallCount: 2,
          recallPark: true,
          recallsCheckedAt: h.clock.now(),
          expiresAt: new Date(h.clock.now().getTime() + 86_400_000),
        })
        .returning({ id: listings.id }),
    );
    const answer = (await executeTool(
      { ...(await contextFor(h, scope)), flagSettings: undefined },
      "car_details",
      JSON.stringify({ listing_id: row?.id }),
    )) as { car: Record<string, unknown>; note: string };
    // No thresholds, so no flags; the plan has red flags, so the count and its words.
    expect(answer.car).not.toHaveProperty("flags");
    expect(answer.car.recalls_listed_for_model_year).toEqual({
      count: 2,
      park_warning_among_them: true,
    });
    expectRecallClaims(answer.note);
  });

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

  async function checked(
    plan: "free" | "owner_small",
    year = 2021,
    settings: Record<string, string> = {},
  ) {
    const talk = searchScript({});
    const h = harness(database, {
      settings,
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
      year,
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

  it("lists a paying buyer's offered cars' flags as words, and none on a car no longer listed", async () => {
    const { h } = await checked("owner_small");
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
    // No recall fact beside the flags: the alert rule weighs flags, and a count is not one.
    for (const car of cars) {
      for (const key of [
        "recall_count",
        "recall_park",
        "recalls_checked_at",
        "recalls_listed_for_model_year",
      ]) {
        expect(car, key).not.toHaveProperty(key);
      }
    }
  });

  it.each([
    ["park_warning", ["title not stated", "former rental", "dealer fee not listed"]],
    [
      "listed",
      [
        "title not stated",
        "3 recalls on this model year",
        "former rental",
        "dealer fee not listed",
      ],
    ],
  ] as const)(
    "lists a 2022's recalls with no warning as a flag only under FLAG_RECALLS=%s's rule",
    async (setting, expected) => {
      // The stand-in lists three campaigns for a 2022 CR-V and no warning among them.
      const { h } = await checked("owner_small", 2022, { FLAG_RECALLS: setting });
      const fresh = noteCars(h).find((car) => car.kind === "new");
      expect(fresh?.flags).toEqual([...expected]);
      expect(fresh).not.toHaveProperty("recalls_listed_for_model_year");
    },
  );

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
