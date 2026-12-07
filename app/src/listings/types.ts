// The seam to a car listings provider (docs/listings.md). The provider is Visor's public API
// (visor.ts); the stand-in is fake.ts, the desk that cleans what either returns is desk.ts,
// and the cards are written in wording.ts.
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
  offset?: number; // how many matches to skip, for the next page; none when absent
}

export interface ListingProvider {
  readonly name: string;
  search(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ listings: unknown[]; total: number; warnings: string[] }>>;
  priceStats(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ count: number; median: number | null }>>;
  /**
   * Dealers whose name or website matches the words, for Cameron to choose one to invite
   * (docs/listings.md, "Dealer lookups"). Optional, so a provider with no dealer lookup still
   * serves listings: the desk then refuses the call in fixed words.
   */
  findDealers?(query: DealerQuery): Promise<ProviderAnswer<{ dealers: unknown[] }>>;
  /** One dealer by the provider's own id; `dealer` is null when the provider knows none by it. */
  dealer?(ref: string): Promise<ProviderAnswer<{ dealer: unknown }>>;
  /**
   * A sentence a person typed, read by the provider's own parser into listing filters (Visor's
   * `GET /v1/search/understand`, which uses no language model), for the website's search form to
   * fill itself from (docs/listings.md, "Reading a sentence"). Optional: without it the form
   * has no "Or describe it" box. Returned as it came; the desk reads the named fields.
   */
  understand?(query: UnderstandQuery): Promise<ProviderAnswer<{ understood: unknown }>>;
}

/** A sentence to read into filters. */
export interface UnderstandQuery {
  /** The words, 1 to 200 characters, as Visor's `q`. */
  q: string;
  /** A five-digit ZIP code to read place words against, or null. */
  postalCode: string | null;
}

/**
 * What the desk took from a read sentence: only the website form's fields, each held to what the
 * form takes, and null for anything the sentence did not say or the provider did not read. The
 * person checks every field and presses Save; nothing here is saved by itself.
 */
export interface UnderstoodSearch {
  make: string | null;
  model: string | null;
  yearMin: number | null;
  yearMax: number | null;
  priceMax: number | null;
  milesMax: number | null;
  /** "new", "used", or null for either. */
  inventory: "new" | "used" | null;
  postalCode: string | null;
  radiusMiles: number | null;
}

/** A search of the provider's dealers. */
export interface DealerQuery {
  /** The words to match, as Visor's `q`: the dealer's name or its website's domain. */
  q: string;
  /** A two-letter state to keep to, or null. */
  state: string | null;
  /** At most 100. */
  limit: number;
}

/**
 * One dealer after the desk has cleaned it. Only `ref`, `name` and `website` may be stored (on
 * Ambaron's list of dealers); the street address is for showing Cameron which store it is, on his
 * own screen, and is never stored.
 */
export interface CleanDealer {
  provider: string;
  ref: string;
  name: string;
  /** The dealer's website, held to rule 5, or null. */
  website: string | null;
  street: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
}

export interface ProviderAnswer<T> {
  data: T;
  /** The provider's own word for how the call was charged (Visor's X-Usage-Class). */
  usageClass: string;
  /** What the call cost, in millionths of a dollar (Visor's X-Usage-Cost-Micros). */
  costMicros: number;
}

/**
 * How a listing shows the dealer's fees, in Visor's five documented words (docs/listings.md,
 * "Fields taken"): `itemized` (listed with amounts), `included` (in the price, amount not
 * shown), `added` (on top of the price, amount not shown), `no_dealer_fees` and
 * `not_disclosed`. The word is outside content, so it is held to this list and compared
 * exactly; the CHECK on `listings.fee_disclosure` holds the database to the same list.
 */
export const FEE_DISCLOSURES = [
  "itemized",
  "included",
  "added",
  "no_dealer_fees",
  "not_disclosed",
] as const;

export type FeeDisclosure = (typeof FEE_DISCLOSURES)[number];

/** Whether a value is one of the five words exactly: no other letter case, no space. */
export function isFeeDisclosure(value: unknown): value is FeeDisclosure {
  return typeof value === "string" && (FEE_DISCLOSURES as readonly string[]).includes(value);
}

/**
 * One car after the desk has cleaned it: the fields docs/listings.md names under "Fields
 * taken", each checked, and nothing else. Safe to store, show the buyer and give the model.
 */
export interface CleanListing {
  provider: string;
  /** The provider's own id for the listing. */
  ref: string;
  vin: string;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  bodyType: string | null;
  drivetrain: string | null;
  fuelType: string | null;
  exteriorColor: string | null;
  baseExteriorColor: string | null;
  /** Whole numbers, from 0 to 2,000,000, or null. Price is in whole dollars. */
  miles: number | null;
  price: number | null;
  priceWithFees: number | null;
  /**
   * The dealer's fee in whole dollars, from 0 to 2,000,000, or null: Visor's
   * `estimated_dealer_fees`, given for a priced listing that shows no fee. It is the amount the
   * dealer's own website says it adds to its prices, or else the dealer's typical fee, and no
   * price above includes it.
   */
  estimatedDealerFees: number | null;
  /** How the listing shows the dealer's fees, or null when the provider does not know. */
  feeDisclosure: FeeDisclosure | null;
  daysOnMarket: number | null;
  listedAt: Date | null;
  inventoryType: string | null;
  titleStatus: string | null;
  previousUse: string | null;
  inventoryStatus: string | null;
  /**
   * The dealer's stock number for the car, Visor's `stock_number`: 1 to 40 letters, digits and
   * dashes after trimming, or null when it has none or one of any other form.
   */
  stockNumber: string | null;
  /** The listing's page, held to rule 5, or null. */
  pageUrl: string | null;
  /** The photo rule 10 chose from the first five, or null when none is likely to be of the car. */
  photoUrl: string | null;
  /** How many photos the provider listed for the car, whatever their addresses. */
  photoCount: number;
  dealerRef: string | null;
  dealerName: string | null;
  dealerCity: string | null;
  dealerState: string | null;
  distanceMiles: number | null;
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
    readonly details: {
      status?: number | undefined;
      code?: number | undefined;
      /**
       * What the answer that failed was charged, when the provider reported a cost for it, so the
       * desk records it against the day's cap before it refuses the content.
       */
      costMicros?: number | undefined;
      usageClass?: string | undefined;
    } = {},
  ) {
    super(message);
  }
}
