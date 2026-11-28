// The seam to a car listings provider (docs/listings.md). The provider is Visor's public API;
// its adapter, the desk that cleans what it returns, the stand-in and the cards are not built
// yet.
//
// Everything a provider returns is outside content. Only ListingDesk calls a provider, and
// it reads only the fields the contract names, cleaning each before the rest of the code
// sees it. A provider returns its listings as they came.

export interface ListingQuery {
  makes: string[];
  models: string[];
  trims: string[];
  years: number[]; // Visor has no year range: list each year
  inventory: ("new" | "used" | "certified")[];
  bodyTypes: string[];
  drivetrains: string[];
  fuelTypes: string[];
  transmissions: string[];
  priceMax: number | null;
  milesMax: number | null;
  colors: string[];
  excludeColors: string[]; // Visor's base exterior colours
  features: string[];
  excludePreviousUse: string[];
  postalCode: string;
  radiusMiles: number;
  listedAfter: Date | null;
  vins: string[]; // exact VINs, at most 100; other filters are then ignored
  sort: "newest" | "price" | "distance";
  limit: number; // at most 100
}

export interface ListingProvider {
  readonly name: string;
  search(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ listings: unknown[]; total: number; warnings: string[] }>>;
  priceStats(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ count: number; median: number | null }>>;
}

export interface ProviderAnswer<T> {
  data: T;
  /** The provider's own word for how the call was charged (Visor's X-Usage-Class). */
  usageClass: string;
  /** What the call cost, in millionths of a dollar (Visor's X-Usage-Cost-Micros). */
  costMicros: number;
}

/**
 * What an adapter throws. Its message is fixed wording set in the adapter, and it carries the
 * HTTP status and the provider's numeric code when there are any: never the provider's or the
 * runtime's own words, which can quote a key or a query. The desk keeps this error's words
 * and replaces any other error's.
 */
export class ListingSearchError extends Error {
  override readonly name = "ListingSearchError";

  constructor(
    message: string,
    readonly details: { status?: number | undefined; code?: number | undefined } = {},
  ) {
    super(message);
  }
}
