// What a search for repair shops asks and answers (docs/shops.md, "The search"). The searcher is a
// port: OpenAI's web search through the Responses API in production (searcher-openai.ts) and a
// stand-in with made-up shops on .example names everywhere else (searcher-fake.ts). Code builds the
// request from stored fields, and code checks every shop the answer names (checks.ts) before any of
// it is stored or shown: the model's answer is outside content, never a fact of ours.

import { z } from "zod";

/** The vehicle a search is for, from the customer's saved vehicle (household_cars). */
export interface ShopVehicle {
  modelYear: number;
  make: string;
  model: string;
  trim: string | null;
}

/** What one search asks, every field set by code from stored rows (never the model's own query). */
export interface ShopSearchInput {
  vehicle: ShopVehicle;
  /** The job in the customer's own words, checked against them (src/shops/tools.ts). */
  job: string;
  /** Five digits: the customer's ZIP code. */
  zip: string;
  /** The ZIP code's city and state from the ZIP list, when it knows them. */
  city: string | null;
  state: string | null;
  /** The IANA zone of the ZIP code, for the search's approximate location. */
  timeZone: string | null;
}

/** The kinds of shop the answer may give. Code decides the kind it keeps (checks.ts). */
export const SHOP_KINDS = ["independent", "chain", "dealer", "unknown"] as const;

/**
 * One shop as the search answered it: the test instructions' own schema of 2026-12-08
 * (output/research/shop-search-test/), every property required and nullable where it may be
 * missing, as OpenAI's strict structured outputs ask.
 */
export const FoundShop = z.object({
  name: z.string(),
  street_address: z.string().nullable(),
  city: z.string().nullable(),
  zip: z.string().nullable(),
  phone: z.string().nullable(),
  website: z.string().nullable(),
  hours: z.string().nullable(),
  kind: z.enum(SHOP_KINDS),
  why: z.string(),
  source_urls: z.array(z.string()),
});
export type FoundShop = z.infer<typeof FoundShop>;

/** The search's whole answer: up to five shops and a note. */
export const ShopSearchAnswer = z.object({
  shops: z.array(FoundShop).max(5),
  notes: z.string(),
});
export type ShopSearchAnswer = z.infer<typeof ShopSearchAnswer>;

/** What a search cost, from the answer's own counts. */
export interface ShopSearchUsage {
  /** Web searches the model made (output items of type web_search_call). */
  searches: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Millionths of a dollar: tokens at the model's price and each search at its own. */
  costMicros: number;
}

/**
 * Why a search failed, each with a status code of our own and fixed words (docs/shops.md, "The
 * search"). Nothing the provider wrote is kept: its error text can repeat the key.
 */
export const SHOP_SEARCH_FAILURES = {
  refused: { code: 1, words: "the search was refused by the model" },
  incomplete: { code: 2, words: "the search's answer was cut off" },
  invalid_answer: { code: 3, words: "the search's answer did not have the expected shape" },
  timeout: { code: 4, words: "the search did not answer in time" },
  http: { code: 5, words: "the search provider answered with an error status" },
  unknown: { code: 6, words: "the search could not be completed" },
} as const;
export type ShopSearchFailure = keyof typeof SHOP_SEARCH_FAILURES;

export type ShopSearchOutcome =
  | { ok: true; answer: ShopSearchAnswer; usage: ShopSearchUsage | null }
  | {
      ok: false;
      failure: ShopSearchFailure;
      /** The provider's HTTP status, for "http". */
      httpStatus?: number | undefined;
      usage?: ShopSearchUsage | null | undefined;
    };

/** One search for shops, one request, no retry. Tests and the demo use the stand-in. */
export interface ShopSearcher {
  readonly name: string;
  search(input: ShopSearchInput, options?: { signal?: AbortSignal }): Promise<ShopSearchOutcome>;
}
