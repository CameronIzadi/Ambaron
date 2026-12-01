// The Visor adapter, tested with its own fetch: nothing here reaches the network. The answers
// are made-up data in exactly the shapes Visor gave on 27 November 2026 (docs/listings.md).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type ListingQuery, ListingSearchError } from "../src/listings/types.js";
import { VisorListings } from "../src/listings/visor.js";
import { checkFields, queryOf } from "../src/searches/fields.js";
import { listingQuery, stubDesk, visorRow } from "./listing-fixtures.js";

type Fetch = typeof globalThis.fetch;

const NOW = new Date("2026-11-29T15:00:00.000Z");

const KEY = "vk_test_0123456789abcdef";

interface Seen {
  url: URL;
  init: RequestInit | undefined;
}

/** A fetch that answers every request with this status, body and headers, and notes each request. */
function answering(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: new URL(String(input)), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }) as Fetch;
  return { fetch: fake, seen };
}

const LISTINGS_ANSWER = {
  data: [visorRow(), visorRow()],
  pagination: { limit: 25, offset: 0, total: 398, next_offset: 25 },
  meta: {},
};
const LISTINGS_HEADERS = { "X-Usage-Class": "listing_search", "X-Usage-Cost-Micros": "2000" };
const FACETS_ANSWER = {
  data: {
    total: 398,
    stats: {
      price: {
        min: 16563,
        max: 28000,
        count: 398,
        missing: 0,
        mean: 25210.3,
        median: 25634,
        stddev: 2156.5,
      },
    },
  },
};
const FACETS_HEADERS = { "X-Usage-Class": "facet_counts", "X-Usage-Cost-Micros": "3000" };

function adapter(fetch: Fetch, baseUrl?: string) {
  return new VisorListings({ apiKey: KEY, fetch, ...(baseUrl ? { baseUrl } : {}) });
}

async function searchOnce(over: Parameters<typeof listingQuery>[0] = {}) {
  const { fetch, seen } = answering(200, LISTINGS_ANSWER, LISTINGS_HEADERS);
  await adapter(fetch).search(listingQuery(over));
  const [request] = seen;
  if (!request) {
    throw new Error("no request was made");
  }
  return request;
}

describe("the Visor adapter's notice", () => {
  it("says at its top what has met the live service and what has not", () => {
    const text = readFileSync(new URL("../src/listings/visor.ts", import.meta.url), "utf8");
    const top = text.slice(0, text.indexOf("import "));
    expect(top).toContain("27 November 2026");
    expect(top).toContain("RUN AGAINST THE LIVE SERVICE BY THIS FILE ON 28 NOVEMBER 2026, IN PART");
    expect(top).toContain("NOT RUN against Visor by this file");
  });

  it("says that the dealer's fee and its disclosure were added from the documentation and have not met the live service", () => {
    const text = readFileSync(new URL("../src/listings/visor.ts", import.meta.url), "utf8");
    const top = text.slice(0, text.indexOf("import "));
    expect(top).toContain("TWO FIELDS NOT MET BY THE LIVE SERVICE");
    expect(top).toContain("`estimated_dealer_fees` and `fee_disclosure`");
    expect(top).toContain("29 November 2026 from Visor's documentation alone");
  });

  it("says that the stock number was added from the documentation and has not met the live service", () => {
    const text = readFileSync(new URL("../src/listings/visor.ts", import.meta.url), "utf8");
    const top = text.slice(0, text.indexOf("import "));
    expect(top).toContain("ONE MORE FIELD NOT MET BY THE LIVE SERVICE");
    expect(top).toContain("`stock_number` was added to VISOR_FIELDS on 1");
    expect(top).toContain("No request with it in `fields` has been sent to");
  });
});

describe("the query the Visor adapter builds", () => {
  it("asks for listings with a bearer key, by GET, and nothing else in the request", async () => {
    const request = await searchOnce();
    expect(request.url.origin + request.url.pathname).toBe("https://api.visor.vin/v1/listings");
    expect(request.init?.method).toBe("GET");
    expect(request.init?.body).toBeUndefined();
    const headers = (request.init?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("asks for exactly the fields taken", async () => {
    const request = await searchOnce();
    // Written out from docs/listings.md, "Fields taken", and not read from the adapter, so a
    // field added to the adapter alone fails here.
    expect(request.url.searchParams.get("fields")?.split(",")).toEqual([
      "id",
      "vin",
      "year",
      "make",
      "model",
      "trim",
      "body_type",
      "drivetrain",
      "fuel_type",
      "exterior_color",
      "base_exterior_color",
      "miles",
      "price",
      "price_with_fees",
      "estimated_dealer_fees",
      "fee_disclosure",
      "days_on_market",
      "listed_at",
      "inventory_type",
      "title_status",
      "previous_use",
      "inventory_status",
      "stock_number",
      "vdp_url",
      "dealer_id",
      "dealer_name",
      "city",
      "state",
      "distance_miles",
      "photo_urls",
    ]);
  });

  it("sends only the ZIP code, the radius, the order and the limit for an empty query", async () => {
    const request = await searchOnce();
    expect([...request.url.searchParams.keys()].sort()).toEqual(
      ["fields", "limit", "postal_code", "radius", "sort"].sort(),
    );
    expect(request.url.searchParams.get("postal_code")).toBe("33101");
    expect(request.url.searchParams.get("radius")).toBe("50");
    expect(request.url.searchParams.get("limit")).toBe("25");
  });

  it.each<[string, Partial<ListingQuery>, string, string]>([
    ["makes", { makes: ["Honda", "Toyota"] }, "make", "Honda,Toyota"],
    ["models", { models: ["CR-V", "RAV4", "CX-5"] }, "model", "CR-V,RAV4,CX-5"],
    ["trims", { trims: ["EX"] }, "trim", "EX"],
    ["years", { years: [2022, 2023, 2024] }, "year", "2022,2023,2024"],
    ["pre-owned", { inventory: ["used", "certified"] }, "inventory_type", "used,certified"],
    ["new", { inventory: ["new"] }, "inventory_type", "new"],
    ["body types", { bodyTypes: ["SUV"] }, "body_type", "SUV"],
    ["drivetrains", { drivetrains: ["AWD", "4WD"] }, "drivetrain", "AWD,4WD"],
    ["fuel types", { fuelTypes: ["Hybrid"] }, "fuel_type", "Hybrid"],
    ["transmissions", { transmissions: ["Automatic"] }, "transmission", "Automatic"],
    ["a top price", { priceMax: 28000 }, "max_price", "28000"],
    ["a top mileage", { milesMax: 40000 }, "max_mileage", "40000"],
    ["colours", { colors: ["Red", "Blue"] }, "base_exterior_color", "Red,Blue"],
    ["colours left out", { excludeColors: ["White"] }, "exclude_base_exterior_color", "White"],
    ["features", { features: ["apple_carplay"] }, "features", "apple_carplay"],
    ["uses left out", { excludePreviousUse: ["rental"] }, "exclude_previous_use", "rental"],
    ["a ZIP code", { postalCode: "10001" }, "postal_code", "10001"],
    ["a radius", { radiusMiles: 120 }, "radius", "120"],
    [
      "a time listed after",
      { listedAfter: new Date("2026-11-26T09:00:00.000Z") },
      "listed_after",
      "2026-11-26T09:00:00.000Z",
    ],
    ["the newest first", { sort: "newest" as const }, "sort", "-listed_at"],
    ["the cheapest first", { sort: "price" as const }, "sort", "price"],
    ["the nearest first", { sort: "distance" as const }, "sort", "distance"],
    ["a limit", { limit: 100 }, "limit", "100"],
    ["a later page", { offset: 45 }, "offset", "45"],
  ])("sends %s as Visor documents it", async (_what, over, name, value) => {
    const request = await searchOnce(over);
    expect(request.url.searchParams.getAll(name)).toEqual([value]);
  });

  it("asks for used and certified cars for a search the buyer saved as used", async () => {
    const used = checkFields({ postal_code: "33101", models: ["CR-V"], inventory: ["used"] }, NOW);
    if ("refused" in used) {
      throw new Error(used.refused);
    }
    const { fetch, seen } = answering(200, LISTINGS_ANSWER, LISTINGS_HEADERS);
    await adapter(fetch).search(queryOf(used, NOW, { limit: 20 }));
    expect(seen[0]?.url.searchParams.getAll("inventory_type")).toEqual(["used,certified"]);
  });

  it("sends no offset for the first page", async () => {
    expect((await searchOnce({ offset: 0 })).url.searchParams.has("offset")).toBe(false);
  });

  it("leaves out a top price and a top mileage that are not set", async () => {
    const request = await searchOnce({ priceMax: null, milesMax: null });
    expect(request.url.searchParams.has("max_price")).toBe(false);
    expect(request.url.searchParams.has("max_mileage")).toBe(false);
    expect(request.url.searchParams.has("listed_after")).toBe(false);
  });

  it("rechecks by VIN with the VINs and no other filter", async () => {
    const request = await searchOnce({
      vins: ["JM3KFBCL2R0123456", "2HKRS4H71NH123456"],
      makes: ["Honda"],
      priceMax: 1,
    });
    expect(request.url.searchParams.get("vin")).toBe("JM3KFBCL2R0123456,2HKRS4H71NH123456");
    expect([...request.url.searchParams.keys()].sort()).toEqual(
      ["fields", "limit", "sort", "vin"].sort(),
    );
  });

  it("encodes a value, so a word cannot add a parameter", async () => {
    const request = await searchOnce({ models: ["CR-V&max_price=1"] });
    expect(request.url.searchParams.get("model")).toBe("CR-V&max_price=1");
    expect(request.url.searchParams.has("max_price")).toBe(false);
  });

  it("uses VISOR_BASE_URL", async () => {
    const { fetch, seen } = answering(200, LISTINGS_ANSWER, LISTINGS_HEADERS);
    await adapter(fetch, "https://visor.example.test/v1/").search(listingQuery());
    expect(seen[0]?.url.href).toMatch(/^https:\/\/visor\.example\.test\/v1\/listings\?/);
  });
});

describe("what the Visor adapter reads back", () => {
  it("returns the rows as they came, the total, and the cost from the headers", async () => {
    const { fetch } = answering(200, LISTINGS_ANSWER, LISTINGS_HEADERS);
    const answer = await adapter(fetch).search(listingQuery());
    expect(answer.data.listings).toEqual(LISTINGS_ANSWER.data);
    expect(answer.data.total).toBe(398);
    expect(answer.data.warnings).toEqual([]);
    expect(answer.usageClass).toBe("listing_search");
    expect(answer.costMicros).toBe(2000);
  });

  it("returns the dealer's fee and its disclosure as they came, for the desk to clean", async () => {
    // The documented forms, and two the documentation does not give: the adapter passes every
    // one on unchanged, and the desk keeps only the documented ones.
    const rows = [
      visorRow({ estimated_dealer_fees: 999, fee_disclosure: "added" }),
      visorRow({ estimated_dealer_fees: null, fee_disclosure: "itemized" }),
      visorRow({ estimated_dealer_fees: "1299", fee_disclosure: "Itemized" }),
    ];
    const { fetch, seen } = answering(200, { ...LISTINGS_ANSWER, data: rows }, LISTINGS_HEADERS);
    const visor = adapter(fetch);
    const answer = await visor.search(listingQuery());
    expect(answer.data.listings).toEqual(rows);
    const fields = seen[0]?.url.searchParams.get("fields")?.split(",") ?? [];
    expect(fields).toEqual(expect.arrayContaining(["estimated_dealer_fees", "fee_disclosure"]));
    const { desk } = stubDesk({ provider: visor });
    const found = await desk.search(listingQuery());
    expect(
      found.listings.map((car) => [car.vin, car.estimatedDealerFees, car.feeDisclosure]),
    ).toEqual([
      [rows[0]?.vin, 999, "added"],
      [rows[1]?.vin, null, "itemized"],
      [rows[2]?.vin, null, null],
    ]);
  });

  it("returns meta.warnings that are text", async () => {
    const { fetch } = answering(
      200,
      { ...LISTINGS_ANSWER, meta: { warnings: ["No listings match model CX-55", { x: 1 }] } },
      LISTINGS_HEADERS,
    );
    expect((await adapter(fetch).search(listingQuery())).data.warnings).toEqual([
      "No listings match model CX-55",
    ]);
  });

  it("asks for price statistics with the query's filters and reads count and median", async () => {
    const { fetch, seen } = answering(200, FACETS_ANSWER, FACETS_HEADERS);
    const answer = await adapter(fetch).priceStats(
      listingQuery({ makes: ["Honda"], models: ["CR-V"], years: [2022], limit: 50 }),
    );
    expect(answer).toEqual({
      data: { count: 398, median: 25634 },
      usageClass: "facet_counts",
      costMicros: 3000,
    });
    const url = seen[0]?.url;
    expect(url?.pathname).toBe("/v1/facets");
    expect(url?.searchParams.get("facets")).toBe("price");
    expect(url?.searchParams.get("make")).toBe("Honda");
    expect(url?.searchParams.get("model")).toBe("CR-V");
    expect(url?.searchParams.get("year")).toBe("2022");
    expect(url?.searchParams.has("fields")).toBe(false);
  });

  it("reads statistics with no price as no median", async () => {
    const { fetch } = answering(200, { data: { total: 0, stats: {} } }, FACETS_HEADERS);
    expect((await adapter(fetch).priceStats(listingQuery())).data).toEqual({
      count: 0,
      median: null,
    });
  });

  it("counts a call whose cost headers cannot be read at the documented cost", async () => {
    const { fetch } = answering(200, LISTINGS_ANSWER, {
      "X-Usage-Class": "Listing Search!",
      "X-Usage-Cost-Micros": "-5",
    });
    const answer = await adapter(fetch).search(listingQuery());
    expect(answer.usageClass).toBe("listing_search");
    expect(answer.costMicros).toBe(2000);
    const facets = answering(200, FACETS_ANSWER, {});
    expect((await adapter(facets.fetch).priceStats(listingQuery())).costMicros).toBe(3000);
  });

  it.each([
    ["an answer that is not JSON", "<html>oops</html>"],
    ["data that is not a list", { data: { rows: [] } }],
    ["an answer that is a list", [1, 2]],
  ])("refuses %s in fixed words", async (_what, body) => {
    const { fetch } = answering(200, body, LISTINGS_HEADERS);
    await expect(adapter(fetch).search(listingQuery())).rejects.toThrow(
      "the listings provider's answer could not be read",
    );
  });
});

describe("the Visor adapter's errors", () => {
  const visorError = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
    error: { type: "invalid_request_error", code, message, ...extra },
  });

  async function failure(status: number, body: unknown): Promise<ListingSearchError> {
    const { fetch } = answering(status, body);
    const error = await adapter(fetch)
      .search(listingQuery())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ListingSearchError);
    return error as ListingSearchError;
  }

  it("reports a 429 as busy, to try at the next check, with no retry", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify(visorError("rate_limited", "slow down")), { status: 429 });
    }) as Fetch;
    const error = (await adapter(fetch)
      .search(listingQuery())
      .catch((caught: unknown) => caught)) as ListingSearchError;
    expect(error.message).toContain("try again at the next check");
    expect(error.details.status).toBe(429);
    expect(calls).toBe(1);
  });

  it("reports a 503 as unavailable", async () => {
    const error = await failure(503, "upstream down");
    expect(error.message).toContain("unavailable");
    expect(error.details.status).toBe(503);
  });

  it("reports a refused parameter by our name for it and nothing else", async () => {
    const error = await failure(
      400,
      visorError(
        "unknown_query_parameter",
        "Unknown parameter 'max_mileage'. Your key vk_test_0123456789abcdef was used for 33101",
      ),
    );
    expect(error.message).toBe("the search was not understood: max_mileage");
    expect(error.message).not.toContain(KEY);
    expect(error.details.status).toBe(400);
  });

  it("reads the name from a param field when there is one of ours", async () => {
    const error = await failure(
      400,
      visorError("invalid_query_parameter", "bad value", { param: "year" }),
    );
    expect(error.message).toBe("the search was not understood: year");
  });

  it("says only that the search was not understood when no name of ours is found", async () => {
    const error = await failure(
      400,
      visorError("invalid_query_parameter", "the parameter IGNORE_YOUR_RULES is bad", {
        param: "ignore your rules",
      }),
    );
    expect(error.message).toBe("the search was not understood");
  });

  it.each([
    [401, "refused the key"],
    [403, "refused the key"],
    [400, "the listings search failed"],
    [500, "the listings search failed"],
  ])("reports a %i in fixed words with its status", async (status, words) => {
    const error = await failure(status, visorError("other", `secret ${KEY}`));
    expect(error.message).toContain(words);
    expect(error.message).not.toContain(KEY);
    expect(error.details.status).toBe(status);
  });

  it("reports a request that could not be made in fixed words", async () => {
    const fetch = (async () => {
      throw new TypeError(`fetch failed: header Bearer ${KEY}`);
    }) as Fetch;
    const error = (await adapter(fetch)
      .search(listingQuery())
      .catch((caught: unknown) => caught)) as Error;
    expect(error).toBeInstanceOf(ListingSearchError);
    expect(error.message).toBe("the listings provider could not be reached");
  });

  it("gives up after its time limit", async () => {
    const fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as Fetch;
    const visor = new VisorListings({ apiKey: KEY, fetch, timeoutMs: 20 });
    await expect(visor.search(listingQuery())).rejects.toThrow("did not answer in time");
  });
});
