// The listings provider's dealer lookups (docs/listings.md, "Dealer lookups"): called only
// through the desk, as a call of their own kind counted against the day's cap, cleaned like every
// other field, and with the street address shown and never stored. The Visor adapter is tested
// with its own fetch: nothing here reaches the network.

import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import { cleanDealer, ListingDesk, websiteHost } from "../src/listings/desk.js";
import { FAKE_DEALER_COST, FakeListings } from "../src/listings/fake.js";
import { ListingSearchError } from "../src/listings/types.js";
import { VisorListings } from "../src/listings/visor.js";
import { MemoryLedger, StubProvider, stubDesk } from "./listing-fixtures.js";

const NUL = String.fromCharCode(0);
const OVERRIDE = String.fromCharCode(0x202e);

function fakeDesk(budgetCents = 200) {
  const clock = new ManualClock("2026-11-29T15:00:00.000Z");
  const provider = new FakeListings({ clock });
  const ledger = new MemoryLedger();
  const desk = new ListingDesk({
    provider,
    ledger,
    clock,
    dailyBudgetCents: budgetCents,
    photosMinForReal: 4,
    log: () => {},
  });
  return { desk, provider, ledger };
}

async function failure(work: Promise<unknown>): Promise<ListingSearchError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ListingSearchError) {
      return error;
    }
    throw error;
  }
  throw new Error("nothing was refused");
}

describe("finding a dealer through the desk", () => {
  it("finds the stand-in's dealers by name, keeps to a town, and records each call's cost as a dealer lookup", async () => {
    const { desk, provider, ledger } = fakeDesk();
    const found = await desk.findDealers({ name: "Sunfield Honda" });
    expect(found).toEqual([
      {
        provider: "stand-in",
        ref: "00000000-0000-4000-8000-000000000004",
        name: "Sunfield Honda",
        website: "https://www.sunfield-honda.example/",
        street: "130 Example Way",
        city: "Doral",
        state: "FL",
        postalCode: "33101",
      },
    ]);
    expect(await desk.findDealers({ name: "Sunfield", town: "doral" })).toHaveLength(1);
    expect(await desk.findDealers({ name: "Sunfield", town: "Miami" })).toEqual([]);
    expect(provider.dealerLookups).toHaveLength(3);
    expect(ledger.entries.map((entry) => [entry.kind, entry.costMicros])).toEqual([
      ["dealer_lookup", FAKE_DEALER_COST],
      ["dealer_lookup", FAKE_DEALER_COST],
      ["dealer_lookup", FAKE_DEALER_COST],
    ]);
  });

  it("finds a dealer by its website, compared by host with or without www", async () => {
    const { desk, provider } = fakeDesk();
    const found = await desk.findDealers({ website: "http://sunfield-honda.example/new-cars" });
    expect(found.map((dealer) => dealer.name)).toEqual(["Sunfield Honda"]);
    expect(provider.dealerLookups.at(-1)).toEqual({
      q: "sunfield-honda.example",
      state: null,
      limit: 50,
    });
    expect(await failure(desk.findDealers({ website: "not a web address" }))).toMatchObject({
      message: "a dealer is found by a website written as a web address",
    });
  });

  it("reads one dealer by the provider's id, and answers none for an id it does not know", async () => {
    const { desk } = fakeDesk();
    const dealer = await desk.dealer("00000000-0000-4000-8000-000000000001");
    expect(dealer).toMatchObject({ name: "Bayside Motors", city: "Miami" });
    expect(await desk.dealer("00000000-0000-4000-8000-000000000099")).toBeNull();
    expect(await failure(desk.dealer(" spaced id "))).toMatchObject({
      message: "a dealer is named by the provider's id for it",
    });
  });

  it("refuses a dealer lookup once the day's spending has reached the cap, as every call is", async () => {
    const { desk, ledger } = fakeDesk(0);
    expect(await failure(desk.findDealers({ name: "Bayside" }))).toMatchObject({
      message:
        "the day's spending on car listings has reached its cap, so no search runs until tomorrow (UTC)",
    });
    expect(ledger.entries).toEqual([]);
  });

  it("refuses in fixed words when the provider has no dealer lookup, and when none is connected", async () => {
    const { desk } = stubDesk({ provider: new StubProvider() });
    expect(await failure(desk.findDealers({ name: "Bayside" }))).toMatchObject({
      message: "the listings provider has no dealer lookup",
    });
    const off = new ListingDesk({
      provider: undefined,
      ledger: new MemoryLedger(),
      clock: new ManualClock(),
      dailyBudgetCents: 200,
      photosMinForReal: 4,
    });
    expect(await failure(off.dealer("d1"))).toMatchObject({
      message: "no listings provider is connected",
    });
  });

  it("cleans every field it reads and drops a dealer with no id or no name", () => {
    expect(cleanDealer({ name: "No id" }, "visor")).toBeUndefined();
    expect(cleanDealer({ dealer_id: "abc" }, "visor")).toBeUndefined();
    const cleaned = cleanDealer(
      {
        dealer_id: "abc-1",
        name: `Bay${NUL}side${OVERRIDE} Motors${"x".repeat(200)}`,
        city: "Miami",
        state: "Florida",
        postal_code: "33101-1234",
        website: "http://bayside.example/",
        phone: "+1 305 555 0100",
        sales_hours: { monday: null },
        address: { line1: "1 Example Way", city: "Miami" },
        makes: ["honda"],
      },
      "visor",
    );
    expect(cleaned).toMatchObject({
      ref: "abc-1",
      website: "https://bayside.example/",
      state: null,
      postalCode: "33101",
      street: "1 Example Way",
    });
    expect(cleaned?.name.length).toBeLessThanOrEqual(80);
    expect(cleaned?.name.includes(NUL) || cleaned?.name.includes(OVERRIDE)).toBe(false);
    // Nothing of the provider's but these fields is carried: no phone, no hours, no makes.
    expect(Object.keys(cleaned ?? {}).sort()).toEqual(
      ["city", "name", "postalCode", "provider", "ref", "state", "street", "website"].sort(),
    );
    for (const website of [
      "https://192.0.2.1/",
      "https://dealer.local/",
      "ftp://dealer.example/",
      "https://user:pass@dealer.example/",
    ]) {
      expect(cleanDealer({ dealer_id: "x", name: "X", website }, "visor")?.website, website).toBe(
        null,
      );
    }
  });

  it("judges a website by its characters as given, and keeps a state only when the whole field is two capitals", () => {
    for (const website of [
      `https://deal${NUL}er.example/`,
      `https://dealer.example/${OVERRIDE}`,
      "https://dealer.example/ cars",
      `https://dealer.example/${String.fromCharCode(0x200b)}`,
      "https://dealer.example/{id}",
    ]) {
      expect(cleanDealer({ dealer_id: "x", name: "X", website }, "visor")?.website, website).toBe(
        null,
      );
    }
    for (const [state, kept] of [
      ["FL", "FL"],
      ["fl", null],
      [" FL", null],
      ["FL ", null],
      ["FLA", null],
      [`F${NUL}L`, null],
    ] as const) {
      expect(cleanDealer({ dealer_id: "x", name: "X", state }, "visor")?.state, state).toBe(kept);
    }
  });

  it("compares websites by their host alone", () => {
    expect(websiteHost("https://www.Dealer.example/cars")).toBe("dealer.example");
    expect(websiteHost("dealer.example")).toBe("dealer.example");
    expect(websiteHost("http://localhost/")).toBeUndefined();
    expect(websiteHost(42)).toBeUndefined();
  });
});

type Fetch = typeof globalThis.fetch;

function answering(status: number, body: unknown, headers: Record<string, string> = {}) {
  const seen: { url: string; authorization: string | null }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(JSON.stringify(body), { status, headers });
  }) as Fetch;
  return { fetch, seen };
}

describe("Visor's dealer lookups", () => {
  const KEY = "vk_test_key_that_guards_nothing";
  const DEALER = {
    dealer_id: "8d4c5a5e-1d1f-4a35-9a3e-2b8f4b7d1a10",
    name: "Example Honda",
    city: "Doral",
    state: "FL",
    postal_code: "33178",
    country: "US",
    latitude: 25.8,
    longitude: -80.3,
    type: "franchise",
    website: "https://www.examplehonda.example",
    makes: ["honda"],
    dealer_group: null,
    listing_count: 312,
    phone: "+13055550100",
    address: {
      line1: "1 Example Way",
      city: "Doral",
      state: "FL",
      postal_code: "33178",
      country: "US",
    },
    sales_hours: null,
  };

  it("searches with q, state and limit, and returns the rows as they came with the call's cost", async () => {
    const { fetch, seen } = answering(
      200,
      {
        data: [DEALER],
        pagination: { limit: 5, offset: 0, total: 1, next_offset: null },
        meta: {},
      },
      { "x-usage-class": "dealer_lookup", "x-usage-cost-micros": "1000" },
    );
    const visor = new VisorListings({ apiKey: KEY, fetch });
    const answer = await visor.findDealers({ q: "example honda", state: "FL", limit: 5 });
    expect(seen).toEqual([
      {
        url: "https://api.visor.vin/v1/dealers?q=example+honda&state=FL&limit=5",
        authorization: `Bearer ${KEY}`,
      },
    ]);
    expect(answer).toEqual({
      data: { dealers: [DEALER] },
      usageClass: "dealer_lookup",
      costMicros: 1000,
    });
  });

  it("reads one dealer by its id, a 404 as no dealer, and a cost it cannot read as the documented one", async () => {
    const found = answering(200, { data: DEALER, meta: {} });
    const visor = new VisorListings({ apiKey: KEY, fetch: found.fetch });
    expect(await visor.dealer(DEALER.dealer_id)).toEqual({
      data: { dealer: DEALER },
      usageClass: "dealer_lookup",
      costMicros: 1_000,
    });
    expect(found.seen[0]?.url).toBe(`https://api.visor.vin/v1/dealers/${DEALER.dealer_id}`);
    const missing = answering(404, {
      _tag: "NotFound",
      error: { type: "not_found_error", code: "not_found", message: "Dealer was not found." },
    });
    expect(
      (await new VisorListings({ apiKey: KEY, fetch: missing.fetch }).dealer("x")).data,
    ).toEqual({ dealer: null });
  });

  it("reports a refusal in its own words and never the provider's", async () => {
    const said = "Your key sk_live_123 is not allowed: dealers.read";
    const refused = answering(403, {
      error: { type: "permission_error", code: "missing_scope", message: said },
    });
    const error = await failure(
      new VisorListings({ apiKey: KEY, fetch: refused.fetch }).findDealers({
        q: "x",
        state: null,
        limit: 5,
      }),
    );
    expect(error.message).toBe("the listings provider refused the key");
    expect(error.details.status).toBe(403);
    const unreadable = answering(200, { data: "not a list" });
    expect(
      (
        await failure(
          new VisorListings({ apiKey: KEY, fetch: unreadable.fetch }).findDealers({
            q: "x",
            state: null,
            limit: 5,
          }),
        )
      ).message,
    ).toBe("the listings provider's answer could not be read");
  });

  it("records what a call was charged before it judges the answer: an unreadable body, a 404 and a refusal with a cost", async () => {
    const charged = { "x-usage-class": "dealer_lookup", "x-usage-cost-micros": "2500" };
    const desk = (fetch: Fetch) => {
      const ledger = new MemoryLedger();
      const clock = new ManualClock("2026-11-29T15:00:00.000Z");
      return {
        ledger,
        desk: new ListingDesk({
          provider: new VisorListings({ apiKey: KEY, fetch }),
          ledger,
          clock,
          dailyBudgetCents: 200,
          photosMinForReal: 4,
          log: () => {},
        }),
      };
    };
    const unreadable = desk(answering(200, { data: "not a list" }, charged).fetch);
    expect((await failure(unreadable.desk.findDealers({ name: "Example" }))).message).toBe(
      "the listings provider's answer could not be read",
    );
    expect(unreadable.ledger.entries.map((entry) => entry.costMicros)).toEqual([2500]);
    const missing = desk(answering(404, { _tag: "NotFound" }, charged).fetch);
    expect(await missing.desk.dealer("8d4c5a5e-1d1f-4a35-9a3e-2b8f4b7d1a10")).toBeNull();
    expect(missing.ledger.entries.map((entry) => entry.costMicros)).toEqual([2500]);
    const refused = desk(answering(403, { error: {} }, charged).fetch);
    await failure(refused.desk.findDealers({ name: "Example" }));
    expect(refused.ledger.entries.map((entry) => entry.costMicros)).toEqual([2500]);
  });
});
