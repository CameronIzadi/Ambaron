// The tools for a buyer's saved searches (docs/searches.md, rules 1 to 4, 6 and 11, and "The
// tools"), the read-back that makes a search count, the trigger that holds a run to it, the
// buyer's clock from the ZIP code, the three whole-message commands past the allowance, and
// what the model is shown of searches and cars.

import { randomUUID } from "node:crypto";
import { eq, gte, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OpenAIModel } from "../src/agent/models/openai.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { executeTool, keyMaker, type ToolContext, toolsFor } from "../src/agent/tools.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  customers,
  events,
  listingCalls,
  listings,
  messages,
  runs,
  searches,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { STATS_OUT_OF_RANGE } from "../src/listings/desk.js";
import { fieldsOf, NO_POSTAL_CODE, NOTHING_NAMED, type SearchRow } from "../src/searches/fields.js";
import { FIRST_RESULTS, REPLY_FIRST } from "../src/searches/tools.js";
import { recentlyShownCars } from "../src/searches/view.js";
import {
  endedText,
  matchesText,
  pausedText,
  RESUME_OVER_LIMIT,
  resumedText,
} from "../src/searches/wording.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  refusal,
  whatTheModelKnows,
} from "./helpers.js";
import {
  CRV,
  carsOf,
  checkFor,
  fakeListings,
  greetedBuyer,
  lastOutput,
  once,
  onceWith,
  runningSearch,
  says,
  searchesOf,
  searchScript,
  setPlan,
} from "./search-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const SEARCH_TOOLS = [
  "car_details",
  "change_search",
  "end_search",
  "pause_search",
  "resume_search",
  "save_search",
  "show_matches",
];

/** Every optional field of save_search, as the real model sends it when it has nothing: null. */
const ALL_NULL = {
  makes: null,
  models: null,
  trims: null,
  year_min: null,
  year_max: null,
  inventory: null,
  body_types: null,
  drivetrains: null,
  fuel_types: null,
  transmissions: null,
  price_max: null,
  miles_max: null,
  colors: null,
  exclude_colors: null,
  features: null,
  exclude_previous_use: null,
  radius_miles: null,
  wishes: null,
};

/** A harness whose model saves a CR-V search when the buyer asks, and does what else is listed. */
function withSearch(turns: Parameters<typeof searchScript>[0] = {}, settings = {}): Harness {
  return harness(database, {
    script: searchScript({ "find me a cr-v": once("save_search", CRV), ...turns }),
    settings,
  });
}

describe("save_search", () => {
  it("reads the search back with the first three cars, and makes it active only in the step that records that text as sent", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    expect(search).toMatchObject({
      status: "active",
      makes: ["Honda"],
      models: ["CR-V"],
      postalCode: "33101",
      radiusMiles: 50,
      replaces: null,
      nextCheckAt: null,
      checkCount: 0,
    });
    // The text that read it back is the one the search names, and it is recorded as sent.
    const [text] = await scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.id, search?.readBackActionId ?? "")),
    );
    expect(text?.status).toBe("sent");
    expect(text?.payload).toMatchObject({ readBack: { search: search?.id } });
    // The words come first, so the buyer reads what the search is before what it found.
    const sent = h.messaging.bodies(phone).at(-1) ?? "";
    expect(sent).toMatch(
      /^Watching for: Honda CR-V\.\nWithin 50 miles of 33101\.\nI check once a day and text you when something is worth a look\.\n\nHere are the newest matches\.\n\n1\. \d{4} Honda CR-V/,
    );
    expect(sent).toContain("\n\n2. ");
    expect(sent).toContain("\n\n3. ");
    expect(sent.indexOf("\n\n3. ")).toBeGreaterThan(sent.indexOf("\n\n2. "));
    // In the parts too: the words, then each car's photo before its words.
    const parts = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(parts[0]).toEqual({ type: "text", value: expect.stringMatching(/^Watching for: /) });
    const firstCard = parts.findIndex(
      (part) => part.type === "text" && /(^|\n\n)1\. \d{4} Honda CR-V/.test(part.value),
    );
    expect(firstCard).toBeGreaterThanOrEqual(0);
    for (const [at, part] of parts.entries()) {
      if (part.type === "media") {
        expect(parts[at + 1]?.type, "a photo is followed by its card").toBe("text");
      }
    }
    // The thread keeps the same order.
    const stored = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "out")),
    );
    expect(stored.map((row) => row.body)).toContain(sent);
    // The first results are kept: three shown with the read-back, the rest considered.
    const cars = await carsOf(h, search?.id ?? "");
    expect(cars.length).toBeGreaterThan(3);
    expect(cars.length).toBeLessThanOrEqual(FIRST_RESULTS);
    expect(cars.every((car) => car.model === "CR-V")).toBe(true);
    expect(
      cars
        .filter((car) => car.status === "shown")
        .map((car) => car.shownSeq)
        .sort(),
    ).toEqual([1, 2, 3]);
    expect(cars.filter((car) => car.status === "considered")).toHaveLength(cars.length - 3);
    expect(lastOutput(h)).toMatchObject({ ok: true, status: "saved", search_id: search?.id });
    expect(JSON.stringify(lastOutput(h))).not.toMatch(/"price"|"miles"/);
  });

  it.each([
    ["is refused", "refuse", "not_sent"],
    ["cannot be confirmed", "unknown", "unknown"],
  ] as const)("leaves the search pending when its read-back %s", async (_what, mode, status) => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    h.messaging.mode = mode;
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("pending");
    // The search is dead, so the model is given no id and no status for it, and no cars.
    const answer = lastOutput(h);
    expect(answer).toMatchObject({ ok: false, status });
    expect(answer).not.toHaveProperty("search_id");
    expect(answer).not.toHaveProperty("search_status");
    expect(answer).not.toHaveProperty("cars_shown");
    expect(answer.note).toBe(
      mode === "refuse"
        ? "The text that reads the search back did not go out, so the search was not saved and is not running. Tell the buyer. When they ask for it again or say to try again, call save_search again."
        : "The text that reads the search back could not be confirmed, so the search was not saved and is not running. Do not send it again in this run. Tell the buyer. When they ask for it again or say to try again, call save_search again.",
    );
    expect(JSON.stringify(answer)).not.toContain(search?.id ?? "no id");
    // None of its cars counts as shown either.
    const cars = await carsOf(h, search?.id ?? "");
    expect(cars.every((car) => car.status === "considered")).toBe(true);
    // Housekeeping gives a pending search no check.
    h.clock.advanceMinutes(3 * 24 * 60);
    await h.ambaron.housekeeping();
    expect((await searchesOf(h, scope))[0]).toMatchObject({ status: "pending", nextCheckAt: null });
  });

  it("reads the search back in words alone, and makes it active, when the provider refuses its photos", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    h.messaging.refusePictures = { status: 400, code: 1005 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await says(h, phone, "find me a cr-v");
    } finally {
      warn.mockRestore();
    }
    // The read-back was offered with its photos and refused, then went out as its words.
    expect(h.messaging.refusedForPictures).toHaveLength(1);
    const offered = h.messaging.refusedForPictures[0]?.message.parts ?? [];
    expect(offered.some((part) => part.type === "media")).toBe(true);
    const parts = h.messaging.partsSent(phone).at(-1) ?? [];
    expect(parts.map((part) => part.type)).toEqual(["text"]);
    const words = parts[0]?.type === "text" ? parts[0].value : "";
    expect(words).toMatch(
      /^Watching for: Honda CR-V\.\nWithin 50 miles of 33101\.\n[^\n]+\n\nHere are the newest matches\.\n\n1\. \d{4} Honda CR-V/,
    );
    expect(words).toContain("\n\n3. ");
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const [text] = await scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.id, search?.readBackActionId ?? "")),
    );
    expect(text?.status).toBe("sent");
    expect(text?.error).toContain("without its pictures");
    expect(text?.error).toContain("(HTTP 400, code 1005)");
    const cars = await carsOf(h, search?.id ?? "");
    expect(cars.filter((car) => car.status === "shown")).toHaveLength(3);
    expect(lastOutput(h)).toMatchObject({ ok: true, status: "saved", search_id: search?.id });
  });

  it("refuses a search with no ZIP code, or with no make, model or body type, and asks the provider nothing", async () => {
    const h = harness(database, {
      script: searchScript({
        "no zip": once("save_search", { ...ALL_NULL, postal_code: "", makes: ["Honda"] }),
        "no car": once("save_search", { ...ALL_NULL, postal_code: "33101", colors: ["Blue"] }),
      }),
    });
    const { phone, scope } = await greetedBuyer(h);
    const asked = fakeListings(h).queries.length;
    await says(h, phone, "no zip");
    expect(lastOutput(h)).toEqual({ ok: false, error: NO_POSTAL_CODE });
    await says(h, phone, "no car");
    expect(lastOutput(h)).toEqual({ ok: false, error: NOTHING_NAMED });
    expect(await searchesOf(h, scope)).toEqual([]);
    expect(fakeListings(h).queries.length).toBe(asked);
    expect(h.messaging.bodies(phone)).toEqual(["Hello."]);
  });

  it("stores nothing for a search the provider warns about, and names back only the buyer's own words", async () => {
    const h = harness(database, {
      script: searchScript({
        "find me a cr-z": once("save_search", { ...CRV, models: ["CR-Z"] }),
      }),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-z");
    expect(lastOutput(h)).toEqual({
      ok: false,
      status: "not_matched",
      error:
        "the listings provider knows no cars by these names: CR-Z. Check the spelling with the buyer, or leave the name out. Nothing was saved.",
    });
    expect(await searchesOf(h, scope)).toEqual([]);
    const stored = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(listings).where(eq(listings.customerId, scope.customerId)),
    );
    expect(stored).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual(["Hello."]);
  });

  it("stores nothing when the provider cannot be asked", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    fakeListings(h).mode = "fail";
    await says(h, phone, "find me a cr-v");
    expect(lastOutput(h)).toMatchObject({ ok: false, status: "search_failed" });
    expect(await searchesOf(h, scope)).toEqual([]);
  });

  it("takes what the real model sends, every optional field null, and a radius and wishes when given", async () => {
    const h = harness(database, {
      script: searchScript({
        "any suv near me": once("save_search", {
          ...ALL_NULL,
          postal_code: "33101",
          body_types: ["SUV"],
          radius_miles: 25,
          wishes: "room for a large dog",
        }),
      }),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "any suv near me");
    const [search] = await searchesOf(h, scope);
    expect(search).toMatchObject({
      status: "active",
      bodyTypes: ["SUV"],
      makes: [],
      yearMin: null,
      priceMax: null,
      radiusMiles: 25,
      wishes: "room for a large dog",
    });
    expect(h.messaging.bodies(phone).at(-1)).not.toContain("dog");
  });

  it("asks the buyer to be answered in words first when the thread holds no text of ours", async () => {
    const h = harness(database, { script: searchScript({ hi: once("save_search", CRV) }) });
    const phone = newPhone();
    await says(h, phone, "hi");
    expect(lastOutput(h)).toEqual(REPLY_FIRST);
    expect(REPLY_FIRST.error).toMatch(
      /\. This is not a failure, and it is not something to tell the buyer\.$/,
    );
    expect(await searchesOf(h, await h.scopeFor(phone))).toEqual([]);
  });

  it("tells the model to give a price or mileage limit as the round figure the buyer said", async () => {
    // Told "the most the buyer will pay", models saved "under $32,000" as 31999.
    let body: { tools: { name: string; parameters: unknown }[] } | undefined;
    const model = new OpenAIModel({
      apiKey: "test-key-not-real",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ status: "completed", output: [] }), { status: 200 });
      }) as typeof fetch,
    });
    await model.respond({
      model: "gpt-6.1-terra",
      system: "",
      messages: [],
      tools: toolsFor("customer"),
    });
    for (const name of ["save_search", "change_search"]) {
      const parameters = body?.tools.find((tool) => tool.name === name)?.parameters as
        | { properties: Record<string, { description?: string }> }
        | undefined;
      const properties = parameters?.properties ?? {};
      expect(properties.price_max?.description, name).toContain(
        '30000 for "under $30,000" and for "up to $30,000"',
      );
      expect(properties.miles_max?.description, name).toContain('60000 for "under 60,000 miles"');
      for (const field of ["price_max", "miles_max"]) {
        expect(properties[field]?.description, `${name} ${field}`).toContain("the round figure");
        expect(properties[field]?.description, `${name} ${field}`).not.toMatch(/\bThe most\b/);
      }
    }
  });

  it("takes certified pre-owned cars into a search the buyer saved as used, and stores the search as used", async () => {
    const h = harness(database, {
      script: searchScript({
        "a used cr-v": once("save_search", { ...CRV, inventory: ["used"] }),
      }),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "a used cr-v");
    const [search] = await searchesOf(h, scope);
    expect(search).toMatchObject({ status: "active", inventory: ["used"] });
    expect(fakeListings(h).queries.at(-1)?.query.inventory).toEqual(["used", "certified"]);
    const cars = await carsOf(h, search?.id ?? "");
    // The stand-in's two certified CR-Vs are among the newest, so the read-back shows one.
    expect(cars.filter((car) => car.inventoryType === "certified").length).toBeGreaterThan(0);
    expect(
      cars.filter((car) => car.status === "shown" && car.inventoryType === "certified").length,
    ).toBeGreaterThan(0);
    expect(cars.some((car) => car.inventoryType === "new")).toBe(false);
    expect(h.messaging.bodies(phone).at(-1)).toContain("Watching for: used Honda CR-V.");
  });

  it("sets the buyer's clock from the ZIP code, and leaves it when the lookup does not know the code", async () => {
    const h = harness(database, {
      script: searchScript({
        "near 90210": once("save_search", { ...CRV, postal_code: "90210" }),
        "near 00000": once("save_search", { ...CRV, postal_code: "00000" }),
      }),
      settings: { SEARCHES_MAX_FREE: "5" },
    });
    const { phone, scope } = await greetedBuyer(h);
    const timezone = async () =>
      (await scope.run((tx) => tx.select({ timezone: customers.timezone }).from(customers)))[0]
        ?.timezone;
    expect(await timezone()).toBe("America/New_York");
    await says(h, phone, "near 90210");
    expect(await timezone()).toBe("America/Los_Angeles");
    await says(h, phone, "near 00000");
    expect(lastOutput(h)).toMatchObject({ ok: true, status: "saved" });
    expect(await timezone()).toBe("America/Los_Angeles");
  });
});

describe("the plan's limit on searches (rule 11)", () => {
  it("refuses a free buyer's second search and lets a paying buyer have it", async () => {
    const h = withSearch({
      "and a rav4": once("save_search", { ...CRV, makes: ["Toyota"], models: ["RAV4"] }),
    });
    const free = await greetedBuyer(h);
    await says(h, free.phone, "find me a cr-v");
    await says(h, free.phone, "and a rav4");
    expect(lastOutput(h)).toMatchObject({ ok: false, status: "over_plan_limit" });
    expect((await searchesOf(h, free.scope)).map((row) => row.status)).toEqual(["active"]);

    const plus = await greetedBuyer(h);
    await setPlan(h, plus.scope, "owner_small");
    await says(h, plus.phone, "find me a cr-v");
    await says(h, plus.phone, "and a rav4");
    expect(lastOutput(h)).toMatchObject({ ok: true, status: "saved" });
    expect((await searchesOf(h, plus.scope)).map((row) => row.status)).toEqual([
      "active",
      "active",
    ]);
    // A paid plan is read back as twice a day.
    expect(h.messaging.bodies(plus.phone).at(-1)).toContain("I check twice a day");
  });

  it.each([
    ["failed", "refuse"],
    ["could not be confirmed", "unknown"],
  ] as const)(
    "does not count a search whose read-back %s, and saves the same search again on Free",
    async (_what, mode) => {
      const h = withSearch();
      const { phone, scope } = await greetedBuyer(h);
      h.messaging.mode = mode;
      await says(h, phone, "find me a cr-v");
      const [dead] = await searchesOf(h, scope);
      h.messaging.mode = "ok";
      h.clock.advanceMinutes(50);
      // The same words, in a later event: a new search is stored, the dead one takes no place
      // on the free plan's one search, and the new one becomes active when its read-back is sent.
      await says(h, phone, "find me a cr-v");
      const [plan] = await scope.run((tx) => tx.select({ plan: customers.plan }).from(customers));
      expect(plan?.plan).toBe("free");
      expect(lastOutput(h)).toMatchObject({ ok: true, status: "saved" });
      const all = await searchesOf(h, scope);
      expect(all).toHaveLength(2);
      const fresh = all.find((row) => row.id !== dead?.id);
      expect(all.find((row) => row.id === dead?.id)?.status).toBe("pending");
      expect(fresh?.status).toBe("active");
      expect(fresh?.id).not.toBe(dead?.id);
      const [readBack] = await scope.run((tx) =>
        tx
          .select()
          .from(actions)
          .where(eq(actions.id, fresh?.readBackActionId ?? "")),
      );
      expect(readBack?.status).toBe("sent");
    },
  );
});

describe("who may use the search tools (rule 4)", () => {
  it("offers them only to a run the buyer's own text started, and refuses them to any other", async () => {
    expect(toolsFor("customer").map((tool) => tool.name)).toEqual(
      expect.arrayContaining(SEARCH_TOOLS),
    );
    for (const trust of ["third_party", "system", "alert"] as const) {
      const offered = toolsFor(trust, { payOnBehalf: true }).map((tool) => tool.name);
      expect(
        offered.filter((name) => SEARCH_TOOLS.includes(name)),
        trust,
      ).toEqual([]);
      for (const name of SEARCH_TOOLS) {
        const ctx = { trust, toolErrors: [] } as unknown as ToolContext;
        expect(
          await executeTool(ctx, name, JSON.stringify({ postal_code: "33101" })),
          name,
        ).toEqual({
          ok: false,
          error: `the tool "${name}" is not available in this run`,
        });
      }
    }
  });

  it("lets no second buyer read, change, end or show the first's search or cars", async () => {
    const h = withSearch();
    const first = await greetedBuyer(h);
    await says(h, first.phone, "find me a cr-v");
    const [search] = await searchesOf(h, first.scope);
    const [car] = await carsOf(h, search?.id ?? "");
    const theirs = { search_id: search?.id };
    const second = harness(database, {
      script: searchScript({
        "end it": once("end_search", theirs),
        "pause it": once("pause_search", theirs),
        "change it": once("change_search", { ...theirs, price_max: 20_000 }),
        "show it": once("show_matches", theirs),
        "that car": once("car_details", { listing_id: car?.id }),
      }),
    });
    const other = await greetedBuyer(second);
    for (const text of ["end it", "pause it", "change it", "show it"]) {
      await says(second, other.phone, text);
      expect(lastOutput(second), text).toMatchObject({
        ok: false,
        error:
          "that is not one of the buyer's searches. Use a search_id from buyer_searches in the note.",
      });
    }
    await says(second, other.phone, "that car");
    expect(lastOutput(second)).toMatchObject({ ok: false });
    // Nothing of the first buyer's car reached the second's model.
    const seen = JSON.stringify(second.model.requests);
    expect(seen).not.toContain(car?.vin ?? "missing");
    expect(seen).not.toContain(car?.pageUrl ?? "missing");
    const request = second.model.requests.at(-1);
    expect(request && whatTheModelKnows(request).buyer_searches).toEqual([]);
    expect((await searchesOf(h, first.scope))[0]?.status).toBe("active");
    expect(second.messaging.bodies(other.phone)).toEqual(["Hello."]);
  });
});

describe("change_search", () => {
  it("stores the change as a new search that replaces the old one once it is read back", async () => {
    const h = withSearch({
      "under 25k, any year": onceWith("change_search", () => ({
        ...ALL_NULL,
        search_id: SEARCH_ID.value,
        postal_code: null,
        price_max: 25_000,
        clear_fields: ["year_min"],
      })),
      "the same": onceWith("change_search", () => ({ search_id: SEARCH_ID.value })),
    });
    const { phone, scope } = await greetedBuyer(h);
    const SEARCH_ID_SEED = await runningSearch(h, scope, { yearMin: 2022, models: ["CR-V"] });
    SEARCH_ID.value = SEARCH_ID_SEED;
    await says(h, phone, "under 25k, any year");
    const both = await searchesOf(h, scope);
    const old = both.find((row) => row.id === SEARCH_ID_SEED);
    const changed = both.find((row) => row.id !== SEARCH_ID_SEED);
    expect(old).toMatchObject({ id: SEARCH_ID_SEED, status: "replaced" });
    expect(old?.endedAt).not.toBeNull();
    expect(changed).toMatchObject({
      status: "active",
      replaces: SEARCH_ID_SEED,
      priceMax: 25_000,
      yearMin: null,
      models: ["CR-V"],
    });
    expect(h.messaging.bodies(phone).at(-1)).toContain(
      "Changed. Watching for: Honda CR-V.\nAsking price under $25,000. Within 50 miles of 33101.",
    );
    SEARCH_ID.value = changed?.id ?? "";
    await says(h, phone, "the same");
    expect(lastOutput(h)).toEqual({
      ok: false,
      error: "those fields are the search as it already is. Nothing was changed.",
    });
  });

  it.each(["active", "paused"] as const)(
    "leaves an %s search as it was when the change's read-back does not go out",
    async (original) => {
      const h = withSearch({
        cheaper: onceWith("change_search", () => ({
          search_id: SEARCH_ID.value,
          price_max: 20_000,
        })),
      });
      const { phone, scope } = await greetedBuyer(h);
      SEARCH_ID.value = await runningSearch(h, scope, { status: original });
      h.messaging.mode = "refuse";
      await says(h, phone, "cheaper");
      const rows = await searchesOf(h, scope);
      expect(rows.find((row) => row.id === SEARCH_ID.value)?.status).toBe(original);
      expect(rows.find((row) => row.id !== SEARCH_ID.value)).toMatchObject({
        status: "pending",
        replaces: SEARCH_ID.value,
      });
      // The words fit a change of a search in any state: the change did not take effect.
      const answer = lastOutput(h);
      expect(answer).not.toHaveProperty("search_id");
      expect(answer).not.toHaveProperty("search_status");
      expect(answer.note).toBe(
        "The text that reads the changed search back did not go out, so the change did not take effect: the search is as it was. Tell the buyer. When they ask for the change again or say to try again, call change_search again.",
      );
    },
  );
});

describe("the figure against similar cars on a search's first cards", () => {
  /** The comparison line of a card, wherever it is. */
  const COMPARISON = /About \$[\d,]+ (under|over) similar cars|In line with similar cars/;

  /**
   * Ten used 2018 CR-Vs listed a minute from now, at $20,000 to $21,800 in steps of $200: the
   * newest matches of a CR-V search, and one group of similar cars with a median of $20,900.
   * The stand-in holds no other 2018 car.
   */
  function addSimilarCrvs(h: Harness): string[] {
    h.clock.advanceMinutes(1);
    const fake = fakeListings(h);
    return Array.from({ length: 10 }, (_, at) => {
      const price = 20_000 + at * 200;
      return fake.add({
        make: "Honda",
        model: "CR-V",
        trim: "EX",
        body_type: "SUV",
        year: 2018,
        inventory_type: "used",
        price,
        price_with_fees: price,
      }).vin;
    });
  }

  const statsAsked = (h: Harness) =>
    fakeListings(h).queries.filter((entry) => entry.kind === "priceStats");

  /** What the buyer's runs recorded of what they did and what went wrong, all in one text. */
  async function outcomes(h: Harness, scope: Parameters<typeof searchesOf>[1]) {
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ outcome: runs.outcome }).from(runs).where(eq(runs.customerId, scope.customerId)),
    );
    return rows.map((row) => row.outcome ?? "").join("\n");
  }

  it("puts the comparison on a new search's first cards, for one call a group, and stores it on every car of the group", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    const added = addSimilarCrvs(h);
    const asked = statsAsked(h).length;
    await says(h, phone, "find me a cr-v");
    const sent = h.messaging.bodies(phone).at(-1) ?? "";
    // The three newest are the first three added, each against the median of the ten.
    expect(sent).toMatch(/\n\n1\. 2018 Honda CR-V EX\n[\s\S]*About \$900 under similar cars/);
    expect(sent).toContain("About $700 under similar cars");
    expect(sent).toContain("About $500 under similar cars");
    // Three cards of one group cost one call, for that group inside the search's radius.
    const calls = statsAsked(h).slice(asked);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.query).toMatchObject({
      makes: ["Honda"],
      models: ["CR-V"],
      years: [2018],
      inventory: ["used", "certified"],
      postalCode: "33101",
      radiusMiles: 50,
      priceMax: null,
    });
    // Every stored car of that group has the figure, the seven not shown among them, and no
    // car of another group has one.
    const [search] = await searchesOf(h, scope);
    const rows = await carsOf(h, search?.id ?? "");
    const group = rows.filter((row) => added.includes(row.vin));
    expect(group).toHaveLength(10);
    expect(group.filter((row) => row.status === "considered")).toHaveLength(7);
    for (const row of group) {
      expect(row, row.vin).toMatchObject({ similarMedian: 20_900, similarCount: 10 });
    }
    const others = rows.filter((row) => !added.includes(row.vin));
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((row) => row.similarMedian === null && row.similarCount === null)).toBe(
      true,
    );
    // The call is written in the ledger against the buyer, before the search had an id.
    const ledger = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(listingCalls).where(eq(listingCalls.customerId, scope.customerId)),
    );
    expect(ledger.map((call) => call.kind).sort()).toEqual(["price_stats", "search"]);
    expect(ledger.find((call) => call.kind === "price_stats")).toMatchObject({
      searchId: null,
      usageClass: "facet_counts",
      costMicros: 3_000,
    });
    // A car of the group the read-back did not show carries the figure into show_matches too.
    await executeTool(
      await toolContext(h, scope),
      "show_matches",
      JSON.stringify({ search_id: search?.id, count: 1 }),
    );
    expect(h.messaging.bodies(phone).at(-1)).toMatch(
      /4\. 2018 Honda CR-V EX\n[\s\S]*About \$300 under similar cars/,
    );
  });

  it("puts it on a change's cards, for the cars the buyer has not been shown", async () => {
    const h = withSearch({
      "any price": onceWith("change_search", () => ({
        search_id: SEARCH_ID.value,
        price_max: 50_000,
      })),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    // Each stand-in CR-V is the only one of its year, so the first cards had no comparison.
    expect(h.messaging.bodies(phone).at(-1)).not.toMatch(COMPARISON);
    const [first] = await searchesOf(h, scope);
    SEARCH_ID.value = first?.id ?? "";
    const shownBefore = (await carsOf(h, first?.id ?? "")).filter((row) => row.status === "shown");
    const added = addSimilarCrvs(h);
    const asked = statsAsked(h).length;
    await says(h, phone, "any price");
    const sent = h.messaging.bodies(phone).at(-1) ?? "";
    expect(sent).toMatch(/^Changed\. /);
    expect(sent).toMatch(/\n\n4\. 2018 Honda CR-V EX\n[\s\S]*About \$900 under similar cars/);
    expect(statsAsked(h).slice(asked)).toHaveLength(1);
    const changed = (await searchesOf(h, scope)).find((row) => row.replaces === first?.id);
    const rows = await carsOf(h, changed?.id ?? "");
    expect(rows.filter((row) => added.includes(row.vin) && row.similarCount === 10)).toHaveLength(
      10,
    );
    // The cars carried over were of no group asked about at the change.
    for (const old of shownBefore) {
      expect(rows.find((row) => row.vin === old.vin)).toMatchObject({
        status: "shown",
        similarCount: null,
      });
    }
  });

  it.each([
    ["3", 3],
    ["2", 2],
    ["0", 0],
  ] as const)(
    "makes at most SIMILAR_CALLS_AT_SAVE=%s calls a save, one a group",
    async (setting, calls) => {
      const h = withSearch({}, { SIMILAR_CALLS_AT_SAVE: setting });
      const { phone, scope } = await greetedBuyer(h);
      const asked = statsAsked(h).length;
      await says(h, phone, "find me a cr-v");
      // The three cards are three years of CR-V, so three groups.
      const made = statsAsked(h).slice(asked);
      expect(made).toHaveLength(calls);
      expect(new Set(made.map((entry) => entry.query.years[0])).size).toBe(calls);
      const [search] = await searchesOf(h, scope);
      expect(search?.status).toBe("active");
      const cards = (await carsOf(h, search?.id ?? "")).filter((row) => row.status === "shown");
      expect(cards).toHaveLength(3);
      expect(cards.filter((row) => row.similarCount !== null)).toHaveLength(calls);
    },
  );

  it("saves the search and sends its cards without the comparison when the statistics call fails", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    addSimilarCrvs(h);
    const fake = fakeListings(h);
    const stats = vi.spyOn(fake, "priceStats").mockRejectedValue(new Error("statistics down"));
    let tried: number;
    try {
      await says(h, phone, "find me a cr-v");
    } finally {
      tried = stats.mock.calls.length;
      stats.mockRestore();
    }
    // One group, so one call, which failed.
    expect(tried).toBe(1);
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const sent = h.messaging.bodies(phone).at(-1) ?? "";
    expect(sent).toMatch(/^Watching for: Honda CR-V\./);
    expect(sent).toContain("\n\n3. 2018 Honda CR-V EX");
    expect(sent).not.toMatch(COMPARISON);
    expect((await carsOf(h, search?.id ?? "")).every((row) => row.similarCount === null)).toBe(
      true,
    );
    expect(lastOutput(h)).toMatchObject({ ok: true, status: "saved" });
    // The run's record says so in the desk's fixed words, and holds none of the provider's.
    const outcome = await outcomes(h, scope);
    expect(outcome).toContain(
      "error in save_search: the figure against similar cars: the listings search failed",
    );
    expect(outcome).not.toContain("statistics down");
  });

  it("saves the search without the comparison when the statistics' count is past what the column holds", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    addSimilarCrvs(h);
    const fake = fakeListings(h);
    // 2^31, one past a Postgres integer: stored, it aborted the whole save.
    const stats = vi.spyOn(fake, "priceStats").mockResolvedValue({
      data: { count: 2_147_483_648, median: 20_900 },
      usageClass: "facet_counts",
      costMicros: 3_000,
    });
    try {
      await says(h, phone, "find me a cr-v");
    } finally {
      stats.mockRestore();
    }
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    expect(h.messaging.bodies(phone).at(-1)).not.toMatch(COMPARISON);
    expect((await carsOf(h, search?.id ?? "")).every((row) => row.similarCount === null)).toBe(
      true,
    );
    expect(await outcomes(h, scope)).toContain(
      `error in save_search: the figure against similar cars: ${STATS_OUT_OF_RANGE}`,
    );
  });

  it("saves the search without the comparison when the day's listings budget runs out at it", async () => {
    // The day's spending is everyone's in this file's database, so the cap is set for this
    // harness alone, just above what the earlier tests spent on the harness clock's day, and
    // the spending is brought to one listing search short of it: the save's search goes
    // through, and its statistics call is refused by the desk before the provider is asked.
    // (A database of its own for this test took longer than a test may on a real server.)
    const day = new ManualClock().now();
    day.setUTCHours(0, 0, 0, 0);
    const [spentRow] = await systemRun(database.db, (tx) =>
      tx
        .select({ total: sql<string | number>`coalesce(sum(${listingCalls.costMicros}), 0)` })
        .from(listingCalls)
        .where(gte(listingCalls.createdAt, day)),
    );
    const spent = Number(spentRow?.total ?? 0);
    const capCents = Math.floor(spent / 10_000) + 2;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = withSearch({}, { LISTINGS_DAILY_BUDGET_CENTS: String(capCents) });
      const { phone, scope } = await greetedBuyer(h);
      addSimilarCrvs(h);
      await systemRun(h.ambaron.db, (tx) =>
        tx.insert(listingCalls).values({
          kind: "search",
          costMicros: capCents * 10_000 - 1_000 - spent,
          createdAt: h.clock.now(),
        }),
      );
      const asked = statsAsked(h).length;
      await says(h, phone, "find me a cr-v");
      expect(statsAsked(h).slice(asked)).toHaveLength(0);
      const [search] = await searchesOf(h, scope);
      expect(search?.status).toBe("active");
      const sent = h.messaging.bodies(phone).at(-1) ?? "";
      expect(sent).toContain("\n\n1. 2018 Honda CR-V EX");
      expect(sent).not.toMatch(COMPARISON);
      const ledger = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(listingCalls).where(eq(listingCalls.customerId, scope.customerId)),
      );
      expect(ledger.map((call) => call.kind)).toEqual(["search"]);
      expect(await outcomes(h, scope)).toContain(
        "error in save_search: the figure against similar cars: the day's spending on car listings has reached its cap",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("makes no statistics call when the event is tried again and finds its text", async () => {
    const h = withSearch();
    const { scope } = await greetedBuyer(h);
    // On a paid plan, so that the second try gets past the plan's limit, which is asked before the
    // key is looked up, and reaches the text the first try recorded.
    await setPlan(h, scope, "owner_small");
    addSimilarCrvs(h);
    // Two tries of one event take the same keys (keyMaker), as the runner gives them.
    const eventId = randomUUID();
    const tryOnce = async () =>
      executeTool(
        {
          ...(await toolContext(h, scope)),
          similarCallsAtSave: 3,
          nextKey: keyMaker(eventId),
        },
        "save_search",
        JSON.stringify({ ...ALL_NULL, ...CRV }),
      );
    const before = fakeListings(h).queries.length;
    expect(await tryOnce()).toMatchObject({ ok: true, status: "saved" });
    expect(
      fakeListings(h)
        .queries.slice(before)
        .map((entry) => entry.kind),
    ).toEqual(["search", "priceStats"]);
    const after = fakeListings(h).queries.length;
    expect(await tryOnce()).toMatchObject({ ok: true, status: "saved" });
    expect(fakeListings(h).queries.length).toBe(after);
    expect(await searchesOf(h, scope)).toHaveLength(1);
  });

  it("is kept by the scheduled check, which asks no statistics for a search's first results", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    const added = addSimilarCrvs(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(searches)
        .set({ nextCheckAt: h.clock.now() })
        .where(eq(searches.id, search?.id ?? "")),
    );
    const asked = statsAsked(h).length;
    const pass = await checkFor(h).run();
    expect(pass).toMatchObject({ checked: 1, failed: 0, held: 0 });
    // Nothing new was listed, and a first result is neither news nor backlog, so the check
    // asks for no figure, and the one stored at the save stays as it was.
    expect(statsAsked(h).slice(asked)).toEqual([]);
    const rows = (await carsOf(h, search?.id ?? "")).filter((row) => added.includes(row.vin));
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      expect(row, row.vin).toMatchObject({ similarMedian: 20_900, similarCount: 10 });
    }
  });

  it("asks nothing when SIMILAR_CALLS_AT_SAVE is left out of the tools' context", async () => {
    const h = withSearch();
    const { scope } = await greetedBuyer(h);
    addSimilarCrvs(h);
    const before = fakeListings(h).queries.length;
    const ctx = await toolContext(h, scope);
    expect(ctx.similarCallsAtSave).toBeUndefined();
    await executeTool(ctx, "save_search", JSON.stringify({ ...ALL_NULL, ...CRV }));
    expect(
      fakeListings(h)
        .queries.slice(before)
        .map((entry) => entry.kind),
    ).toEqual(["search"]);
  });
});

describe("a changed search keeps the cars already shown", () => {
  const DAY_MS = 86_400_000;

  /** The buyer's live search: the one a change replaces next. */
  const live = async (h: Harness, scope: Parameters<typeof searchesOf>[1]) =>
    (await searchesOf(h, scope)).filter((row) => row.status === "active").at(-1);

  /** The cars a text names, in its order, from its stored payload. */
  async function carsOfText(h: Harness, actionId: string | null | undefined) {
    const [text] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ payload: actions.payload })
        .from(actions)
        .where(eq(actions.id, actionId ?? "")),
    );
    const named =
      (text?.payload as { cars?: { items: { listing: string }[] } } | undefined)?.cars?.items ?? [];
    const rows = await systemRun(h.ambaron.db, (tx) =>
      named.length === 0
        ? Promise.resolve([])
        : tx
            .select()
            .from(listings)
            .where(
              inArray(
                listings.id,
                named.map((item) => item.listing),
              ),
            ),
    );
    return named.flatMap((item) => rows.filter((row) => row.id === item.listing));
  }

  function changing(turns: Parameters<typeof searchScript>[0] = {}): Harness {
    const change = (args: Record<string, unknown>) =>
      onceWith("change_search", () => ({ search_id: SEARCH_ID.value, ...args }));
    return withSearch({
      "any price": change({ price_max: 50_000 }),
      "civics too": change({ models: ["CR-V", "Civic"] }),
      wider: change({ radius_miles: 75 }),
      "wider still": change({ radius_miles: 100 }),
      "what am i watching": (_request, outputs) => (outputs.length === 0 ? [] : undefined),
      "tell me about it": onceWith("car_details", () => ({ listing_id: SEARCH_ID.value })),
      ...turns,
    });
  }

  it("shows only cars not shown yet, numbered on from the last, and gives the shown ones their numbers in the new search", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    const before = (await carsOf(h, first?.id ?? "")).filter((car) => car.status === "shown");
    expect(before.map((car) => car.shownSeq).sort()).toEqual([1, 2, 3]);
    SEARCH_ID.value = first?.id ?? "";
    h.clock.advanceMinutes(5);
    const changedAt = h.clock.now();
    await says(h, phone, "any price");

    const changed = await live(h, scope);
    expect(changed).toMatchObject({ replaces: first?.id, priceMax: 50_000 });
    // The read-back's cards are the next three, none of them a car of 1 to 3.
    const cards = await carsOfText(h, changed?.readBackActionId);
    expect(cards).toHaveLength(3);
    expect(cards.map((car) => car.shownSeq)).toEqual([4, 5, 6]);
    const seenVins = before.map((car) => car.vin);
    expect(cards.some((car) => seenVins.includes(car.vin))).toBe(false);
    const sent = h.messaging.bodies(phone).at(-1) ?? "";
    expect(sent).toMatch(
      /^Changed\. Watching for: Honda CR-V\.\nAsking price under \$50,000\. Within 50 miles of 33101\.\n[^\n]+\n\nHere are the newest matches you have not seen yet\. The cars I already showed you keep their numbers\.\n\n4\. /,
    );
    expect(sent).toContain("\n\n6. ");
    expect(sent).not.toMatch(/^[123]\. /m);
    // In the new search, cars 1 to 3 are shown as they were: number, time and price.
    const rows = await carsOf(h, changed?.id ?? "");
    for (const old of before) {
      const kept = rows.find((row) => row.vin === old.vin);
      expect(kept, old.vin).toMatchObject({
        status: "shown",
        origin: "saved",
        shownSeq: old.shownSeq,
        shownAt: old.shownAt,
        shownPrice: old.shownPrice,
      });
      expect(kept?.id).not.toBe(old.id);
      expect(kept?.expiresAt.getTime()).toBe(changedAt.getTime() + 45 * DAY_MS);
    }
    // A first result never shown keeps a considered car's life.
    for (const row of rows.filter((car) => car.status === "considered")) {
      expect(row.expiresAt.getTime()).toBe(changedAt.getTime() + 7 * DAY_MS);
    }
    expect(lastOutput(h)).toMatchObject({
      ok: true,
      status: "saved",
      search_id: changed?.id,
      already_shown_kept: 3,
      note: expect.stringContaining(
        "The cars the buyer was already shown keep their numbers and were not shown again.",
      ),
    });

    // The model's note names each car once, by its row in the live search.
    await says(h, phone, "what am i watching");
    const request = h.model.requests.at(-1);
    const shown = (request ? whatTheModelKnows(request).cars_shown_recently : []) as {
      listing_id: string;
      search_id: string;
    }[];
    expect(shown).toHaveLength(6);
    expect(new Set(shown.map((car) => car.listing_id)).size).toBe(6);
    expect(shown.every((car) => car.search_id === changed?.id)).toBe(true);
    // And car_details by that id is the car the buyer knows as number 2.
    const two = rows.find((row) => row.shownSeq === 2);
    SEARCH_ID.value = two?.id ?? "";
    await says(h, phone, "tell me about it");
    expect(lastOutput(h)).toMatchObject({
      ok: true,
      car: { listing_id: two?.id, number_shown_with: 2, search_id: changed?.id },
    });
  });

  it("shows no car twice across quick changes, and says so when every match was already shown", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const shownOnce: string[] = [];
    const noteCards = async () => {
      const search = await live(h, scope);
      SEARCH_ID.value = search?.id ?? "";
      const cards = await carsOfText(h, search?.readBackActionId);
      shownOnce.push(...cards.map((car) => car.vin));
      return cards;
    };
    await noteCards();
    const counts: number[] = [];
    for (const text of ["any price", "civics too", "wider", "wider still"]) {
      h.clock.advanceMinutes(2);
      await says(h, phone, text);
      counts.push((await noteCards()).length);
    }
    // CR-Vs 4 to 6, then three Civics, then the last three Civics, then nothing new.
    expect(counts).toEqual([3, 3, 3, 0]);
    expect(shownOnce).toHaveLength(12);
    expect(new Set(shownOnce).size).toBe(12);
    const last = h.messaging.bodies(phone).at(-1) ?? "";
    expect(last).toMatch(
      /\n\nNothing new to show you right now: the newest matches are cars you have already seen\. They keep their numbers\.$/,
    );
    expect(last).not.toMatch(/^\d+\. /m);
    expect(
      h.messaging
        .partsSent(phone)
        .at(-1)
        ?.map((part) => part.type),
    ).toEqual(["text"]);
    expect(lastOutput(h)).toMatchObject({ ok: true, already_shown_kept: 12, cars_shown: [] });
    // Every car of the live search is shown, under the number it was first shown with.
    const rows = await carsOf(h, SEARCH_ID.value);
    expect(rows.filter((row) => row.status === "shown").map((row) => row.shownSeq)).toEqual(
      expect.arrayContaining([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    );
    // show_matches on it has nothing left to offer.
    expect(rows.some((row) => row.status === "considered")).toBe(false);
  });

  it("carries nothing when the change's read-back does not go out, and leaves the old search as it was", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    SEARCH_ID.value = first?.id ?? "";
    const before = await carsOf(h, first?.id ?? "");
    h.messaging.mode = "refuse";
    await says(h, phone, "any price");
    const all = await searchesOf(h, scope);
    const dead = all.find((row) => row.id !== first?.id);
    expect(dead?.status).toBe("pending");
    expect(all.find((row) => row.id === first?.id)?.status).toBe("active");
    const sortById = (rows: typeof before) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(sortById(await carsOf(h, first?.id ?? ""))).toEqual(sortById(before));
    const deadRows = await carsOf(h, dead?.id ?? "");
    expect(deadRows.length).toBeGreaterThan(3);
    expect(deadRows.every((row) => row.status === "considered" && row.shownAt === null)).toBe(true);
    expect(lastOutput(h)).not.toHaveProperty("already_shown_kept");
    // And the buyer's next list still carries on from the old search's three.
    h.messaging.mode = "ok";
    await says(h, phone, "any price");
    const cards = await carsOfText(h, (await live(h, scope))?.readBackActionId);
    expect(cards.map((car) => car.shownSeq)).toEqual([4, 5, 6]);
  });

  it("shows no car from a change whose read-back is still going out, nor from the search it replaced", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    SEARCH_ID.value = first?.id ?? "";
    const oldVins = (await carsOf(h, first?.id ?? ""))
      .filter((car) => car.status === "shown")
      .map((car) => car.vin);
    // While the change's read-back is with the provider, a second run asks for the new
    // search's cars by its id.
    const ctx = await toolContext(h, scope);
    let answer: unknown;
    h.messaging.whileSending = async () => {
      h.messaging.whileSending = undefined;
      const [pending] = (await searchesOf(h, scope)).filter((row) => row.status === "pending");
      answer = await executeTool(
        ctx,
        "show_matches",
        JSON.stringify({ search_id: pending?.id, count: 3 }),
      );
    };
    const texts = h.messaging.bodies(phone).length;
    await says(h, phone, "any price");
    expect(answer).toEqual({
      ok: false,
      status: "read_back_on_its_way",
      error:
        "that search's read-back is still going out, and code shows its first cars with it. Nothing was sent. Do not repeat them.",
    });
    // Only the read-back went out, with cards 4 to 6, none of them a car already shown.
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    const changed = await live(h, scope);
    expect(changed?.replaces).toBe(first?.id);
    const cards = await carsOfText(h, changed?.readBackActionId);
    expect(cards.map((car) => car.shownSeq)).toEqual([4, 5, 6]);
    expect(cards.some((car) => oldVins.includes(car.vin))).toBe(false);
    const numbers = (await carsOf(h, changed?.id ?? ""))
      .flatMap((car) => (car.shownSeq === null ? [] : [car.shownSeq]))
      .sort();
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6]);
    // The replaced search is over: nothing is shown from it either.
    expect(
      await executeTool(ctx, "show_matches", JSON.stringify({ search_id: first?.id, count: 3 })),
    ).toMatchObject({ ok: false, status: "search_over" });
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("ends a change whose search the buyer ended while its read-back was going out, and carries nothing", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    SEARCH_ID.value = first?.id ?? "";
    const ctx = await toolContext(h, scope);
    let ended: unknown;
    // As the reviewer held it: the read-back is with the provider when the buyer's other text
    // ends the search it changes.
    h.messaging.whileSending = async () => {
      h.messaging.whileSending = undefined;
      ended = await executeTool(ctx, "end_search", JSON.stringify({ search_id: first?.id }));
    };
    await says(h, phone, "any price");
    expect(ended).toMatchObject({ ok: true, status: "ended" });
    const all = await searchesOf(h, scope);
    expect(all.map((row) => row.status)).toEqual(["ended", "ended"]);
    const changed = all.find((row) => row.replaces === first?.id);
    expect(changed?.endedAt).not.toBeNull();
    // Nothing carried: the cars shown under the old search are not shown in the new one.
    const oldShown = (await carsOf(h, first?.id ?? "")).filter((car) => car.status === "shown");
    const rows = await carsOf(h, changed?.id ?? "");
    for (const old of oldShown) {
      expect(rows.find((row) => row.vin === old.vin)?.status, old.vin).toBe("considered");
    }
    expect(lastOutput(h)).toMatchObject({ ok: false, status: "ended", search_status: "ended" });
    // Housekeeping checks neither.
    h.clock.advanceMinutes(3 * 24 * 60);
    await h.ambaron.housekeeping();
    expect((await searchesOf(h, scope)).every((row) => row.nextCheckAt === null)).toBe(true);
  });

  it("does not send a change's read-back once the search it changes has ended or it is no longer pending", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    /** A change of the search, recorded with its read-back and not yet sent, as a run leaves it. */
    const pendingChange = async () =>
      scope.run(async (tx) => {
        const [search] = await tx
          .insert(searches)
          .values({
            customerId: scope.customerId,
            status: "pending",
            makes: ["Honda"],
            models: ["CR-V"],
            postalCode: "33101",
            replaces: first?.id,
          })
          .returning({ id: searches.id });
        const { action } = await h.ambaron.outbox.record(tx, {
          customerId: scope.customerId,
          kind: "message.send",
          idempotencyKey: `late-read-back-${randomUUID()}`,
          payload: {
            conversationId,
            body: "Changed. Watching for: Honda CR-V.",
            readBack: { search: search?.id, replaces: first?.id },
          },
          status: "approved",
          grant: allowMessageToCustomer(),
        });
        await tx
          .update(searches)
          .set({ readBackActionId: action.id })
          .where(eq(searches.id, search?.id ?? ""));
        return { search: search?.id ?? "", action: action.id };
      });
    const texts = h.messaging.bodies(phone).length;
    // The successor was ended (a whole-message "end my search" ends dead pending ones too).
    const gone = await pendingChange();
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ status: "ended" }).where(eq(searches.id, gone.search)),
    );
    expect(await h.ambaron.outbox.dispatch(scope, gone.action)).toEqual({
      status: "failed",
      error: "the search this text reads back is no longer waiting for it",
    });
    // The predecessor was ended.
    const late = await pendingChange();
    await scope.run((tx) =>
      tx
        .update(searches)
        .set({ status: "ended", endedAt: h.clock.now() })
        .where(eq(searches.id, first?.id ?? "")),
    );
    expect(await h.ambaron.outbox.dispatch(scope, late.action)).toEqual({
      status: "failed",
      error: "the search this change replaces has ended",
    });
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    const rows = await searchesOf(h, scope);
    expect(rows.find((row) => row.id === late.search)?.status).toBe("pending");
    expect(rows.some((row) => row.status === "active")).toBe(false);
  });

  it("carries no number past two days, so no number names two cars, and does not say the cars keep theirs", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    SEARCH_ID.value = first?.id ?? "";
    const before = (await carsOf(h, first?.id ?? "")).filter((car) => car.status === "shown");
    // Three days on, past the two days that list numbers carry on for.
    h.clock.advanceMinutes(3 * 24 * 60);
    await says(h, phone, "any price");
    const changed = await live(h, scope);
    const rows = await carsOf(h, changed?.id ?? "");
    const shown = rows.filter((row) => row.status === "shown");
    expect(shown).toHaveLength(6);
    const numbers = shown.flatMap((row) => (row.shownSeq === null ? [] : [row.shownSeq]));
    expect(new Set(numbers).size).toBe(numbers.length);
    // The read-back's cards start again at 1, and the cars shown three days ago keep their
    // time and price but not their old numbers.
    const cards = await carsOfText(h, changed?.readBackActionId);
    expect(cards.map((car) => car.shownSeq)).toEqual([1, 2, 3]);
    for (const old of before) {
      expect(
        rows.find((row) => row.vin === old.vin),
        old.vin,
      ).toMatchObject({
        status: "shown",
        shownSeq: null,
        shownAt: old.shownAt,
        shownPrice: old.shownPrice,
      });
    }
    expect(h.messaging.bodies(phone).at(-1)).toMatch(
      /\n\nHere are the newest matches you have not seen yet\.\n\n1\. /,
    );
    expect(lastOutput(h)).toMatchObject({ already_shown_kept: 3 });
    expect(lastOutput(h).note).toContain(
      "The cars the buyer was already shown were not shown again.",
    );
    expect(lastOutput(h).note).not.toContain("keep their numbers");
  });

  it("carries only from the search a change replaces: a car of an earlier search in the chain is shown again", async () => {
    // A known limit (docs/searches.md), held here so that the contract and the code agree.
    const change = (args: Record<string, unknown>) =>
      onceWith("change_search", () => ({ search_id: SEARCH_ID.value, ...args }));
    const h = changing({
      "civics instead": change({ models: ["Civic"] }),
      "back to cr-vs": change({ models: ["CR-V"] }),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    const firstCards = await carsOfText(h, first?.readBackActionId);
    SEARCH_ID.value = first?.id ?? "";
    await says(h, phone, "civics instead");
    const civics = await live(h, scope);
    expect((await carsOfText(h, civics?.readBackActionId)).map((car) => car.model)).toEqual([
      "Civic",
      "Civic",
      "Civic",
    ]);
    SEARCH_ID.value = civics?.id ?? "";
    await says(h, phone, "back to cr-vs");
    const back = await live(h, scope);
    const again = await carsOfText(h, back?.readBackActionId);
    expect(again.map((car) => car.vin)).toEqual(firstCards.map((car) => car.vin));
    expect(again.map((car) => car.shownSeq)).toEqual([7, 8, 9]);
    expect(lastOutput(h)).toMatchObject({ already_shown_kept: 0 });
  });

  it("leaves a car told gone under the old search out of the carry", async () => {
    const h = changing();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const first = await live(h, scope);
    SEARCH_ID.value = first?.id ?? "";
    const [told] = (await carsOf(h, first?.id ?? "")).filter((row) => row.shownSeq === 1);
    // An alert told the buyer it is gone, though the provider still lists it.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ status: "gone" })
        .where(eq(listings.id, told?.id ?? "")),
    );
    await says(h, phone, "any price");
    const changed = await live(h, scope);
    const rows = await carsOf(h, changed?.id ?? "");
    const again = rows.find((row) => row.vin === told?.vin);
    // Not carried: a car of its own in the new search, never shown under it before now.
    expect(again?.shownSeq === 1).toBe(false);
    expect(rows.filter((row) => row.shownSeq !== null && row.shownSeq <= 3)).toHaveLength(2);
    expect(lastOutput(h)).toMatchObject({ already_shown_kept: 2 });
    expect((await carsOf(h, first?.id ?? "")).find((row) => row.id === told?.id)?.status).toBe(
      "gone",
    );
  });
});

/**
 * A context for calling a tool directly, as a second run of the buyer's would, beside the
 * harness's own runs. Its keys are its own, so they meet no text of the harness's runs.
 */
async function toolContext(h: Harness, scope: Parameters<typeof searchesOf>[1]) {
  const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
  if (!run) {
    throw new Error("the buyer should have had a run");
  }
  const ctx: ToolContext = {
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
  return ctx;
}

/** The id the scripts above name, set by each test before the text that uses it. */
const SEARCH_ID = { value: "" };

describe("pause_search, resume_search and end_search", () => {
  it("change the status and tell the buyer in fixed words, and refuse what does not fit", async () => {
    const h = harness(database, {
      script: searchScript({
        pause: onceWith("pause_search", () => ({ search_id: SEARCH_ID.value })),
        resume: onceWith("resume_search", () => ({ search_id: SEARCH_ID.value })),
        // Not "end" alone: that whole message is an opt-out word, settled before any model.
        "end it": onceWith("end_search", () => ({ search_id: SEARCH_ID.value })),
      }),
    });
    const { phone, scope } = await greetedBuyer(h);
    SEARCH_ID.value = await runningSearch(h, scope);
    const [search] = await searchesOf(h, scope);
    const fields = fieldsOf(search as SearchRow);
    const status = async () => (await searchesOf(h, scope))[0]?.status;
    await says(h, phone, "pause");
    expect(await status()).toBe("paused");
    expect(h.messaging.bodies(phone).at(-1)).toBe(pausedText(fields));
    await says(h, phone, "pause");
    expect(lastOutput(h)).toMatchObject({
      ok: false,
      error: "that search is not running, so it cannot be paused.",
    });
    await says(h, phone, "resume");
    expect(await status()).toBe("active");
    expect(h.messaging.bodies(phone).at(-1)).toBe(resumedText(fields, 1));
    await says(h, phone, "end it");
    expect(await status()).toBe("ended");
    expect(h.messaging.bodies(phone).at(-1)).toBe(endedText(fields));
    await says(h, phone, "resume");
    expect(lastOutput(h)).toMatchObject({ ok: false });
    expect(await status()).toBe("ended");
    expect(search?.id).toBe(SEARCH_ID.value);
  });

  it("resumes nothing past the plan's limit, and never a search whose read-back did not go out", async () => {
    const h = harness(database, {
      script: searchScript({
        resume: onceWith("resume_search", () => ({ search_id: SEARCH_ID.value })),
      }),
    });
    const { phone, scope } = await greetedBuyer(h);
    await runningSearch(h, scope);
    SEARCH_ID.value = await runningSearch(h, scope, { status: "paused", models: ["RAV4"] });
    await says(h, phone, "resume");
    expect(lastOutput(h)).toMatchObject({ ok: false, status: "over_plan_limit" });
    // A search that was pending when it was paused never had its read-back sent.
    const never = await systemRun(h.ambaron.db, async (tx) => {
      const [row] = await tx
        .insert(searches)
        .values({
          customerId: scope.customerId,
          status: "paused",
          models: ["Civic"],
          postalCode: "33101",
        })
        .returning({ id: searches.id });
      return row?.id ?? "";
    });
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ status: "ended" }).where(eq(searches.status, "active")),
    );
    SEARCH_ID.value = never;
    await says(h, phone, "resume");
    expect(lastOutput(h)).toMatchObject({
      ok: false,
      error:
        "that search was never read back to the buyer, so it cannot run. Save it again with save_search.",
    });
    expect(RESUME_OVER_LIMIT).toContain("no room");
  });
});

describe("show_matches and car_details", () => {
  it("texts the best cars not yet shown as numbered cards with their pages, marks them shown when sent, and says when none is left", async () => {
    const h = withSearch({
      "show me more": onceWith("show_matches", () => ({ search_id: SEARCH_ID.value, count: 5 })),
      "all of them": onceWith("show_matches", () => ({ search_id: SEARCH_ID.value, count: 5 })),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    SEARCH_ID.value = search?.id ?? "";
    const before = await carsOf(h, SEARCH_ID.value);
    const waiting = before.filter((car) => car.status === "considered").length;
    await says(h, phone, "show me more");
    const sent = h.messaging.bodies(phone).at(-1) ?? "";
    // The numbers carry on from the read-back's three.
    expect(sent).toMatch(/^4\. \d{4} Honda CR-V/);
    expect(sent).toContain("https://dealers.ambaron.test/");
    expect(sent.endsWith(matchesText(Math.min(5, waiting)))).toBe(true);
    const after = await carsOf(h, SEARCH_ID.value);
    expect(after.filter((car) => car.status === "shown")).toHaveLength(3 + Math.min(5, waiting));
    for (let shown = 3 + Math.min(5, waiting); shown < before.length; shown += 5) {
      await says(h, phone, "all of them");
    }
    await says(h, phone, "all of them");
    expect(lastOutput(h)).toMatchObject({ ok: false, status: "nothing_to_show" });
  });

  it("says the line after the cards in the singular for one car and in the plural for more", () => {
    expect(matchesText(1)).toBe(
      "That is the best match you have not seen yet. Ask me about it by its number.",
    );
    for (const cars of [2, 3, 5]) {
      expect(matchesText(cars)).toBe(
        "Those are the best matches you have not seen yet. Ask me about any of them by its number.",
      );
    }
  });

  it("records the singular line when one car is left unseen", async () => {
    const h = withSearch({
      "show me more": onceWith("show_matches", () => ({ search_id: SEARCH_ID.value, count: null })),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    SEARCH_ID.value = search?.id ?? "";
    // Leave one car the buyer has not seen.
    const waiting = (await carsOf(h, SEARCH_ID.value)).filter((car) => car.status === "considered");
    expect(waiting.length).toBeGreaterThan(1);
    const gone = waiting.slice(1).map((car) => car.id);
    await systemRun(h.ambaron.db, (tx) => tx.delete(listings).where(inArray(listings.id, gone)));
    await says(h, phone, "show me more");
    expect(lastOutput(h)).toMatchObject({ ok: true, status: "shown" });
    const recorded = await scope.run((tx) =>
      tx.select({ payload: actions.payload }).from(actions).where(eq(actions.kind, "message.send")),
    );
    // The show_matches text is the one whose cards carry their page addresses.
    const matches = recorded
      .map(
        (row) => row.payload as { body?: string; cars?: { items?: unknown; addresses?: boolean } },
      )
      .filter((payload) => payload.cars?.addresses === true);
    expect(matches.map((payload) => payload.body)).toEqual([matchesText(1)]);
    expect(matches[0]?.cars?.items).toEqual([{ listing: waiting[0]?.id }]);
    const sent = h.messaging.bodies(phone).at(-1) ?? "";
    expect(sent).toMatch(/^4\. \d{4} Honda CR-V/);
    expect(sent).not.toContain("\n\n5. ");
    expect(sent.endsWith(matchesText(1))).toBe(true);
  });

  it("refuses on a thread that holds no text of ours, in words that say it is not a failure, and sends nothing", async () => {
    const h = withSearch();
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
    if (!run || !search) {
      throw new Error("the search should have been saved by a run");
    }
    // A thread on the other channel, where Ambaron has not texted yet.
    const thread = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId, "sms"));
    const ctx: ToolContext = {
      scope,
      trust: "customer",
      runId: run.id,
      eventId: run.eventId,
      conversationId: thread,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      approvals: h.ambaron.approvals,
      listings: h.ambaron.listings,
      planSettings: h.ambaron.config,
      buyerWords: [],
      nextKey: keyMaker(run.eventId),
      replied: false,
      textsTried: 0,
      textUnconfirmed: false,
      approvalsAsked: 0,
      toolErrors: [],
    };
    const texts = h.messaging.bodies(phone).length;
    expect(
      await executeTool(ctx, "show_matches", JSON.stringify({ search_id: search.id, count: null })),
    ).toEqual(REPLY_FIRST);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect((await carsOf(h, search.id)).filter((car) => car.status === "shown")).toHaveLength(3);
  });

  it("hands the model a car's stored facts and page, and sends the buyer nothing", async () => {
    const h = withSearch({
      "tell me about it": onceWith("car_details", () => ({ listing_id: SEARCH_ID.value })),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    const [car] = (await carsOf(h, search?.id ?? "")).filter((row) => row.shownSeq === 1);
    SEARCH_ID.value = car?.id ?? "";
    const texts = h.messaging.bodies(phone).length;
    await says(h, phone, "tell me about it");
    expect(lastOutput(h)).toMatchObject({
      ok: true,
      car: {
        listing_id: car?.id,
        make: "Honda",
        model: "CR-V",
        price: car?.price,
        page_url: car?.pageUrl,
        number_shown_with: 1,
      },
    });
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
  });

  it("hands the model the dealer's fee and how the listing shows it, as stored", async () => {
    const h = withSearch({
      "tell me about it": onceWith("car_details", () => ({ listing_id: SEARCH_ID.value })),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    const [car] = (await carsOf(h, search?.id ?? "")).filter((row) => row.shownSeq === 1);
    SEARCH_ID.value = car?.id ?? "";
    // As the check, the owner role, would refresh them from the provider.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ estimatedDealerFees: 1_299, feeDisclosure: "added" })
        .where(eq(listings.id, SEARCH_ID.value)),
    );
    await says(h, phone, "tell me about it");
    expect(lastOutput(h)).toMatchObject({
      ok: true,
      car: { listing_id: car?.id, estimated_dealer_fees: 1_299, fee_disclosure: "added" },
    });
    // And a car with neither gives both as null, never left out.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ estimatedDealerFees: null, feeDisclosure: null })
        .where(eq(listings.id, SEARCH_ID.value)),
    );
    await says(h, phone, "tell me about it");
    const output = lastOutput(h) as { car?: Record<string, unknown> };
    expect(output.car).toHaveProperty("estimated_dealer_fees", null);
    expect(output.car).toHaveProperty("fee_disclosure", null);
  });
});

describe("what the model is shown of searches and cars", () => {
  it("names each car once, by the row the buyer was shown last, and of two shown together by the newer", async () => {
    const h = withSearch();
    const { scope } = await greetedBuyer(h);
    const [older, newer] = [await runningSearch(h, scope), await runningSearch(h, scope)];
    const at = (minutes: number) => new Date(h.clock.now().getTime() - minutes * 60_000);
    const row = (
      searchId: string,
      vin: string,
      over: { firstSeenAt: Date; shownAt: Date; shownSeq: number },
    ) => ({
      customerId: scope.customerId,
      searchId,
      provider: "stand-in",
      providerRef: `ref-${randomUUID()}`,
      vin,
      year: 2022,
      make: "Honda",
      model: "CR-V",
      status: "shown" as const,
      shownPrice: 25_000,
      lastSeenAt: over.firstSeenAt,
      expiresAt: new Date(h.clock.now().getTime() + 86_400_000),
      ...over,
    });
    const [later, carried] = ["1HGCR2F30HA000001", "1HGCR2F30HA000002"];
    const inserted = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(listings)
        .values([
          // Shown under the older search after the newer one had shown it, as number 5.
          row(older, later, { firstSeenAt: at(300), shownAt: at(10), shownSeq: 5 }),
          row(newer, later, { firstSeenAt: at(200), shownAt: at(100), shownSeq: 2 }),
          // Carried: the same shown_at as its source, first seen later.
          row(older, carried, { firstSeenAt: at(300), shownAt: at(50), shownSeq: 1 }),
          row(newer, carried, { firstSeenAt: at(20), shownAt: at(50), shownSeq: 1 }),
        ])
        .returning(),
    );
    const cars = await scope.run((tx) => recentlyShownCars(tx, h.clock.now(), 24));
    expect(cars.map((car) => [car.vin, car.searchId, car.shownSeq])).toEqual([
      [later, older, 5],
      [carried, newer, 1],
    ]);
    expect(inserted).toHaveLength(4);
  });

  it("lists the buyer's searches and the cars shown lately in the note code writes, and nothing of them in the rules", async () => {
    const h = withSearch({
      "what am i watching": (_request, outputs) => (outputs.length === 0 ? [] : undefined),
    });
    const { phone, scope } = await greetedBuyer(h);
    await says(h, phone, "find me a cr-v");
    await says(h, phone, "what am i watching");
    const request = h.model.requests.at(-1);
    const known = request ? whatTheModelKnows(request) : {};
    const [search] = await searchesOf(h, scope);
    expect(known.buyer_searches).toEqual([
      expect.objectContaining({
        search_id: search?.id,
        status: "active",
        models: ["CR-V"],
        wishes: "",
      }),
    ]);
    const shown = known.cars_shown_recently as Record<string, unknown>[];
    expect(shown).toHaveLength(3);
    expect(Object.keys(shown[0] ?? {}).sort()).toEqual(
      [
        "listing_id",
        "make",
        "miles",
        "model",
        "price",
        "search_id",
        "status",
        "trim",
        "year",
      ].sort(),
    );
    expect(request?.system).not.toContain(search?.id ?? "missing");
    expect(request?.system).toContain("call save_search");
    // The ban is on the figures of one particular car, not on every figure about cars: told
    // "any other figure about a car", real models refused a model line's fuel economy.
    expect(request?.system).toContain(
      "never type the price, the mileage or any other figure of one particular car yourself, whether it is in the buyer's lists or a car they tell you about",
    );
    expect(request?.system).toContain("The buyer may ask general questions about cars at any time");
    expect(request?.system).toContain(
      "only as approximate and for a version and model years you name",
    );
    expect(request?.system).toContain("Never make up a price for a car, listed or not");
    expect(request?.system).toContain('Put in "wishes" only what the fields cannot hold');
    // A search whose read-back did not go out is saved again only by save_search.
    expect(request?.system).toContain(
      `- "buyer_searches" in the note holds the buyer's searches. A search whose read-back did not go out was not saved and is not in it. A change whose read-back did not go out did not take effect: the search is there as it was. When the buyer asks again in a later message, or says to try again, call save_search for a search that was not saved and change_search for a change that did not take effect. Nothing else does it, and nothing sends the old text again.`,
    );
  });
});

describe("the trigger that holds a run to the read-back (drizzle/0002_search_read_back.sql)", () => {
  async function buyer() {
    const h = harness(database);
    const phone = newPhone();
    await h.text(phone, "hi");
    return { h, scope: await h.scopeFor(phone) };
  }

  it("refuses a run that stores a search as active, or with what a check writes", async () => {
    const { scope } = await buyer();
    const write = (values: Partial<typeof searches.$inferInsert>) =>
      refusal(
        scope.run((tx) =>
          tx
            .insert(searches)
            .values({ customerId: scope.customerId, postalCode: "33101", ...values }),
        ),
      );
    expect(await write({ status: "active" })).toContain("a run stores a search as pending");
    for (const values of [
      { nextCheckAt: new Date() },
      { lastCheckedAt: new Date() },
      { checkCount: 1 },
      { failedChecks: 1 },
      { idleAskedAt: new Date() },
    ]) {
      expect(await write(values), Object.keys(values)[0]).toContain(
        "a run stores a search with nothing a check writes",
      );
    }
    expect(await write({ status: "pending" })).toBe("nothing was refused");
  });

  it("makes a search active for a run only once that buyer's text that reads it back is recorded as sent", async () => {
    const { h, scope } = await buyer();
    const [search] = await scope.run((tx) =>
      tx
        .insert(searches)
        .values({ customerId: scope.customerId, postalCode: "33101", models: ["CR-V"] })
        .returning({ id: searches.id }),
    );
    const id = search?.id ?? "";
    const text = async (status: "approved" | "sent", readBack: string) => {
      const [row] = await scope.run((tx) =>
        tx
          .insert(actions)
          .values({
            customerId: scope.customerId,
            kind: "message.send",
            idempotencyKey: `trigger-${Math.random()}`,
            payload: { readBack: { search: readBack } },
            status,
            policyReason: "for a test",
          })
          .returning({ id: actions.id }),
      );
      return row?.id ?? "";
    };
    const activate = (readBackActionId: string | null) =>
      refusal(
        scope.run((tx) =>
          tx
            .update(searches)
            .set({ status: "active", readBackActionId })
            .where(eq(searches.id, id)),
        ),
      );
    const NOT_YET = "a search is made active only once the text that reads it back is sent";
    expect(await activate(null)).toContain(NOT_YET);
    expect(await activate(await text("approved", id))).toContain(NOT_YET);
    // A sent text that read back another search does not count.
    expect(await activate(await text("sent", "0b0f6c1e-6f0e-4d0a-9d57-2f5a3c1b7e11"))).toContain(
      NOT_YET,
    );
    // Nor does pausing it first and resuming it.
    await scope.run((tx) =>
      tx.update(searches).set({ status: "paused" }).where(eq(searches.id, id)),
    );
    expect(await activate(null)).toContain(NOT_YET);
    expect(await activate(await text("sent", id))).toBe("nothing was refused");
    // An ended search stays ended.
    await scope.run((tx) =>
      tx.update(searches).set({ status: "ended" }).where(eq(searches.id, id)),
    );
    expect(await activate(null)).toContain("an ended or replaced search stays so");
    // The owner role is not held by it: only owner code that checks writes the rest.
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ status: "active" }).where(eq(searches.id, id)),
    );
  });
});

describe("pause, resume and end my search past the allowance (docs/billing.md, rule 4)", () => {
  it("are acted on by code alone, in fixed words, and give the same answer when the event is run again", async () => {
    const h = harness(database, {
      script: searchScript({}),
      settings: { TEXTS_PER_MONTH_PAID: "1", TEXTS_GRACE_PAID: "0" },
    });
    const { phone, scope } = await greetedBuyer(h);
    const id = await runningSearch(h, scope);
    const asked = h.model.requests.length;
    const [row] = await searchesOf(h, scope);
    const fields = fieldsOf(row as SearchRow);
    await says(h, phone, "Pause");
    expect((await searchesOf(h, scope))[0]?.status).toBe("paused");
    expect(h.messaging.bodies(phone).at(-1)).toBe(pausedText(fields));
    await says(h, phone, "resume");
    expect((await searchesOf(h, scope))[0]?.status).toBe("active");
    expect(h.messaging.bodies(phone).at(-1)).toBe(resumedText(fields, 1));
    await says(h, phone, "end my search");
    expect((await searchesOf(h, scope))[0]).toMatchObject({ id, status: "ended" });
    expect(h.messaging.bodies(phone).at(-1)).toBe(endedText(fields));
    expect(h.model.requests).toHaveLength(asked);

    // The same event run again: the text is found by its key and nothing changes twice.
    const stored = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.customerId, scope.customerId)),
    );
    const endEvent = stored.find((entry) => entry.payload.body === "end my search");
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const sent = h.messaging.bodies(phone).length;
    const answer = await h.ambaron.commands.find("end my search")?.({
      scope,
      eventId: endEvent?.id ?? "",
      plan: "free",
      message: {
        id: "0b0f6c1e-6f0e-4d0a-9d57-2f5a3c1b7e11",
        conversationId,
        channel: "imessage",
        body: "end my search",
        createdAt: h.clock.now(),
      },
    });
    expect(answer).toBe("done");
    expect(h.messaging.bodies(phone)).toHaveLength(sent);
    expect((await searchesOf(h, scope))[0]?.status).toBe("ended");
  });
});
