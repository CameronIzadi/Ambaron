// A sentence typed on the website's search page, read by the listings provider's own parser into
// the form's fields (docs/listings.md, "Reading a sentence"): called only through the desk, as a
// call of its own kind counted against the day's cap, and with only the form's fields read back,
// each held to what the form takes. The Visor adapter is tested with its own fetch: nothing here
// reaches the network.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import { ListingDesk, readUnderstood } from "../src/listings/desk.js";
import { FAKE_DEALER_COST, FakeListings } from "../src/listings/fake.js";
import { ListingSearchError } from "../src/listings/types.js";
import { VisorListings } from "../src/listings/visor.js";
import { MemoryLedger, StubProvider, stubDesk } from "./listing-fixtures.js";

type Fetch = typeof globalThis.fetch;

const KEY = "vk_test_0123456789abcdef";
const NOW = new Date("2026-12-06T15:00:00.000Z");

function answering(status: number, body: unknown, headers: Record<string, string> = {}) {
  const seen: { url: string; authorization: string | null }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }) as Fetch;
  return { fetch, seen };
}

function fakeDesk(budgetCents = 200) {
  const clock = new ManualClock(NOW.toISOString());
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

const NOTHING = {
  make: null,
  model: null,
  yearMin: null,
  yearMax: null,
  priceMax: null,
  milesMax: null,
  inventory: null,
  postalCode: null,
  radiusMiles: null,
};

describe("the Visor adapter's sentence reading", () => {
  it("says at its top that it has not met the live service", () => {
    const text = readFileSync(new URL("../src/listings/visor.ts", import.meta.url), "utf8");
    const top = text.slice(0, text.indexOf("import "));
    expect(top).toContain("NEVER RUN AGAINST VISOR: `understand` (`GET /v1/search/understand`)");
  });

  it("asks search/understand with q and the ZIP, and returns data as it came with the call's cost", async () => {
    const data = {
      q: "used honda cr-v under 25k",
      filters: { make: ["Honda"] },
      interpretations: [{ title: "Honda CR-V", explained_words: [], listings_query: {} }],
    };
    const { fetch, seen } = answering(
      200,
      { data, meta: { location: { postal_code: "33101" } } },
      { "x-usage-class": "dealer_lookup", "x-usage-cost-micros": "1000" },
    );
    const visor = new VisorListings({ apiKey: KEY, fetch });
    const answer = await visor.understand({ q: "used honda cr-v under 25k", postalCode: "33101" });
    expect(seen).toEqual([
      {
        url: "https://api.visor.vin/v1/search/understand?q=used+honda+cr-v+under+25k&postal_code=33101",
        authorization: `Bearer ${KEY}`,
      },
    ]);
    expect(answer).toEqual({
      data: { understood: data },
      usageClass: "dealer_lookup",
      costMicros: 1000,
    });
    const noZip = answering(200, { data });
    await new VisorListings({ apiKey: KEY, fetch: noZip.fetch }).understand({
      q: "a civic",
      postalCode: null,
    });
    expect(noZip.seen[0]?.url).toBe("https://api.visor.vin/v1/search/understand?q=a+civic");
  });

  it("reports an answer it cannot read, and a refusal, in its own words with the cost", async () => {
    const unreadable = answering(
      200,
      { data: "not a record" },
      { "x-usage-class": "dealer_lookup", "x-usage-cost-micros": "1000" },
    );
    const error = await failure(
      new VisorListings({ apiKey: KEY, fetch: unreadable.fetch }).understand({
        q: "a civic",
        postalCode: null,
      }),
    );
    expect(error.message).toBe("the listings provider's answer could not be read");
    expect(error.details.costMicros).toBe(1000);
    const said = "Your key sk_live_123 is not allowed";
    const refused = answering(403, { error: { type: "permission_error", message: said } });
    const refusal = await failure(
      new VisorListings({ apiKey: KEY, fetch: refused.fetch }).understand({
        q: "a civic",
        postalCode: null,
      }),
    );
    expect(refusal.message).not.toContain("sk_live");
    expect(refusal.details.status).toBe(403);
  });
});

describe("reading a sentence through the desk", () => {
  it("fills the form's fields from the stand-in and records the call as its own kind", async () => {
    const { desk, provider, ledger } = fakeDesk();
    const understood = await desk.understand(
      "A used Honda CR-V, 2021 or 2023, under $28,000",
      "33101",
      NOW,
      { customerId: "00000000-0000-4000-8000-0000000000c1" },
    );
    expect(understood).toEqual({
      ...NOTHING,
      make: "Honda",
      model: "CR-V",
      yearMin: 2021,
      yearMax: 2023,
      priceMax: 28_000,
      inventory: "used",
      postalCode: "33101",
    });
    expect(provider.understandings).toEqual([
      { q: "A used Honda CR-V, 2021 or 2023, under $28,000", postalCode: "33101" },
    ]);
    expect(ledger.entries.map((entry) => [entry.kind, entry.costMicros, entry.customerId])).toEqual(
      [["understand", FAKE_DEALER_COST, "00000000-0000-4000-8000-0000000000c1"]],
    );
  });

  it("sends the person's words with line breaks and invisible characters as spaces, cut to 200", async () => {
    const { desk, provider } = fakeDesk();
    const hidden = String.fromCharCode(0x202e);
    await desk.understand(`a civic\nunder${hidden}$20k`, "not a zip", NOW);
    expect(provider.understandings.at(-1)).toEqual({ q: "a civic under $20k", postalCode: null });
    await desk.understand("x".repeat(400), null, NOW);
    expect(provider.understandings.at(-1)?.q).toHaveLength(200);
    expect(await failure(desk.understand("  a ", null, NOW))).toMatchObject({
      message: "a sentence to read has at least two letters",
    });
  });

  it("refuses once the day's cap is reached, and in fixed words with no reader or no provider", async () => {
    const capped = fakeDesk(0);
    expect(await failure(capped.desk.understand("a civic", null, NOW))).toMatchObject({
      message:
        "the day's spending on car listings has reached its cap, so no search runs until tomorrow (UTC)",
    });
    expect(capped.provider.understandings).toEqual([]);
    const { desk } = stubDesk({ provider: new StubProvider() });
    expect(await failure(desk.understand("a civic", null, NOW))).toMatchObject({
      message: "the listings provider cannot read a sentence",
    });
  });
});

describe("what the desk takes from a read sentence", () => {
  it("reads the first interpretation's listings query, best first, and else the filters", () => {
    const raw = {
      filters: { make: ["Mazda"] },
      interpretations: [
        {
          title: "Toyota RAV4",
          listings_query: {
            make: ["Toyota", "Honda"],
            model: "RAV4,CR-V",
            year: [2022, 2020, "2021"],
            max_price: 30000,
            max_mileage: "40000",
            inventory_type: ["used", "certified"],
            postal_code: "33130",
            radius: 75,
          },
        },
        { title: "Honda", listings_query: { make: ["Honda"] } },
      ],
    };
    expect(readUnderstood(raw, NOW)).toEqual({
      make: "Toyota",
      model: "RAV4",
      yearMin: 2020,
      yearMax: 2022,
      priceMax: 30_000,
      milesMax: 40_000,
      inventory: "used",
      postalCode: "33130",
      radiusMiles: 75,
    });
    expect(readUnderstood({ filters: { make: "Mazda" }, interpretations: [] }, NOW)).toEqual({
      ...NOTHING,
      make: "Mazda",
    });
  });

  it("leaves out what the form cannot take, and reads nothing from an answer it cannot read", () => {
    const raw = {
      interpretations: [
        {
          listings_query: {
            make: ["https://evil.example/x"],
            model: [{ not: "a name" }],
            year: [1950, 2999, 2.5],
            max_price: -1,
            max_mileage: 9_000_000,
            inventory_type: ["new", "used"],
            postal_code: "3313",
            radius: 900,
            dealer_id: "abc",
          },
        },
      ],
    };
    expect(readUnderstood(raw, NOW)).toEqual(NOTHING);
    expect(readUnderstood("nonsense", NOW)).toEqual(NOTHING);
    expect(readUnderstood({ interpretations: [{ listings_query: "x" }] }, NOW)).toEqual(NOTHING);
    expect(
      readUnderstood({ interpretations: [{ listings_query: { inventory_type: "new" } }] }, NOW),
    ).toEqual({ ...NOTHING, inventory: "new" });
  });
});
