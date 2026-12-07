// Visor's public listings API (https://api.visor.vin/v1), over plain HTTPS with a bearer key
// and read-only GET requests, written from its documentation as read on 27 November 2026.
//
// What has met the live service. A hand-written probe on 27 November 2026, outside this code,
// made a listing search, a search limited to the last 24 hours, a recheck by VIN and a
// price-statistics call, and they answered as documented: `data` holding exactly the fields
// asked for, with `pagination` and `meta`; `data.stats.price` with `count` and `median`; and
// the cost in the `X-Usage-Class` and `X-Usage-Cost-Micros` headers (docs/listings.md, "What
// the probe showed").
//
// RUN AGAINST THE LIVE SERVICE BY THIS FILE ON 28 NOVEMBER 2026, IN PART, on one machine with
// a local PGlite database. `search` sent listing searches with makes, models, a list of
// years, `inventory_type` (used alone, and used with certified), `max_price`, `postal_code`
// with a `radius` of 50, 75 and 150 miles, `sort=-listed_at`, `limit` and the `fields`
// projection. The first answer matched 346 cars and 20 were stored. Four scheduled checks
// (src/searches/check.ts) each made two listing searches: the newest cars, with the search's
// filters, `listed_after`, `sort=-listed_at`, `limit=50` and `fields`; and the recheck by
// VIN, with `vin`, `sort`, `limit` and `fields` and no other filter. The cost of each came
// from its headers: usage class `listing_search`, 2,000 micros, 11 calls in all.
// `priceStats` ran 3 times: usage class `facet_counts`, 3,000 micros each, and each answer
// held a median and a count (62, 33 and 26 similar cars).
//
// NOT RUN against Visor by this file: a later page (`offset`); any error answer (429, 503,
// 400), so what an error's body names when a parameter is refused; `meta.warnings`; and a
// recheck that came back with a car no longer for sale, so what a car that has sold looks
// like there. Not shown either: whether each list sent comma-separated was read as a list of
// alternatives (the documentation says so for `year` and `vin`), and whether a recheck by
// VIN with no postal code still gives a distance. Keep this notice true as more is run.
//
// NEVER RUN AGAINST VISOR: the two dealer lookups, `findDealers` (`GET /v1/dealers`) and
// `dealer` (`GET /v1/dealers/{dealer_id}`), written on 29 November 2026 from the API
// reference's "Search dealers" and "Get a dealer" pages and its llms.txt index. Neither the
// answer's shape, the 404 of an unknown dealer, what `q` matches, nor the cost has been seen.
//
// TWO FIELDS NOT MET BY THE LIVE SERVICE. `estimated_dealer_fees` and `fee_disclosure` were
// added to VISOR_FIELDS on 29 November 2026 from Visor's documentation alone (its OpenAPI
// description, https://api.visor.vin/v1/openapi.json, and its glossary,
// https://api.visor.vin/docs/glossary.md, read that day), after the live runs above. No
// request with them in `fields` has been sent to Visor. So it is not known whether Visor
// returns them for the fields asked at the ordinary listing-search class, in what form (a
// whole number of dollars and one of five words, as documented), or how often either is
// filled. The desk keeps a value only in the documented form and stores null otherwise.
//
// ONE MORE FIELD NOT MET BY THE LIVE SERVICE. `stock_number` was added to VISOR_FIELDS on 1
// December 2026 from Visor's documentation alone, as read on 30 November 2026 with no call: a
// listing carries `stock_number`, a string or null, "Dealer stock number when available.", and it
// is among the fields a search may ask for. No request with it in `fields` has been sent to
// Visor, so how often it is filled and in what form are not known. The desk keeps it only as 1
// to 40 letters, digits and dashes, and stores null otherwise.
//
// NEVER RUN AGAINST VISOR: `understand` (`GET /v1/search/understand`), written on 6 December
// 2026 from the API reference's "Understand a search" page: `q` of 1 to 200 characters and an
// optional five-digit `postal_code`; "No language model"; billed as a dealer lookup; the answer
// `data` holds `filters` and up to five `interpretations`, "the one explaining the most words
// first", each with a `listings_query` of listing parameters. Neither the answer's shape nor its
// cost has been seen.

import {
  type DealerQuery,
  type ListingProvider,
  type ListingQuery,
  ListingSearchError,
  type ProviderAnswer,
  type UnderstandQuery,
} from "./types.js";

export interface VisorOptions {
  apiKey: string;
  /** VISOR_BASE_URL. Defaults to https://api.visor.vin/v1 */
  baseUrl?: string;
  timeoutMs?: number;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

/** The fields asked for, and so the only ones an answer holds (docs/listings.md, "Fields taken"). */
export const VISOR_FIELDS: readonly string[] = [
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
  // Added from the documentation on 29 November 2026 and not yet met live: see the top.
  "estimated_dealer_fees",
  "fee_disclosure",
  "days_on_market",
  "listed_at",
  "inventory_type",
  "title_status",
  "previous_use",
  "inventory_status",
  // Added from the documentation on 1 December 2026 and not yet met live: see the top.
  "stock_number",
  "vdp_url",
  "dealer_id",
  "dealer_name",
  "city",
  "state",
  "distance_miles",
  "photo_urls",
];

const SORTS: Record<ListingQuery["sort"], string> = {
  newest: "-listed_at",
  price: "price",
  distance: "distance",
};

/**
 * The query parameters this adapter can send. A refusal that names a parameter is reported
 * by one of these names, from this list, and never by the provider's own words.
 */
const PARAMETERS: readonly string[] = [
  "q",
  "make",
  "model",
  "trim",
  "year",
  "inventory_type",
  "body_type",
  "drivetrain",
  "fuel_type",
  "transmission",
  "max_price",
  "max_mileage",
  "base_exterior_color",
  "exclude_base_exterior_color",
  "features",
  "exclude_previous_use",
  "postal_code",
  "radius",
  "listed_after",
  "vin",
  "sort",
  "limit",
  "offset",
  "fields",
  "facets",
];

/**
 * The documented cost of each call, used only when an answer's header cannot be read. A dealer
 * lookup's is from Visor's price page as the stream's research read it on 29 November 2026
 * ("Dealer Lookup: $0.001/ call"); the API reference itself states no price.
 */
const DOCUMENTED_COST = {
  listing_search: 2_000,
  facet_counts: 3_000,
  dealer_lookup: 1_000,
} as const;
/** The most of an answer that is read. A full page of 100 cars is far under this. */
const ANSWER_MAX = 2_000_000;
const COST_HEADER = /^\d{1,10}$/;
const CLASS_HEADER = /^[a-z0-9_]{1,40}$/;

/**
 * Visor, behind the listings seam. One request a call, 10 seconds, no retry: a 429 or a 503
 * is an error the caller may try again at the next check. No error answer has come from
 * Visor yet: see the top of this file.
 */
export class VisorListings implements ListingProvider {
  readonly name = "visor";
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: VisorOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.visor.vin/v1").replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async search(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ listings: unknown[]; total: number; warnings: string[] }>> {
    const params = listingParams(query);
    const { body, usageClass, costMicros } = await this.get("listings", params, "listing_search");
    const rows = body.data;
    if (!Array.isArray(rows)) {
      throw new ListingSearchError("the listings provider's answer could not be read");
    }
    const pagination = isRecord(body.pagination) ? body.pagination : {};
    const meta = isRecord(body.meta) ? body.meta : {};
    const warnings = Array.isArray(meta.warnings)
      ? meta.warnings.filter((warning): warning is string => typeof warning === "string")
      : [];
    return {
      data: {
        // Returned as they came: the desk reads the named fields and cleans them.
        listings: rows,
        total: typeof pagination.total === "number" ? pagination.total : rows.length,
        warnings,
      },
      usageClass,
      costMicros,
    };
  }

  async priceStats(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ count: number; median: number | null }>> {
    const params = filterParams(query);
    params.set("facets", "price");
    const { body, usageClass, costMicros } = await this.get("facets", params, "facet_counts");
    const data = isRecord(body.data) ? body.data : undefined;
    const stats = data && isRecord(data.stats) ? data.stats : undefined;
    const price = stats && isRecord(stats.price) ? stats.price : undefined;
    if (!data) {
      throw new ListingSearchError("the listings provider's answer could not be read");
    }
    return {
      data: {
        count: typeof price?.count === "number" ? price.count : 0,
        median: typeof price?.median === "number" ? price.median : null,
      },
      usageClass,
      costMicros,
    };
  }

  /**
   * A search of Visor's dealers: `GET /v1/dealers` with `q` (matched, by the API reference, on
   * the dealer's name, its website's domain or its group's name), `state` when given, and
   * `limit`. Best match first. Read from the reference's "Search dealers" page on 29 November
   * 2026; never run against Visor.
   */
  async findDealers(query: DealerQuery): Promise<ProviderAnswer<{ dealers: unknown[] }>> {
    const params = new URLSearchParams();
    params.set("q", query.q);
    if (query.state !== null) {
      params.set("state", query.state);
    }
    params.set("limit", String(Math.min(100, Math.max(1, query.limit))));
    const { body, usageClass, costMicros } = await this.get("dealers", params, "dealer_lookup");
    if (!Array.isArray(body.data)) {
      throw new ListingSearchError("the listings provider's answer could not be read", {
        costMicros,
        usageClass,
      });
    }
    // Returned as they came: the desk reads the named fields and cleans them.
    return { data: { dealers: body.data }, usageClass, costMicros };
  }

  /**
   * One dealer: `GET /v1/dealers/{dealer_id}`, whose unknown id is a 404 (`not_found_error`),
   * answered here as no dealer. Read from the reference's "Get a dealer" page on 29 November
   * 2026; never run against Visor.
   */
  async dealer(ref: string): Promise<ProviderAnswer<{ dealer: unknown }>> {
    const found = await this.get(
      `dealers/${encodeURIComponent(ref)}`,
      new URLSearchParams(),
      "dealer_lookup",
      { notFound: true },
    );
    if ("notFound" in found) {
      return {
        data: { dealer: null },
        usageClass: found.usageClass,
        costMicros: found.costMicros,
      };
    }
    const { body, usageClass, costMicros } = found;
    if (!isRecord(body.data)) {
      throw new ListingSearchError("the listings provider's answer could not be read", {
        costMicros,
        usageClass,
      });
    }
    return { data: { dealer: body.data }, usageClass, costMicros };
  }

  /**
   * A sentence read into listing filters: `GET /v1/search/understand` with `q` and, when given,
   * `postal_code`. Visor's parser, with no language model; billed, by the reference, as a dealer
   * lookup. Read from the reference's "Understand a search" page on 6 December 2026; never run
   * against Visor. The answer's `data` is returned as it came: the desk reads the first
   * interpretation's `listings_query`, else `filters`.
   */
  async understand(query: UnderstandQuery): Promise<ProviderAnswer<{ understood: unknown }>> {
    const params = new URLSearchParams();
    params.set("q", query.q);
    if (query.postalCode !== null) {
      params.set("postal_code", query.postalCode);
    }
    const { body, usageClass, costMicros } = await this.get(
      "search/understand",
      params,
      "dealer_lookup",
    );
    if (!isRecord(body.data)) {
      throw new ListingSearchError("the listings provider's answer could not be read", {
        costMicros,
        usageClass,
      });
    }
    return { data: { understood: body.data }, usageClass, costMicros };
  }

  /**
   * One GET, with a time limit and no retry. No error from here carries words that Visor or
   * the runtime wrote: only fixed wording and the HTTP status. With `notFound`, a 404 is the
   * answer "not_found" rather than an error.
   */
  private async get(
    path: string,
    params: URLSearchParams,
    expected: keyof typeof DOCUMENTED_COST,
  ): Promise<{ body: Record<string, unknown>; usageClass: string; costMicros: number }>;
  private async get(
    path: string,
    params: URLSearchParams,
    expected: keyof typeof DOCUMENTED_COST,
    options: { notFound: true },
  ): Promise<
    | { body: Record<string, unknown>; usageClass: string; costMicros: number }
    | { notFound: true; usageClass: string; costMicros: number }
  >;
  private async get(
    path: string,
    params: URLSearchParams,
    expected: keyof typeof DOCUMENTED_COST,
    options: { notFound?: boolean } = {},
  ): Promise<
    | { body: Record<string, unknown>; usageClass: string; costMicros: number }
    | { notFound: true; usageClass: string; costMicros: number }
  > {
    // Looked up at call time, so a test that replaces the global one is honoured.
    const send = this.options.fetch ?? globalThis.fetch;
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    let text: string;
    const query = params.toString();
    try {
      response = await send(`${this.baseUrl}/${path}${query === "" ? "" : `?${query}`}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          accept: "application/json",
        },
        signal,
      });
      text = await response.text();
    } catch {
      // The runtime's own error can repeat the key, from a header it would not accept.
      throw new ListingSearchError(
        signal.aborted
          ? "the listings provider did not answer in time"
          : "the listings provider could not be reached",
      );
    }
    const status = response.status;
    const usageClass = response.headers.get("x-usage-class") ?? "";
    const cost = response.headers.get("x-usage-cost-micros") ?? "";
    // What the answer was charged, read before its content is judged, so an answer that is then
    // refused still counts against the day's cap (the desk records it from the error).
    const charged = COST_HEADER.test(cost) ? Number(cost) : undefined;
    const costMicros = charged ?? DOCUMENTED_COST[expected];
    const klass = CLASS_HEADER.test(usageClass) ? usageClass : expected;
    if (status === 404 && options.notFound) {
      // Whether a 404 is charged is not documented: its header's cost when it has one, the
      // documented cost otherwise.
      return { notFound: true, usageClass: klass, costMicros };
    }
    if (!response.ok) {
      const refused = refusal(status, text);
      throw charged === undefined
        ? refused
        : new ListingSearchError(refused.message, {
            ...refused.details,
            costMicros: charged,
            usageClass: klass,
          });
    }
    // A success was charged: whatever is wrong with its body, its cost is reported with the error.
    const unreadable = (message: string) =>
      new ListingSearchError(message, { status, costMicros, usageClass: klass });
    if (text.length > ANSWER_MAX) {
      throw unreadable("the listings provider's answer was too long to read");
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw unreadable("the listings provider's answer could not be read");
    }
    if (!isRecord(body)) {
      throw unreadable("the listings provider's answer could not be read");
    }
    return { body, usageClass: klass, costMicros };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The error for an answer that is not a success, in words written here. */
function refusal(status: number, text: string): ListingSearchError {
  if (status === 429) {
    return new ListingSearchError("the listings provider is busy; try again at the next check", {
      status,
    });
  }
  if (status === 503) {
    return new ListingSearchError(
      "the listings provider is unavailable; try again at the next check",
      { status },
    );
  }
  if (status === 401 || status === 403) {
    return new ListingSearchError("the listings provider refused the key", { status });
  }
  if (status === 400) {
    const error = readError(text);
    if (error.code === "invalid_query_parameter" || error.code === "unknown_query_parameter") {
      const named = parameterNamed(error);
      return new ListingSearchError(
        named ? `the search was not understood: ${named}` : "the search was not understood",
        { status },
      );
    }
  }
  return new ListingSearchError("the listings search failed", { status });
}

/** The parts of Visor's error body that are read: `error.code`, and where a name may be. */
function readError(text: string): { code?: string; message?: string; param?: string } {
  try {
    const body: unknown = JSON.parse(text.slice(0, 20_000));
    const error = isRecord(body) && isRecord(body.error) ? body.error : {};
    return {
      ...(typeof error.code === "string" ? { code: error.code } : {}),
      ...(typeof error.message === "string" ? { message: error.message } : {}),
      ...(typeof error.param === "string" ? { param: error.param } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * The parameter a refusal is about, as one of this adapter's own names, or undefined. Visor's
 * words are only searched for our names: whatever is reported comes from PARAMETERS.
 */
function parameterNamed(error: { message?: string; param?: string }): string | undefined {
  if (error.param !== undefined && PARAMETERS.includes(error.param)) {
    return error.param;
  }
  const words = new Set((error.message ?? "").toLowerCase().split(/[^a-z_]+/));
  const found = PARAMETERS.filter((parameter) => words.has(parameter));
  return found.length === 1 ? found[0] : undefined;
}

function setList(params: URLSearchParams, name: string, values: readonly (string | number)[]) {
  if (values.length > 0) {
    params.set(name, values.join(","));
  }
}

/** The filters of a query. A recheck by VIN sends the VINs and no other filter. */
function filterParams(query: ListingQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.vins.length > 0) {
    setList(params, "vin", query.vins);
    return params;
  }
  setList(params, "make", query.makes);
  setList(params, "model", query.models);
  setList(params, "trim", query.trims);
  setList(params, "year", query.years);
  setList(params, "inventory_type", query.inventory);
  setList(params, "body_type", query.bodyTypes);
  setList(params, "drivetrain", query.drivetrains);
  setList(params, "fuel_type", query.fuelTypes);
  setList(params, "transmission", query.transmissions);
  if (query.priceMax !== null) {
    params.set("max_price", String(query.priceMax));
  }
  if (query.milesMax !== null) {
    params.set("max_mileage", String(query.milesMax));
  }
  setList(params, "base_exterior_color", query.colors);
  setList(params, "exclude_base_exterior_color", query.excludeColors);
  setList(params, "features", query.features);
  setList(params, "exclude_previous_use", query.excludePreviousUse);
  if (query.postalCode !== "") {
    params.set("postal_code", query.postalCode);
    params.set("radius", String(query.radiusMiles));
  }
  if (query.listedAfter !== null) {
    params.set("listed_after", query.listedAfter.toISOString());
  }
  return params;
}

/**
 * A listing search: the filters, the order, how many, from where, and exactly the fields
 * taken. Visor pages with `limit` and `offset` (its quickstart, "Pagination").
 */
export function listingParams(query: ListingQuery): URLSearchParams {
  const params = filterParams(query);
  params.set("sort", SORTS[query.sort]);
  params.set("limit", String(query.limit));
  if (query.offset !== undefined && query.offset > 0) {
    params.set("offset", String(query.offset));
  }
  params.set("fields", VISOR_FIELDS.join(","));
  return params;
}
