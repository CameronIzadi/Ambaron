// The one caller of a listings provider (docs/listings.md, rule 2). Everything a provider
// returns is outside content: a dealer typed it, and a provider passed it on. The desk reads
// only the fields the contract names, cleans each, chooses the photo by rule 10, holds the
// addresses to rule 5, and caps what the provider may cost in a day (rule 8). Nothing else in
// the code calls a provider.

import { isSendablePicture } from "../channels/pictures.js";
import { cleanLabel, cleanRef } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import type { ListingCallKind, ListingCallLedger } from "./calls.js";
import {
  type CleanDealer,
  type CleanListing,
  type DealerQuery,
  isFeeDisclosure,
  type ListingProvider,
  type ListingQuery,
  ListingSearchError,
  type ProviderAnswer,
  type UnderstoodSearch,
} from "./types.js";

const NAME_MAX = 60;
const DEALER_NAME_MAX = 80;
const WARNING_MAX = 120;
const MOST_WARNINGS = 10;
/** The most cars one call asks for, and so the most read from one answer. Visor's own limit. */
export const MOST_LISTINGS = 100;
/** The most VINs one recheck names. Visor's own limit. */
export const MOST_VINS = 100;
/** The furthest into the matches a page may start. Far past the check's own bound. */
const MOST_OFFSET = 1_000;
const WHOLE_MAX = 2_000_000;
/** The fixed words of a statistics answer whose count or median is out of range. */
export const STATS_OUT_OF_RANGE =
  "the listings provider's price statistics were out of range, so no comparison was made";
const DAYS_MAX = 100_000;
const DISTANCE_MAX = 20_000;
const ADDRESS_MAX = 500;
/** How many of a car's photo addresses are looked at for the one sent, however many it has. */
const PHOTOS_READ = 5;
/** How many of a car's photo addresses are counted for rule 10's least number. */
const PHOTOS_COUNTED = 100;
/**
 * Name endings that mean something only inside a network, by standard or by common use. An
 * address under one of them is not a dealer's photo or page on the public web.
 */
const PRIVATE_NAME_ENDINGS: readonly string[] = [
  ".local",
  ".localhost",
  ".internal",
  ".lan",
  ".home",
  ".corp",
];
/** A call whose cost cannot be read is counted at the dearest cost Visor documents. */
const COST_IF_UNREADABLE = 3_000;
const COST_MAX = 1_000_000_000;
const MICROS_PER_CENT = 10_000;
const DAY_MS = 86_400_000;
const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;
// Visor's form, "2026-11-26 21:00:01.925000", in UTC with no offset, and ISO 8601 with one.
const LISTED_AT =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:?\d{2})?$/;

// White space of any kind, control characters and invisible format characters. None has a
// place in an address, and each is a way to make one read differently from how it is used.
const NOT_IN_AN_ADDRESS = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/u;

/**
 * What in a photo's path, lower-cased, marks a stock picture or a "coming soon" placeholder
 * (docs/listings.md, "The card"). Such a picture can show another car, or the wrong colour.
 */
export const STOCK_MARKERS: readonly string[] = [
  "stock",
  "coming_soon",
  "comingsoon",
  "placeholder",
  "no_image",
  "noimage",
  "jellies",
  "autodata",
  "/chrome/",
  "evox",
];

const NOT_CONNECTED = "no listings provider is connected";
const NO_DEALER_LOOKUP = "the listings provider has no dealer lookup";
const NO_UNDERSTAND = "the listings provider cannot read a sentence";
/** The most of a typed sentence the provider is given: Visor's limit for `q`. */
export const UNDERSTAND_MAX = 200;
/** How many dealers one lookup asks for, and how many of the matches are shown. */
const DEALERS_ASKED = 50;
const DEALERS_SHOWN = 20;
const OVER_BUDGET =
  "the day's spending on car listings has reached its cap, so no search runs until tomorrow (UTC)";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A photo or page address from a listing, or null when it may not be used (rule 5). Dealer
 * hosts cannot be listed in advance, so instead of a list of hosts it must be a string of
 * at most 500 characters with no white space, control character or brace; parse; be https
 * with no user name, password or port; name a public host (isPublicHost); and be written
 * exactly as the parser writes it, so that whoever fetches it next reads the same address.
 *
 * The brace is refused because a text's words may hold "{{secret:name}}" placeholders that
 * code fills at send time: an address must not be able to look like one.
 */
export function cleanListingAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > ADDRESS_MAX) {
    return null;
  }
  if (NOT_IN_AN_ADDRESS.test(value) || value.includes("{") || value.includes("}")) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
    return null;
  }
  if (url.hostname === "" || url.href !== value || !isPublicHost(url.hostname)) {
    return null;
  }
  return value;
}

/**
 * Whether a host, as the parser writes it, names a machine on the public web. An address is
 * fetched by the texting provider and the buyer's phone, so one that points at a machine by
 * its number, or at a name that only means something inside a network, is refused: no
 * dealer's photo lives there, and such an address is a way to reach what should not be
 * reached. The parser writes every form of an IPv4 number as four decimal parts and an IPv6
 * one in brackets.
 */
export function isPublicHost(hostname: string): boolean {
  if (hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    return false;
  }
  // A trailing dot is another way to write a single-label name such as "localhost.".
  if (hostname.endsWith(".") || !hostname.includes(".")) {
    return false;
  }
  return !PRIVATE_NAME_ENDINGS.some((ending) => hostname.endsWith(ending));
}

/**
 * Whether a photo address looks like a stock picture or a placeholder. The markers are looked
 * for in the decoded path, so "%73tock" reads as "stock"; a path that cannot be decoded is
 * taken for a marked one.
 */
export function isStockPhoto(address: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(address).pathname).toLowerCase();
  } catch {
    return true;
  }
  return STOCK_MARKERS.some((marker) => path.includes(marker));
}

/**
 * How many photos a car has for rule 10: the distinct addresses among the first
 * PHOTOS_COUNTED that pass rule 5, compared without their fragment. The same picture listed
 * four times, or with four different endings after a "#" (which the server never sees), or
 * three good addresses beside one that is refused, is not four photos.
 */
export function countPhotos(photos: readonly unknown[]): number {
  const distinct = new Set<string>();
  for (const raw of photos.slice(0, PHOTOS_COUNTED)) {
    const address = cleanListingAddress(raw);
    if (address !== null) {
      const url = new URL(address);
      url.hash = "";
      distinct.add(url.href);
    }
  }
  return distinct.size;
}

/**
 * The photo that goes out with a car's card, or null (rule 10). Code decides from the
 * listing, never a model: the car must have at least `minForReal` photos (countPhotos), and
 * the photo is the first of its first five whose address passes rule 5, holds no stock
 * marker, and ends in a type the texting provider lists (isSendablePicture). A dealer's photo
 * in another type, such as .webp, is passed over: Linq refused a whole text that held one. That
 * is not the whole of the cause, since Linq also refused a text whose photos all ended in .jpg:
 * some dealers' photo hosts refuse Linq's fetcher (docs/listings.md, "Photos sent as bytes").
 */
export function choosePhoto(photos: readonly unknown[], minForReal: number): string | null {
  if (countPhotos(photos) < minForReal) {
    return null;
  }
  for (const raw of photos.slice(0, PHOTOS_READ)) {
    const address = cleanListingAddress(raw);
    if (address !== null && !isStockPhoto(address) && isSendablePicture(address)) {
      return address;
    }
  }
  return null;
}

/** A listing's time, or null. With no offset it is UTC, as Visor writes it. */
export function readListedAt(value: unknown): Date | null {
  if (typeof value !== "string" || value.length > 40) {
    return null;
  }
  const match = LISTED_AT.exec(value);
  if (!match) {
    return null;
  }
  const [, y, mo, d, h, mi, s, fraction = "0", offset = "Z"] = match;
  const parts = [y, mo, d, h, mi, s].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const [year, month, day, hour, minute, second] = parts;
  const millis = Math.floor(Number(`0.${fraction}`) * 1000);
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const check = new Date(utc);
  // Date.UTC carries a 31 November into December. Such a time is not taken.
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  let shift = 0;
  if (offset !== "Z") {
    const sign = offset.startsWith("-") ? -1 : 1;
    const digits = offset.slice(1).replace(":", "");
    const hours = Number(digits.slice(0, 2));
    const minutes = Number(digits.slice(2, 4));
    if (hours > 14 || minutes > 59) {
      return null;
    }
    shift = sign * (hours * 60 + minutes) * 60_000;
  }
  return new Date(utc - shift);
}

function name(value: unknown, max = NAME_MAX): string | null {
  const cleaned = cleanLabel(value, max);
  return cleaned === "" ? null : cleaned;
}

function whole(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max
    ? value
    : null;
}

const NOTHING_UNDERSTOOD: UnderstoodSearch = {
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

/** A listing parameter's values as a list: Visor gives a string, a number or a list of either. */
function values(value: unknown): (string | number)[] {
  const list = Array.isArray(value) ? value : [value];
  const out: (string | number)[] = [];
  for (const item of list.slice(0, 20)) {
    if (typeof item === "number" && Number.isFinite(item)) {
      out.push(item);
    } else if (typeof item === "string") {
      for (const part of item.split(",").slice(0, 20)) {
        const trimmed = part.trim();
        if (trimmed !== "") {
          out.push(/^\d{1,9}$/.test(trimmed) ? Number(trimmed) : trimmed);
        }
      }
    }
  }
  return out;
}

/** One whole number from 1 to max, or null. */
function oneWhole(value: unknown, max: number): number | null {
  const [first] = values(value);
  return typeof first === "number" && Number.isInteger(first) && first >= 1 && first <= max
    ? first
    : null;
}

/** The first word of a list, cleaned as a name, or null. */
function firstName(value: unknown): string | null {
  const first = values(value).find((item): item is string => typeof item === "string");
  return first === undefined ? null : name(first, NAME_MAX);
}

/**
 * The search form's fields from what the provider read: the first interpretation's
 * `listings_query` (Visor orders them "the one explaining the most words first"), or the answer's
 * `filters` when there is none. Only the listing parameters the form has are read, each held to
 * what the form takes; one make and one model, the first given; the years as the oldest and newest
 * of the years listed. Anything else is left out, and an answer that cannot be read is no fields.
 */
export function readUnderstood(raw: unknown, now: Date): UnderstoodSearch {
  if (!isRecord(raw)) {
    return { ...NOTHING_UNDERSTOOD };
  }
  const interpretations = Array.isArray(raw.interpretations) ? raw.interpretations : [];
  const first = interpretations.find(
    (item): item is Record<string, unknown> => isRecord(item) && isRecord(item.listings_query),
  );
  const query = first ? first.listings_query : raw.filters;
  if (!isRecord(query)) {
    return { ...NOTHING_UNDERSTOOD };
  }
  const nextYear = now.getUTCFullYear() + 1;
  const years = values(query.year).filter(
    (year): year is number =>
      typeof year === "number" && Number.isInteger(year) && year >= 1981 && year <= nextYear,
  );
  const kinds = values(query.inventory_type).map((kind) => String(kind).toLowerCase());
  const used = kinds.some((kind) => kind === "used" || kind === "certified");
  const fresh = kinds.includes("new");
  const zip = values(query.postal_code)
    .map(String)
    .find((value) => /^\d{5}$/.test(value));
  return {
    make: firstName(query.make),
    model: firstName(query.model),
    yearMin: years.length > 0 ? Math.min(...years) : null,
    yearMax: years.length > 0 ? Math.max(...years) : null,
    priceMax: oneWhole(query.max_price, WHOLE_MAX),
    milesMax: oneWhole(query.max_mileage, WHOLE_MAX),
    inventory: used && !fresh ? "used" : fresh && !used ? "new" : null,
    postalCode: zip ?? null,
    radiusMiles: oneWhole(query.radius, 500),
  };
}

/**
 * A stock number as the desk keeps it: trimmed, and only when it is 1 to 40 letters, digits and
 * dashes and nothing else. It is written into the first email to a dealer, so nothing that could
 * carry words, markup or a second line is kept; the CHECK on `listings.stock_number` holds the
 * database to the same form.
 */
export function cleanStockNumber(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return /^[A-Za-z0-9-]{1,40}$/.test(trimmed) ? trimmed : null;
}

function distance(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= DISTANCE_MAX
    ? value
    : null;
}

/**
 * One listing as the desk keeps it, or undefined when it is dropped: no id, no VIN of the
 * right form, no year in range, no make or no model. Only the named fields are read.
 */
export function cleanListing(
  raw: unknown,
  context: { provider: string; now: Date; photosMinForReal: number },
): CleanListing | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const ref = cleanRef(raw.id, 100);
  const vin = typeof raw.vin === "string" && VIN.test(raw.vin) ? raw.vin : undefined;
  const nextYear = context.now.getUTCFullYear() + 1;
  const year =
    typeof raw.year === "number" &&
    Number.isInteger(raw.year) &&
    raw.year >= 1981 &&
    raw.year <= nextYear
      ? raw.year
      : undefined;
  const make = name(raw.make);
  const model = name(raw.model);
  if (ref === undefined || vin === undefined || year === undefined || !make || !model) {
    return undefined;
  }
  const photos = Array.isArray(raw.photo_urls) ? raw.photo_urls : [];
  return {
    provider: context.provider,
    ref,
    vin,
    year,
    make,
    model,
    trim: name(raw.trim),
    bodyType: name(raw.body_type),
    drivetrain: name(raw.drivetrain),
    fuelType: name(raw.fuel_type),
    exteriorColor: name(raw.exterior_color),
    baseExteriorColor: name(raw.base_exterior_color),
    miles: whole(raw.miles, WHOLE_MAX),
    price: whole(raw.price, WHOLE_MAX),
    priceWithFees: whole(raw.price_with_fees, WHOLE_MAX),
    estimatedDealerFees: whole(raw.estimated_dealer_fees, WHOLE_MAX),
    // Held to the five documented words and never cleaned into one: a word near them, in
    // another case or with a space, is not what Visor documents, so it is not stored.
    feeDisclosure: isFeeDisclosure(raw.fee_disclosure) ? raw.fee_disclosure : null,
    daysOnMarket: whole(raw.days_on_market, DAYS_MAX),
    listedAt: readListedAt(raw.listed_at),
    inventoryType: name(raw.inventory_type),
    titleStatus: name(raw.title_status),
    previousUse: name(raw.previous_use),
    inventoryStatus: name(raw.inventory_status),
    stockNumber: cleanStockNumber(raw.stock_number),
    pageUrl: cleanListingAddress(raw.vdp_url),
    photoUrl: choosePhoto(photos, context.photosMinForReal),
    photoCount: photos.length,
    dealerRef: cleanRef(raw.dealer_id, 100) ?? null,
    dealerName: name(raw.dealer_name, DEALER_NAME_MAX),
    dealerCity: name(raw.city),
    dealerState: name(raw.state),
    distanceMiles: distance(raw.distance_miles),
  };
}

/** Who a call is for, so that its cost is written against them. */
export interface ListingCaller {
  customerId?: string | null | undefined;
  /** A stored search of that buyer's. Leave it out for a search that is not stored yet. */
  searchId?: string | null | undefined;
}

export interface ListingDeskDeps {
  /** The provider wired in, or undefined when listings are off. */
  provider: ListingProvider | undefined;
  ledger: ListingCallLedger;
  clock: Clock;
  /** LISTINGS_DAILY_BUDGET_CENTS. */
  dailyBudgetCents: number;
  /** PHOTOS_MIN_FOR_REAL. */
  photosMinForReal: number;
  readTimeoutMs?: number;
  /** Where the desk's one line about the cap goes. The console unless a test says otherwise. */
  log?: (line: string) => void;
  /**
   * Told the UTC day (YYYY-MM-DD) when the cap is reached, at most once a process a day, beside
   * the log line: the app tells the owner (docs/owner.md). Its failure never changes what the
   * desk answers.
   */
  onBudgetReached?: (day: string) => Promise<void>;
}

export interface FoundListings {
  listings: CleanListing[];
  /** How many cars the provider says matched, which can be more than were returned. */
  total: number;
  /** The provider's notes that a make, model or trim matched nothing, cleaned. */
  warnings: string[];
}

export class ListingDesk {
  private readonly readTimeoutMs: number;
  private readonly log: (line: string) => void;
  /** The UTC day the cap's refusal was last logged, so that it is logged once a day. */
  private refusalLoggedFor: string | undefined;
  /** The UTC day onBudgetReached last resolved for: the owner has been told of that day. */
  private ownerToldFor: string | undefined;
  /** True while a call of onBudgetReached has not settled: never two at once. */
  private tellingOwner = false;

  constructor(private readonly deps: ListingDeskDeps) {
    this.readTimeoutMs = deps.readTimeoutMs ?? 10_000;
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  /** Whether a provider is wired in. */
  get connected(): boolean {
    return this.deps.provider !== undefined;
  }

  async search(query: ListingQuery, caller: ListingCaller = {}): Promise<FoundListings> {
    checkQuery(query);
    const { provider, providerName } = this.provider();
    const answer = await this.call("search", caller, () => provider.search(query));
    const data: unknown = answer.data;
    const now = this.deps.clock.now();
    const context = { provider: providerName, now, photosMinForReal: this.deps.photosMinForReal };
    const rows = isRecord(data) && Array.isArray(data.listings) ? data.listings : [];
    const listings: CleanListing[] = [];
    for (const raw of rows.slice(0, Math.min(MOST_LISTINGS, query.limit))) {
      const listing = cleanListing(raw, context);
      // A search stores one row a car, so a VIN that comes back twice is kept once.
      if (listing && !listings.some((kept) => kept.vin === listing.vin)) {
        listings.push(listing);
      }
    }
    const total = isRecord(data) ? whole(data.total, Number.MAX_SAFE_INTEGER) : null;
    const warnings: string[] = [];
    const rawWarnings = isRecord(data) && Array.isArray(data.warnings) ? data.warnings : [];
    for (const raw of rawWarnings.slice(0, MOST_WARNINGS)) {
      const warning = cleanLabel(raw, WARNING_MAX);
      if (warning !== "" && !warnings.includes(warning)) {
        warnings.push(warning);
      }
    }
    return { listings, total: total ?? listings.length, warnings };
  }

  /**
   * The median price of the cars this query matches, and how many it was taken over. The
   * caller decides whether there are enough of them to show a comparison (rule 7).
   */
  async priceStats(
    query: ListingQuery,
    caller: ListingCaller = {},
  ): Promise<{ count: number; median: number | null }> {
    checkQuery(query);
    const { provider } = this.provider();
    const answer = await this.call("price_stats", caller, () => provider.priceStats(query));
    const data: unknown = answer.data;
    // A count or a median given as a number outside what the stored columns and good sense
    // allow (whole cars from 0 to 2,000,000, a price held as prices are) is a failed call, in
    // fixed words: a count of 2,147,483,648 overflowed similar_count, a Postgres integer, and
    // aborted the save that stored it (the review of 2026-11-29). Its callers already treat a
    // failed statistics call as a comparison left out.
    if (
      isRecord(data) &&
      ((typeof data.count === "number" && whole(data.count, WHOLE_MAX) === null) ||
        (typeof data.median === "number" &&
          !(Number.isFinite(data.median) && data.median >= 0 && data.median <= WHOLE_MAX)))
    ) {
      throw new ListingSearchError(STATS_OUT_OF_RANGE);
    }
    const count = isRecord(data) ? whole(data.count, WHOLE_MAX) : null;
    const median =
      isRecord(data) && typeof data.median === "number" ? Math.round(data.median) : null;
    return { count: count ?? 0, median };
  }

  /**
   * The provider's dealers matching a name (and a town, kept to on the desk's side, since the
   * provider takes no town), or a website, for Cameron to choose one to invite (docs/listings.md,
   * "Dealer lookups"). One call, of its own kind, counted against the day's cap. At most
   * DEALERS_SHOWN, cleaned; nothing is stored here.
   */
  async findDealers(
    search: { name: string; town?: string | undefined } | { website: string },
    caller: ListingCaller = {},
  ): Promise<CleanDealer[]> {
    const { provider, providerName } = this.provider();
    const find = provider.findDealers?.bind(provider);
    if (!find) {
      throw new ListingSearchError(NO_DEALER_LOOKUP);
    }
    let query: DealerQuery;
    let host: string | undefined;
    if ("website" in search) {
      host = websiteHost(search.website);
      if (!host) {
        throw new ListingSearchError("a dealer is found by a website written as a web address");
      }
      query = { q: host, state: null, limit: DEALERS_ASKED };
    } else {
      const words = cleanLabel(search.name, DEALER_NAME_MAX);
      if (words.length < 2) {
        throw new ListingSearchError("a dealer is found by a name of at least two letters");
      }
      query = { q: words, state: null, limit: DEALERS_ASKED };
    }
    const answer = await this.call("dealer_lookup", caller, () => find(query));
    const data: unknown = answer.data;
    const rows = isRecord(data) && Array.isArray(data.dealers) ? data.dealers : [];
    const town =
      "website" in search ? undefined : cleanLabel(search.town ?? "", NAME_MAX).toLowerCase();
    const found: CleanDealer[] = [];
    for (const raw of rows.slice(0, DEALERS_ASKED)) {
      const dealer = cleanDealer(raw, providerName);
      if (!dealer || found.some((kept) => kept.ref === dealer.ref)) {
        continue;
      }
      if (town && dealer.city?.toLowerCase() !== town) {
        continue;
      }
      if (host && (dealer.website === null || websiteHost(dealer.website) !== host)) {
        continue;
      }
      found.push(dealer);
    }
    return found.slice(0, DEALERS_SHOWN);
  }

  /** One dealer by the provider's id, cleaned, or null when the provider knows none by it. */
  async dealer(ref: string, caller: ListingCaller = {}): Promise<CleanDealer | null> {
    const { provider, providerName } = this.provider();
    const one = provider.dealer?.bind(provider);
    if (!one) {
      throw new ListingSearchError(NO_DEALER_LOOKUP);
    }
    const asked = cleanRef(ref, 100);
    if (asked === undefined || asked !== ref) {
      throw new ListingSearchError("a dealer is named by the provider's id for it");
    }
    const answer = await this.call("dealer_lookup", caller, () => one(asked));
    const data: unknown = answer.data;
    const dealer = isRecord(data) ? cleanDealer(data.dealer, providerName) : undefined;
    // An answer about another dealer than the one asked for is no answer.
    return dealer && dealer.ref === asked ? dealer : null;
  }

  /**
   * A sentence a person typed on the website, read by the provider into the search form's
   * fields (docs/listings.md, "Reading a sentence"). One call, of its own kind, counted against
   * the day's cap. Nothing is stored; the person checks the form and presses Save.
   */
  async understand(
    words: string,
    postalCode: string | null,
    now: Date,
    caller: ListingCaller = {},
  ): Promise<UnderstoodSearch> {
    const { provider } = this.provider();
    const read = provider.understand?.bind(provider);
    if (!read) {
      throw new ListingSearchError(NO_UNDERSTAND);
    }
    // The person's own words, going out: line breaks, control and invisible characters become
    // spaces, and the rest is sent as typed (a "$" or a "k" is part of a price), cut to Visor's
    // limit.
    const q = Array.from(
      words
        .replace(/[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, " ")
        .replace(/ +/g, " ")
        .trim(),
    )
      .slice(0, UNDERSTAND_MAX)
      .join("")
      .trim();
    if (q.length < 2) {
      throw new ListingSearchError("a sentence to read has at least two letters");
    }
    const zip = postalCode !== null && /^\d{5}$/.test(postalCode) ? postalCode : null;
    const answer = await this.call("understand", caller, () => read({ q, postalCode: zip }));
    const data: unknown = answer.data;
    return readUnderstood(isRecord(data) ? data.understood : undefined, now);
  }

  private provider(): { provider: ListingProvider; providerName: string } {
    const provider = this.deps.provider;
    // The provider's name is stored with every listing, so it is held to the rule for an id.
    const providerName = cleanRef(provider?.name, 40);
    if (!provider || providerName === undefined) {
      throw new ListingSearchError(NOT_CONNECTED);
    }
    return { provider, providerName };
  }

  /**
   * One call: refused when the day's spending has reached the cap, timed, with any error
   * made safe to keep, and with its cost written down before its answer is used.
   */
  private async call<T>(
    kind: ListingCallKind,
    caller: ListingCaller,
    work: () => Promise<ProviderAnswer<T>>,
  ): Promise<ProviderAnswer<T>> {
    await this.mustBeUnderCap();
    let answer: ProviderAnswer<T>;
    try {
      answer = await this.read(work);
    } catch (error) {
      // An answer that was charged and then refused for its content is recorded first.
      if (error instanceof ListingSearchError && error.details.costMicros !== undefined) {
        await this.record(kind, caller, error.details.costMicros, error.details.usageClass);
      }
      throw error;
    }
    await this.record(kind, caller, answer?.costMicros, answer?.usageClass);
    return answer;
  }

  /** Writes one call's cost down; a call whose cost cannot be written is not used. */
  private async record(
    kind: ListingCallKind,
    caller: ListingCaller,
    reported: unknown,
    reportedClass: unknown,
  ): Promise<void> {
    const answer = { costMicros: reported, usageClass: reportedClass };
    const costMicros =
      typeof answer?.costMicros === "number" &&
      Number.isInteger(answer.costMicros) &&
      answer.costMicros >= 0 &&
      answer.costMicros <= COST_MAX
        ? answer.costMicros
        : COST_IF_UNREADABLE;
    const usageClass = cleanRef(answer?.usageClass, 40) ?? null;
    try {
      await this.deps.ledger.record({
        customerId: caller.customerId ?? null,
        searchId: caller.searchId ?? null,
        kind,
        usageClass,
        costMicros,
        at: this.deps.clock.now(),
      });
    } catch {
      // A call whose cost is not written down would not count against the cap, so its
      // answer is not used.
      throw new ListingSearchError("the cost of a listings call could not be recorded");
    }
  }

  private async mustBeUnderCap(): Promise<void> {
    const now = this.deps.clock.now();
    const dayStart = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
    const budgetMicros = this.deps.dailyBudgetCents * MICROS_PER_CENT;
    let spent: number;
    try {
      spent = await this.deps.ledger.spentSince(dayStart);
    } catch {
      throw new ListingSearchError("the day's spending on car listings could not be read");
    }
    if (spent < budgetMicros) {
      return;
    }
    const day = dayStart.toISOString().slice(0, 10);
    if (this.refusalLoggedFor !== day) {
      this.refusalLoggedFor = day;
      this.log(
        `listings: the daily cap of ${this.deps.dailyBudgetCents} cents is reached for ${day}; calls are refused until midnight UTC`,
      );
    }
    this.tellOwner(day);
    throw new ListingSearchError(OVER_BUDGET);
  }

  /**
   * Starts onBudgetReached for the day and never waits for it, so the desk's answer is not held
   * up by the owner's store. The day counts as told only once a call resolved: a call that failed
   * is made again at a later refusal that day (the fault is stored once for its day, so a repeat
   * stores nothing). Never two calls at once.
   */
  private tellOwner(day: string): void {
    const told = this.deps.onBudgetReached;
    if (!told || this.ownerToldFor === day || this.tellingOwner) {
      return;
    }
    this.tellingOwner = true;
    void Promise.resolve()
      .then(() => told(day))
      .then(
        () => {
          this.ownerToldFor = day;
        },
        () => {
          this.log("listings: the owner could not be told that the daily cap is reached");
        },
      )
      .finally(() => {
        this.tellingOwner = false;
      });
  }

  /** One call with a time limit. Only an adapter's own fixed wording is kept from an error. */
  private async read<T>(work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const gaveUp = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ListingSearchError("the listings provider did not answer in time")),
          this.readTimeoutMs,
        );
        timer.unref?.();
      });
      return await Promise.race([work(), gaveUp]);
    } catch (error) {
      // A provider's error can echo what it was sent, a key included, or quote a listing,
      // and errors are stored. An adapter's own error is kept with its fixed words only.
      if (error instanceof ListingSearchError) {
        throw new ListingSearchError(error.message, {
          status: error.details.status,
          code: error.details.code,
          costMicros: error.details.costMicros,
          usageClass: error.details.usageClass,
        });
      }
      throw new ListingSearchError("the listings search failed");
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * A dealer's website's host, lower case and without a leading "www.", or undefined when the
 * value is not a web address. Used only to compare two websites, never to reach one.
 */
export function websiteHost(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > ADDRESS_MAX) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return isPublicHost(host) ? host : undefined;
}

/**
 * A dealer's website from the provider, as it may be stored: an http address is taken as the
 * same address over https, which is the only way a reader of the dealer's site asks for it, and
 * the result is held to rule 5. Anything else is null.
 */
function cleanWebsite(value: unknown): string | null {
  // Held to rule 5's characters as given, before anything is rewritten: a space or an unseen
  // character must not be removed by the parser and so pass.
  if (
    typeof value !== "string" ||
    value.length > ADDRESS_MAX ||
    NOT_IN_AN_ADDRESS.test(value) ||
    value.includes("{") ||
    value.includes("}")
  ) {
    return null;
  }
  const upgraded = value.replace(/^http:\/\//i, "https://");
  let url: URL;
  try {
    url = new URL(upgraded);
  } catch {
    return null;
  }
  return cleanListingAddress(url.href);
}

/**
 * One dealer from a dealer lookup, or undefined when it has no id or no name. Only the fields
 * named in docs/listings.md, "Dealer lookups", are read.
 */
export function cleanDealer(raw: unknown, provider: string): CleanDealer | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const ref = cleanRef(raw.dealer_id, 100);
  const dealerName = name(raw.name, DEALER_NAME_MAX);
  if (ref === undefined || !dealerName) {
    return undefined;
  }
  const address = isRecord(raw.address) ? raw.address : {};
  // A state is taken only as a whole field of two capital letters, never cut from a longer one.
  const state = typeof raw.state === "string" && /^[A-Z]{2}$/.test(raw.state) ? raw.state : null;
  return {
    provider,
    ref,
    name: dealerName,
    website: cleanWebsite(raw.website),
    street: name(address.line1, 100),
    city: name(raw.city),
    state,
    postalCode:
      typeof raw.postal_code === "string" && /^\d{5}(-\d{4})?$/.test(raw.postal_code)
        ? raw.postal_code.slice(0, 5)
        : null,
  };
}

/** A query no provider would take is refused before any call is made, in fixed words. */
function checkQuery(query: ListingQuery): void {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MOST_LISTINGS) {
    throw new ListingSearchError("a listings search asks for 1 to 100 cars");
  }
  if (
    query.offset !== undefined &&
    (!Number.isInteger(query.offset) || query.offset < 0 || query.offset > MOST_OFFSET)
  ) {
    throw new ListingSearchError("a listings search skips 0 to 1,000 cars");
  }
  if (!Array.isArray(query.vins) || query.vins.length > MOST_VINS) {
    throw new ListingSearchError("a recheck names at most 100 VINs");
  }
  if (!Array.isArray(query.years) || !query.years.every((year) => Number.isInteger(year))) {
    throw new ListingSearchError("a listings search lists whole years");
  }
}
