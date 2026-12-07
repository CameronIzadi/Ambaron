// A stand-in for the listings provider, for tests, the demo and local development. It holds a
// few dozen made-up cars around one ZIP code in memory and reaches nothing: no network, no
// dealer, no real listing. The dealers, the VINs and the two hosts are invented, and nothing
// answers at either host. It answers in Visor's shapes, so the desk treats it as it treats
// Visor. Production refuses it (src/app.ts).

import { type Clock, systemClock } from "../core/clock.js";
import {
  type DealerQuery,
  type FeeDisclosure,
  type ListingProvider,
  type ListingQuery,
  ListingSearchError,
  type ProviderAnswer,
  type UnderstandQuery,
} from "./types.js";

/** One made-up car, in the shape of a Visor row with the fields the adapter asks for. */
export interface FakeCar {
  id: string;
  vin: string;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  body_type: string;
  drivetrain: string;
  fuel_type: string;
  transmission: string;
  exterior_color: string | null;
  base_exterior_color: string;
  price: number;
  price_with_fees: number;
  /** The dealer's fee in whole dollars, for a listing that shows none, or null. */
  estimated_dealer_fees: number | null;
  fee_disclosure: FeeDisclosure | null;
  miles: number;
  /**
   * Worked out from `listed_at` on the stand-in's clock when it answers, unless a car added by a
   * test or the eval is given its own. No made-up car has one.
   */
  days_on_market?: number;
  listed_at: string;
  inventory_status: string;
  /** The dealer's stock number, or null: most made-up cars have one, and every eighth has none. */
  stock_number: string | null;
  inventory_type: "new" | "used" | "certified";
  title_status: string;
  previous_use: string;
  features: string[];
  vdp_url: string;
  dealer_id: string;
  dealer_name: string;
  city: string;
  state: string;
  distance_miles: number;
  photo_urls: string[];
}

/** The ZIP code the made-up cars are around. */
export const FAKE_POSTAL_CODE = "33101";
const PAGE_BASE = "https://dealers.ambaron.test";
const PHOTO_BASE = "https://photos.ambaron.test";
const DAY_MS = 86_400_000;

/** The cost Visor reports for each call, so that the spending cap can be tested. */
export const FAKE_COSTS = { search: 2_000, priceStats: 3_000 } as const;

const DEALERS = [
  ["d1", "Bayside Motors", "Miami", 4],
  ["d2", "Coral Way Auto", "Coral Gables", 9],
  ["d3", "Harbor Point Cars", "Hialeah", 14],
  ["d4", "Sunfield Honda", "Doral", 21],
  ["d5", "Palm Grove Toyota", "Kendall", 33],
  ["d6", "Keystone Mazda", "Homestead", 47],
] as const;

/** Make, model, trims, body type, base price, colours. */
const MODELS = [
  ["Honda", "CR-V", ["EX", "LX", "Sport"], "SUV", 26_000],
  ["Toyota", "RAV4", ["XLE", "LE", "Adventure"], "SUV", 27_500],
  ["Mazda", "CX-5", ["2.5 S Select", "Preferred", "Carbon Edition"], "SUV", 25_000],
  ["Subaru", "Forester", ["Premium", "Sport"], "SUV", 24_500],
  ["Hyundai", "Tucson", ["SEL", "Limited"], "SUV", 23_000],
  ["Toyota", "Camry", ["SE", "LE"], "Sedan", 22_500],
  ["Honda", "Civic", ["Sport", "EX"], "Sedan", 20_000],
] as const;

const COLORS = [
  ["Gray", "Meteorite Gray Metallic"],
  ["Blue", "Blueprint"],
  ["Red", "Soul Red Crystal Metallic"],
  ["White", "Platinum White Pearl"],
  ["Black", "Crystal Black Pearl"],
  ["Silver", null],
] as const;

const VIN_CHARS = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";

/** A VIN of the right form, made from a number. Not a real car's. */
function fakeVin(n: number): string {
  let vin = "";
  let rest = n * 7919 + 104_729;
  for (let i = 0; i < 17; i += 1) {
    vin += VIN_CHARS[rest % VIN_CHARS.length];
    rest = Math.floor(rest / VIN_CHARS.length) + i * 31 + n;
  }
  return vin;
}

/** Visor's form for a time: UTC with no offset. */
export function visorTime(at: Date): string {
  return `${at.toISOString().slice(0, 23).replace("T", " ")}000`;
}

/** Real photos, a stock picture, a placeholder or none: the spread the probe found. */
function photosFor(n: number, slug: string): string[] {
  switch (n % 8) {
    case 0:
      return [];
    case 1:
    case 2:
      return [`${PHOTO_BASE}/stock_images/${slug}.jpg`];
    case 3:
      return [`${PHOTO_BASE}/assets/img/coming_soon.png`];
    case 4:
      return [
        `${PHOTO_BASE}/stock-images/chrome/${slug}.jpg`,
        ...Array.from({ length: 12 }, (_, i) => `${PHOTO_BASE}/cars/${slug}/${i + 1}.jpg`),
      ];
    default:
      return Array.from({ length: 11 + (n % 5) * 4 }, (_, i) => {
        return `${PHOTO_BASE}/cars/${slug}/${i + 1}.jpg`;
      });
  }
}

/**
 * How the nth made-up car's dealer shows its fees: the same every time, so that tests and the
 * demo can rely on it (docs/listings.md, "The stand-in"). Most say nothing and give no figure.
 * The cars whose price with fees is above the price (every ninth) list their fees. A few give
 * a round fee in place of one shown, and the rest of the spread is a few of each other word.
 * Nothing about it is measured: Visor's own spread of these fields has not been seen.
 */
function feesFor(n: number): Pick<FakeCar, "estimated_dealer_fees" | "fee_disclosure"> {
  const fees = (estimate: number | null, word: FeeDisclosure) => ({
    estimated_dealer_fees: estimate,
    fee_disclosure: word,
  });
  if (n % 9 === 0) {
    return fees(null, "itemized");
  }
  if (n % 10 === 4) {
    return fees(1_299, "added");
  }
  if (n % 10 === 7) {
    return fees(999, "added");
  }
  if (n % 20 === 2) {
    return fees(799, "not_disclosed");
  }
  if (n % 20 === 13) {
    return fees(null, "added");
  }
  if (n % 20 === 1) {
    return fees(null, "included");
  }
  if (n % 15 === 5) {
    return fees(null, "no_dealer_fees");
  }
  return fees(null, "not_disclosed");
}

/** The made-up cars, the same every time, listed over the days before `now`. */
function madeUpCars(now: Date): FakeCar[] {
  const cars: FakeCar[] = [];
  for (let n = 0; n < 42; n += 1) {
    const [make, model, trims, bodyType, basePrice] = MODELS[
      n % MODELS.length
    ] as (typeof MODELS)[number];
    const [dealerId, dealerName, city, distance] = DEALERS[
      n % DEALERS.length
    ] as (typeof DEALERS)[number];
    const [base, colour] = COLORS[(n * 5) % COLORS.length] as (typeof COLORS)[number];
    // Spread so that each model comes in several years.
    const year = 2019 + ((Math.floor(n / 7) + n) % 7);
    const inventory = year >= 2025 ? "new" : n % 5 === 0 ? "certified" : "used";
    const miles = inventory === "new" ? 8 + n : 4_000 + ((n * 7_331) % 60_000);
    const price = basePrice + (year - 2019) * 1_400 - Math.floor(miles / 50) + (n % 4) * 375;
    const slug = `${year}-${make}-${model}-${n}`.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const id = `fake${String(n).padStart(4, "0")}${"0".repeat(24)}`.slice(0, 32);
    cars.push({
      id,
      vin: fakeVin(n),
      year,
      make,
      model,
      trim: trims[n % trims.length] ?? null,
      body_type: bodyType,
      drivetrain: n % 3 === 0 ? "FWD" : "AWD",
      fuel_type: n % 6 === 0 ? "Hybrid" : "Gas only",
      transmission: "Automatic",
      exterior_color: colour,
      base_exterior_color: base,
      price,
      price_with_fees: n % 9 === 0 ? price + 799 : price,
      ...feesFor(n),
      miles,
      listed_at: visorTime(new Date(now.getTime() - ((n * 37) % 30) * DAY_MS - n * 900_000)),
      inventory_status: "active",
      stock_number: n % 8 === 5 ? null : `ST${String(1_000 + n * 37)}`,
      inventory_type: inventory,
      title_status: "clean",
      previous_use: n % 7 === 0 ? "rental" : "personal",
      features: n % 2 === 0 ? ["apple_carplay", "backup_camera"] : ["backup_camera"],
      vdp_url: `${PAGE_BASE}/${dealerId}/inventory/${slug}`,
      dealer_id: fakeDealerId(dealerId),
      dealer_name: dealerName,
      city,
      state: "FL",
      distance_miles: distance,
      photo_urls: photosFor(n, slug),
    });
  }
  return cars;
}

/** One made-up dealer, in the shape of a Visor dealer lookup's row, with the fields read. */
export interface FakeDealer {
  dealer_id: string;
  name: string;
  city: string;
  state: string;
  postal_code: string;
  website: string | null;
  address: { line1: string; city: string; state: string; postal_code: string; country: string };
}

/** The provider's id for one of the made-up dealers, as their cars carry it. */
function fakeDealerId(short: string): string {
  return `00000000-0000-4000-8000-0000000000${short.slice(1).padStart(2, "0")}`;
}

/** The made-up dealers behind the made-up cars. Their websites are on .example and answer nothing. */
function madeUpDealers(): FakeDealer[] {
  return DEALERS.map(([short, name, city], n) => ({
    dealer_id: fakeDealerId(short),
    name,
    city,
    state: "FL",
    postal_code: "33101",
    website: `https://www.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.example/`,
    address: {
      line1: `${100 + n * 10} Example Way`,
      city,
      state: "FL",
      postal_code: "33101",
      country: "US",
    },
  }));
}

/** The cost Visor's price page gives a dealer lookup, which the stand-in reports. */
export const FAKE_DEALER_COST = 1_000;

const lower = (values: readonly string[]) => values.map((value) => value.toLowerCase());
const isIn = (wanted: readonly string[], value: string | null) =>
  wanted.length === 0 || (value !== null && lower(wanted).includes(value.toLowerCase()));

export class FakeListings implements ListingProvider {
  readonly name = "stand-in";
  /** "fail" throws the adapter's own error, as a provider that is down would; "busy" is a 429. */
  mode: "ok" | "fail" | "busy" = "ok";
  /** Every query received, including ones that then failed. */
  readonly queries: { kind: "search" | "priceStats"; query: ListingQuery }[] = [];
  /** Every dealer lookup received: the search's query, or the id asked for. */
  readonly dealerLookups: (DealerQuery | { ref: string })[] = [];
  /** The made-up dealers, which a test may add to. */
  readonly dealers: FakeDealer[] = madeUpDealers();
  /** Every sentence it was asked to read. */
  readonly understandings: UnderstandQuery[] = [];
  /**
   * The answer's `data` for the next sentences read, exactly as given, in place of the
   * stand-in's own reading. For tests of the desk.
   */
  understood: unknown;
  /** Rows returned first, exactly as given, whatever was asked. For tests of the desk. */
  readonly extra: unknown[] = [];
  private readonly cars: FakeCar[];
  private readonly clock: Clock;
  private added = 0;

  constructor(options: { clock?: Clock; cars?: FakeCar[] } = {}) {
    this.clock = options.clock ?? systemClock;
    this.cars = options.cars ?? madeUpCars(this.clock.now());
  }

  /** The cars held now, as copies. */
  all(): FakeCar[] {
    return this.cars.map((car) => structuredClone(car));
  }

  /**
   * Adds a car, listed now on the stand-in's clock, with any fields given in place of the
   * made-up ones. Returns it. Its dealer says nothing of its fees and gives no figure unless
   * `estimated_dealer_fees` or `fee_disclosure` is given: a test that sets a price with fees
   * of its own would otherwise get a disclosure from the made-up car it was copied from that
   * does not fit it.
   */
  add(over: Partial<FakeCar> = {}): FakeCar {
    this.added += 1;
    const n = 1_000 + this.added;
    const template = madeUpCars(this.clock.now())[n % 42] as FakeCar;
    const car: FakeCar = {
      ...template,
      id: `added${String(this.added).padStart(4, "0")}${"0".repeat(23)}`.slice(0, 32),
      vin: fakeVin(n),
      listed_at: visorTime(this.clock.now()),
      estimated_dealer_fees: null,
      fee_disclosure: "not_disclosed",
      ...over,
    };
    this.cars.push(car);
    return structuredClone(car);
  }

  /**
   * Changes how one car's dealer shows its fees, as a dealer that starts listing them, or
   * stops, would. Only the fields given change.
   */
  setFees(
    vin: string,
    fees: Partial<Pick<FakeCar, "estimated_dealer_fees" | "fee_disclosure">>,
  ): void {
    Object.assign(this.find(vin), fees);
  }

  /** Changes one car's price, and its price with fees by the same amount. */
  setPrice(vin: string, price: number): void {
    const car = this.find(vin);
    car.price_with_fees += price - car.price;
    car.price = price;
  }

  /**
   * Marks a car sold. A search no longer finds it, and a recheck by VIN returns it with the
   * status "sold", as a provider that keeps sold cars on file would.
   */
  sell(vin: string): void {
    this.find(vin).inventory_status = "sold";
  }

  /** Takes a car off the stand-in altogether. A recheck no longer finds it. */
  remove(vin: string): void {
    this.cars.splice(this.cars.indexOf(this.find(vin)), 1);
  }

  /** Adds a row of any shape to `extra`, as a provider that misbehaves might return it. */
  addRaw(row: unknown): void {
    this.extra.push(row);
  }

  async search(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ listings: unknown[]; total: number; warnings: string[] }>> {
    this.queries.push({ kind: "search", query });
    this.mustAnswer();
    const matched = this.matching(query);
    const order = [...matched];
    if (query.sort === "newest") {
      order.sort((a, b) => b.listed_at.localeCompare(a.listed_at));
    } else if (query.sort === "price") {
      order.sort((a, b) => a.price - b.price);
    } else {
      order.sort((a, b) => a.distance_miles - b.distance_miles);
    }
    const now = this.clock.now().getTime();
    const rows = order.map(({ transmission: _t, features: _f, ...row }) => ({
      ...structuredClone(row),
      // A car given its own days on the market keeps them, as a dealer's car that was listed
      // long before the provider first saw it would; the rest count from `listed_at`.
      days_on_market:
        row.days_on_market ??
        Math.max(
          0,
          Math.floor(
            (now - new Date(`${row.listed_at.slice(0, 19).replace(" ", "T")}Z`).getTime()) / DAY_MS,
          ),
        ),
    }));
    return {
      data: {
        listings: [...this.extra, ...rows].slice(
          query.offset ?? 0,
          (query.offset ?? 0) + Math.max(0, query.limit),
        ),
        total: matched.length,
        warnings: this.warnings(query),
      },
      usageClass: "listing_search",
      costMicros: FAKE_COSTS.search,
    };
  }

  async priceStats(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ count: number; median: number | null }>> {
    this.queries.push({ kind: "priceStats", query });
    this.mustAnswer();
    const prices = this.matching(query)
      .map((car) => car.price)
      .sort((a, b) => a - b);
    const middle = Math.floor(prices.length / 2);
    const median =
      prices.length === 0
        ? null
        : prices.length % 2 === 1
          ? (prices[middle] as number)
          : ((prices[middle - 1] as number) + (prices[middle] as number)) / 2;
    return {
      data: { count: prices.length, median },
      usageClass: "facet_counts",
      costMicros: FAKE_COSTS.priceStats,
    };
  }

  /**
   * The made-up dealers whose name holds every one of the query's words, or whose website's
   * host is the query, in Visor's shape. Kept to the state when one is given.
   */
  async findDealers(query: DealerQuery): Promise<ProviderAnswer<{ dealers: unknown[] }>> {
    this.dealerLookups.push(query);
    this.mustAnswer();
    const words = query.q.toLowerCase().split(/\s+/).filter(Boolean);
    const matched = this.dealers.filter((dealer) => {
      const host = dealer.website ? new URL(dealer.website).hostname.replace(/^www\./, "") : "";
      const byName = words.every((word) => dealer.name.toLowerCase().includes(word));
      return (
        (byName || host === query.q.toLowerCase()) &&
        (query.state === null || dealer.state === query.state)
      );
    });
    return {
      data: { dealers: matched.slice(0, query.limit).map((dealer) => structuredClone(dealer)) },
      usageClass: "dealer_lookup",
      costMicros: FAKE_DEALER_COST,
    };
  }

  /** One made-up dealer by its id, or none. */
  async dealer(ref: string): Promise<ProviderAnswer<{ dealer: unknown }>> {
    this.dealerLookups.push({ ref });
    this.mustAnswer();
    const found = this.dealers.find((dealer) => dealer.dealer_id === ref);
    return {
      data: { dealer: found ? structuredClone(found) : null },
      usageClass: "dealer_lookup",
      costMicros: FAKE_DEALER_COST,
    };
  }

  /**
   * A sentence read the stand-in's way, in Visor's shape: a make or a model of one of its own
   * cars named in the words, four-digit years, "under" a price ("$25,000" or "25k"), "new" or
   * "used", and a ZIP code. Billed as Visor bills it, as a dealer lookup.
   */
  async understand(query: UnderstandQuery): Promise<ProviderAnswer<{ understood: unknown }>> {
    this.understandings.push(query);
    this.mustAnswer();
    if (this.understood !== undefined) {
      return {
        data: { understood: structuredClone(this.understood) },
        usageClass: "dealer_lookup",
        costMicros: FAKE_DEALER_COST,
      };
    }
    const lowered = query.q.toLowerCase();
    const tokens = lowered
      .split(/[^a-z0-9$,-]+/)
      .map((token) => token.replace(/,+$/, ""))
      .filter(Boolean);
    const has = (word: string) => tokens.includes(word.toLowerCase());
    const filters: Record<string, unknown> = {};
    const make = this.cars.find((car) => has(car.make))?.make;
    const model = this.cars.find((car) => has(car.model))?.model;
    if (make) filters.make = [make];
    if (model) filters.model = [model];
    const years = tokens.filter((token) => /^(19[89]\d|20\d\d)$/.test(token)).map(Number);
    if (years.length > 0) filters.year = years;
    const price = /under \$?(\d{1,3}(?:,\d{3})+|\d+)(k?)/.exec(lowered);
    if (price?.[1]) {
      filters.max_price = Number(price[1].replaceAll(",", "")) * (price[2] === "k" ? 1000 : 1);
    }
    if (has("used")) filters.inventory_type = ["used"];
    else if (has("new")) filters.inventory_type = ["new"];
    const zip = tokens.find((token) => /^\d{5}$/.test(token)) ?? query.postalCode;
    if (zip) filters.postal_code = zip;
    return {
      data: {
        understood: {
          q: query.q,
          filters,
          interpretations: [{ title: query.q, explained_words: [], listings_query: filters }],
        },
      },
      usageClass: "dealer_lookup",
      costMicros: FAKE_DEALER_COST,
    };
  }

  private find(vin: string): FakeCar {
    const car = this.cars.find((candidate) => candidate.vin === vin);
    if (!car) {
      throw new Error("the stand-in holds no car with that VIN");
    }
    return car;
  }

  private mustAnswer(): void {
    if (this.mode === "fail") {
      throw new ListingSearchError("the stand-in listings provider was told to fail");
    }
    if (this.mode === "busy") {
      throw new ListingSearchError("the listings provider is busy; try again at the next check", {
        status: 429,
      });
    }
  }

  /** The cars a query's filters match. A recheck by VIN ignores every other filter, as Visor does. */
  private matching(query: ListingQuery): FakeCar[] {
    if (query.vins.length > 0) {
      return this.cars.filter((car) => query.vins.includes(car.vin));
    }
    const after = query.listedAfter ? visorTime(query.listedAfter) : undefined;
    return this.cars.filter(
      (car) =>
        isIn(query.makes, car.make) &&
        isIn(query.models, car.model) &&
        isIn(query.trims, car.trim) &&
        (query.years.length === 0 || query.years.includes(car.year)) &&
        isIn(query.inventory, car.inventory_type) &&
        isIn(query.bodyTypes, car.body_type) &&
        isIn(query.drivetrains, car.drivetrain) &&
        isIn(query.fuelTypes, car.fuel_type) &&
        isIn(query.transmissions, car.transmission) &&
        (query.priceMax === null || car.price <= query.priceMax) &&
        (query.milesMax === null || car.miles <= query.milesMax) &&
        isIn(query.colors, car.base_exterior_color) &&
        !(
          query.excludeColors.length > 0 &&
          lower(query.excludeColors).includes(car.base_exterior_color.toLowerCase())
        ) &&
        query.features.every((feature) => car.features.includes(feature)) &&
        !lower(query.excludePreviousUse).includes(car.previous_use.toLowerCase()) &&
        car.distance_miles <= query.radiusMiles &&
        car.inventory_status === "active" &&
        (after === undefined || car.listed_at > after),
    );
  }

  /** A make, model or trim that matches no car at all, as Visor's meta.warnings reports one. */
  private warnings(query: ListingQuery): string[] {
    const notes: string[] = [];
    for (const [field, wanted, held] of [
      ["make", query.makes, this.cars.map((car) => car.make)],
      ["model", query.models, this.cars.map((car) => car.model)],
      ["trim", query.trims, this.cars.flatMap((car) => (car.trim ? [car.trim] : []))],
    ] as const) {
      for (const value of wanted) {
        if (!lower(held).includes(value.toLowerCase())) {
          notes.push(`No listings match ${field} ${value}`);
        }
      }
    }
    return notes;
  }
}
