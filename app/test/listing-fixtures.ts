// Made-up listings in the exact shapes Visor answered with on 27 November 2026. Every value is
// invented: no real car, dealer or photo is in the repository.

import { ManualClock } from "../src/core/clock.js";
import type { ListingCallEntry, ListingCallLedger } from "../src/listings/calls.js";
import { ListingDesk } from "../src/listings/desk.js";
import type { ListingProvider, ListingQuery, ProviderAnswer } from "../src/listings/types.js";

/** The middle dot of a card's lines, written as an escape so this file stays ASCII. */
export const DOT = " \u00b7 ";

let rowCounter = 0;
const VIN_CHARS = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";

/** A VIN of the right form that no other fixture uses. */
export function newVin(): string {
  rowCounter += 1;
  let n = rowCounter * 104_729 + 7;
  let vin = "JM3KF";
  while (vin.length < 17) {
    vin += VIN_CHARS[n % VIN_CHARS.length];
    n = Math.floor(n / VIN_CHARS.length) + 13;
  }
  return vin;
}

/** Real-looking photos on a made-up host: enough of them for rule 10. */
export function realPhotos(count = 12, slug = "cx-5"): string[] {
  return Array.from(
    { length: count },
    (_, i) => `https://content.example-cdn.test/1/2/0x0/${slug}-${i + 1}.jpg`,
  );
}

/** One row as Visor returns it with `fields` set, values invented. */
export function visorRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  rowCounter += 1;
  return {
    id: `8f3c2a71d94e4b06a5c1e7d2b0f9${String(rowCounter).padStart(4, "0")}`,
    vin: newVin(),
    year: 2025,
    make: "Mazda",
    model: "CX-5",
    trim: "2.5 S Select",
    body_type: "SUV",
    drivetrain: "AWD",
    fuel_type: "Gas only",
    exterior_color: "Soul Red Crystal Metallic",
    base_exterior_color: "Red",
    price: 25250,
    price_with_fees: 25250,
    miles: 18612,
    days_on_market: 1,
    listed_at: "2026-11-26 21:00:01.925000",
    inventory_status: "active",
    stock_number: "M25017",
    inventory_type: "used",
    title_status: "clean",
    previous_use: "loaner",
    vdp_url: "https://www.example-dealer.test/inventory/used-2025-mazda-cx-5",
    dealer_id: "0b0f6c1e-6f0e-4d0a-9d57-2f5a3c1b7e11",
    dealer_name: "Example Mazda",
    city: "Miami",
    state: "FL",
    distance_miles: 1,
    photo_urls: realPhotos(),
    ...over,
  };
}

/** A query with nothing set but a ZIP code, a radius and a limit. */
export function listingQuery(over: Partial<ListingQuery> = {}): ListingQuery {
  return {
    makes: [],
    models: [],
    trims: [],
    years: [],
    inventory: [],
    bodyTypes: [],
    drivetrains: [],
    fuelTypes: [],
    transmissions: [],
    priceMax: null,
    milesMax: null,
    colors: [],
    excludeColors: [],
    features: [],
    excludePreviousUse: [],
    postalCode: "33101",
    radiusMiles: 50,
    listedAfter: null,
    vins: [],
    sort: "newest",
    limit: 25,
    ...over,
  };
}

/** A ledger kept in memory, for tests of the desk that need no database. */
export class MemoryLedger implements ListingCallLedger {
  readonly entries: ListingCallEntry[] = [];
  async record(entry: ListingCallEntry): Promise<void> {
    this.entries.push(entry);
  }
  async spentSince(start: Date): Promise<number> {
    return this.entries
      .filter((entry) => entry.at.getTime() >= start.getTime())
      .reduce((total, entry) => total + entry.costMicros, 0);
  }
}

/** A provider that answers with exactly these rows, or whatever `answer` says. */
export class StubProvider implements ListingProvider {
  readonly name: string = "stub";
  calls = 0;
  rows: unknown[] = [];
  warnings: unknown[] = [];
  stats: { count: unknown; median: unknown } = { count: 0, median: null };
  costMicros: unknown = 2_000;
  failWith: unknown;

  async search(): Promise<
    ProviderAnswer<{ listings: unknown[]; total: number; warnings: string[] }>
  > {
    this.calls += 1;
    if (this.failWith !== undefined) {
      throw this.failWith;
    }
    return {
      data: {
        listings: this.rows,
        total: this.rows.length,
        warnings: this.warnings as string[],
      },
      usageClass: "listing_search",
      costMicros: this.costMicros as number,
    };
  }

  async priceStats(): Promise<ProviderAnswer<{ count: number; median: number | null }>> {
    this.calls += 1;
    if (this.failWith !== undefined) {
      throw this.failWith;
    }
    return {
      data: this.stats as { count: number; median: number | null },
      usageClass: "facet_counts",
      costMicros: this.costMicros as number,
    };
  }
}

/** A desk over a stub provider and a ledger in memory. */
export function stubDesk(
  options: {
    budgetCents?: number;
    photosMin?: number;
    provider?: ListingProvider;
    onBudgetReached?: (day: string) => Promise<void>;
  } = {},
) {
  const provider = (options.provider as StubProvider | undefined) ?? new StubProvider();
  const ledger = new MemoryLedger();
  const clock = new ManualClock("2026-11-27T15:00:00.000Z");
  const logged: string[] = [];
  const desk = new ListingDesk({
    provider,
    ledger,
    clock,
    dailyBudgetCents: options.budgetCents ?? 200,
    photosMinForReal: options.photosMin ?? 4,
    log: (line) => logged.push(line),
    ...(options.onBudgetReached ? { onBudgetReached: options.onBudgetReached } : {}),
  });
  return { desk, provider, ledger, clock, logged };
}
