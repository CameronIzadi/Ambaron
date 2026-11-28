// The scheduled check of buyers' searches (docs/searches.md, "The check"). It is code alone:
// it calls no model, and a check that finds nothing starts nothing (rule 5). It works across
// customers as the owner role, because finding what is due cannot start from one buyer, and
// because what a check writes (when a search is next due, its counts, a car's refreshed facts)
// is the owner role's. It is the one file in src/searches/ that may use systemRun.
//
// For each search that is active and due it follows the contract's four steps: claim, ask the
// provider outside any transaction, write the outcome in one transaction under the buyer's
// lock, and hand the router at most one search.found event.

import { and, asc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import { type Entitlements, entitlementsFor, type PlanSettings } from "../billing/entitlements.js";
import type { Config } from "../config.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { customers, events, listings, type Plan, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { IngestResult } from "../events/router.js";
import { type InboundEvent, MOST_FOUND_ITEMS, type SearchFound } from "../events/types.js";
import { type ListingDesk, MOST_VINS } from "../listings/desk.js";
import {
  type ListingRow,
  recordSimilar,
  refreshListings,
  storeListings,
} from "../listings/store.js";
import type { CleanListing, ListingQuery } from "../listings/types.js";
import { SIMILAR_MIN } from "../listings/wording.js";
import { fieldsOf, queryOf, type SearchFields, type SearchRow } from "./fields.js";
import { nextCheckAt } from "./schedule.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The most searches one pass checks. The rest are due at the next pass. */
export const CHECKS_PER_PASS = 12;
/** The most just-activated searches one pass gives a first check time. */
const FIRST_TIMES_PER_PASS = 500;
/** How many of the newest cars a check asks for. */
export const NEW_CARS_ASKED = 50;
/** The most statistics calls one check makes (docs/listings.md, rule 7). */
export const STATS_CALLS_MAX = 3;
/** A check asks for cars first seen since the last check, less this, so none falls between two. */
const OVERLAP_MS = HOUR_MS;
/** A shown car missing from the recheck is reported gone when it was shown this recently. */
const GONE_REPORTED_WITHIN_MS = 14 * DAY_MS;
/** At most this many provider requests in any REQUEST_WINDOW_MS, across all searches. */
export const REQUESTS_PER_WINDOW = 8;
export const REQUEST_WINDOW_MS = 10_000;
/** Failed checks in a row that are logged, once. */
const FAILURES_LOGGED_AT = 3;

/** The words logged when a search's checks keep failing. Fixed: no id, no provider's words. */
export const FAILING_LINE =
  "searches: a search has failed three checks in a row; the listings provider may be down or refusing";

/** The settings a check reads. */
export type CheckSettings = PlanSettings &
  Pick<Config, "PRICE_DROP_MIN_DOLLARS" | "PRICE_DROP_MIN_PERCENT">;

/** Time for the pace of requests. The real clock unless a test passes its own. */
export interface PaceClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realPace: PaceClock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref?.();
    }),
};

/**
 * Holds every check of this process to REQUESTS_PER_WINDOW requests in any REQUEST_WINDOW_MS,
 * whichever search they are for. A request that would go past it waits.
 */
export class RequestPace {
  private readonly stamps: number[] = [];

  constructor(private readonly clock: PaceClock = realPace) {}

  async take(): Promise<void> {
    for (;;) {
      const now = this.clock.now();
      while (this.stamps.length > 0 && now - (this.stamps[0] as number) >= REQUEST_WINDOW_MS) {
        this.stamps.shift();
      }
      if (this.stamps.length < REQUESTS_PER_WINDOW) {
        this.stamps.push(now);
        return;
      }
      await this.clock.sleep(REQUEST_WINDOW_MS - (now - (this.stamps[0] as number)));
    }
  }
}

export interface SearchCheckDeps {
  db: Db;
  clock: Clock;
  listings: ListingDesk;
  settings: CheckSettings;
  /** The router's ingest. A check's event reaches the alert run through it, like any event. */
  ingest: (event: InboundEvent) => Promise<IngestResult>;
  /** Where the fixed lines about failing checks go. The console unless a test says otherwise. */
  log?: (line: string) => void;
  pace?: RequestPace;
}

export interface CheckPass {
  /** Searches just made active that were given their first check time. */
  scheduled: number;
  /** Checks that asked the provider and wrote their outcome. */
  checked: number;
  /** Checks that raised an event. */
  found: number;
  /** Checks the provider failed. */
  failed: number;
  /** Checks claimed and moved on without a provider call, for a search over the plan's limit. */
  held: number;
}

type ItemKind = SearchFound["items"][number]["kind"];
/** How one check ended. "lost" is a check another pass claimed first. */
type Outcome = "checked" | "found" | "failed" | "held" | "lost";

interface DueSearch {
  row: SearchRow;
  plan: Plan;
  timezone: string;
}

/** What the provider said for one check, before anything is written. */
interface Asked {
  newest: CleanListing[];
  /** The recheck of the shown cars, or undefined when there were none to recheck. */
  recheck: CleanListing[] | undefined;
  rechecked: string[];
  /** The figure against similar cars for each group of make, model, year and class asked about. */
  similar: Map<string, { count: number; median: number | null }>;
  /** The new cars about to be offered, best first. */
  offered: CleanListing[];
}

/** The inventory classes a car is compared within (docs/listings.md, rule 7). */
function classOf(inventoryType: string | null): ListingQuery["inventory"] {
  const kind = inventoryType?.toLowerCase();
  if (kind === "new") {
    return ["new"];
  }
  if (kind === "used" || kind === "certified") {
    return ["used", "certified"];
  }
  return [];
}

/** The group a car is compared within: its make, model, year and inventory class. */
function groupOf(car: Pick<CleanListing, "make" | "model" | "year" | "inventoryType">): string {
  return JSON.stringify([
    car.make.toLowerCase(),
    car.model.toLowerCase(),
    car.year,
    classOf(car.inventoryType),
  ]);
}

/** The statistics query for one group: similar cars inside the search's radius, nothing else. */
function statsQuery(car: CleanListing, fields: SearchFields): ListingQuery {
  return {
    makes: [car.make],
    models: [car.model],
    trims: [],
    years: [car.year],
    inventory: classOf(car.inventoryType),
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
    postalCode: fields.postalCode,
    radiusMiles: fields.radiusMiles,
    listedAfter: null,
    vins: [],
    sort: "newest",
    limit: 1,
  };
}

/** How far a car's price is under (negative) or over the median of similar cars, or 0 with no figure. */
function against(
  car: Pick<CleanListing, "price">,
  similar: { count: number; median: number | null } | undefined,
): number {
  if (!similar || similar.median === null || similar.count < SIMILAR_MIN || car.price === null) {
    return 0;
  }
  return car.price - similar.median;
}

/** Whether a price is a drop from the shown price (rule 8): by the setting's dollars or percent, whichever is more. */
export function isPriceDrop(
  shownPrice: number,
  price: number,
  settings: Pick<CheckSettings, "PRICE_DROP_MIN_DOLLARS" | "PRICE_DROP_MIN_PERCENT">,
): boolean {
  const least = Math.max(
    settings.PRICE_DROP_MIN_DOLLARS,
    (shownPrice * settings.PRICE_DROP_MIN_PERCENT) / 100,
  );
  return shownPrice - price >= least && price < shownPrice;
}

export class SearchCheck {
  private readonly pace: RequestPace;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: SearchCheckDeps) {
    this.pace = deps.pace ?? new RequestPace();
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  /** The whole pass: first check times for searches just made active, then the due checks. */
  async run(): Promise<CheckPass> {
    const pass: CheckPass = { scheduled: 0, checked: 0, found: 0, failed: 0, held: 0 };
    if (!this.deps.listings.connected) {
      return pass;
    }
    pass.scheduled = await this.scheduleNew();
    for (const due of await this.findDue()) {
      const outcome = await this.checkOne(due);
      if (outcome === "found") {
        pass.found += 1;
        pass.checked += 1;
      } else if (outcome !== "lost") {
        pass[outcome] += 1;
      }
    }
    return pass;
  }

  /** The times of a buyer's plan, read at this moment. */
  private allowed(plan: Plan): Entitlements {
    return entitlementsFor(plan, this.deps.settings);
  }

  /**
   * An active search with no check time has just been made active by its read-back. It is
   * given its first check time and no provider call: its first results were fetched when it
   * was saved.
   */
  private async scheduleNew(): Promise<number> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      const fresh = await tx
        .select({ id: searches.id, plan: customers.plan, timezone: customers.timezone })
        .from(searches)
        .innerJoin(customers, eq(customers.id, searches.customerId))
        .where(and(eq(searches.status, "active"), isNull(searches.nextCheckAt)))
        .limit(FIRST_TIMES_PER_PASS);
      let scheduled = 0;
      for (const search of fresh) {
        const next = nextCheckAt(now, {
          times: this.allowed(search.plan).checkTimes,
          timezone: search.timezone,
          searchId: search.id,
        });
        const set = await tx
          .update(searches)
          .set({ nextCheckAt: next })
          .where(and(eq(searches.id, search.id), isNull(searches.nextCheckAt)))
          .returning({ id: searches.id });
        scheduled += set.length;
      }
      return scheduled;
    });
  }

  /**
   * The searches that are active and due, earliest first. A buyer who turned unasked texts
   * off gets no check: there would be nobody to tell.
   */
  private async findDue(): Promise<DueSearch[]> {
    const now = this.deps.clock.now();
    const rows = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ search: searches, plan: customers.plan, timezone: customers.timezone })
        .from(searches)
        .innerJoin(customers, eq(customers.id, searches.customerId))
        .where(
          and(
            eq(searches.status, "active"),
            lte(searches.nextCheckAt, now),
            isNull(customers.unaskedOffAt),
          ),
        )
        .orderBy(asc(searches.nextCheckAt), asc(searches.id))
        .limit(CHECKS_PER_PASS),
    );
    return rows.map((row) => ({ row: row.search, plan: row.plan, timezone: row.timezone }));
  }

  /** One check, start to end. */
  private async checkOne(due: DueSearch): Promise<Outcome> {
    const claim = await this.claim(due);
    if (claim === "lost") {
      return "lost";
    }
    if (claim.overLimit) {
      return "held";
    }
    const search = claim.row;
    let asked: Asked;
    try {
      asked = await this.ask(search);
    } catch {
      await this.noteFailure(search);
      return "failed";
    }
    const items = await this.write(search, asked);
    if (items.length === 0) {
      return "checked";
    }
    try {
      // The event's id is the search's and its check count, so a second hand-over is dropped.
      await this.deps.ingest({
        type: "search.found",
        source: "check",
        externalId: `${search.id}:${search.checkCount}`,
        customerId: search.customerId,
        searchId: search.id,
        checkCount: search.checkCount,
        items,
      });
    } catch {
      this.log("searches: a check found cars and its event could not be handed to the router");
    }
    return "found";
  }

  /**
   * Rule 7: one update moves check_count on and sets the next time, so two passes cannot both
   * run the same check. If the process stops after this, the next check simply runs at its
   * time. A search past the buyer's plan's limit of active searches, oldest first, is moved on
   * here and not checked (rule 10).
   */
  private async claim(due: DueSearch): Promise<{ row: SearchRow; overLimit: boolean } | "lost"> {
    const now = this.deps.clock.now();
    const allowed = this.allowed(due.plan);
    const next = nextCheckAt(now, {
      times: allowed.checkTimes,
      timezone: due.timezone,
      searchId: due.row.id,
    });
    return systemRun(this.deps.db, async (tx) => {
      const [row] = await tx
        .update(searches)
        .set({ checkCount: due.row.checkCount + 1, nextCheckAt: next })
        .where(
          and(
            eq(searches.id, due.row.id),
            eq(searches.status, "active"),
            eq(searches.checkCount, due.row.checkCount),
          ),
        )
        .returning();
      if (!row) {
        return "lost";
      }
      const running = await tx
        .select({ id: searches.id })
        .from(searches)
        .where(and(eq(searches.customerId, row.customerId), eq(searches.status, "active")))
        .orderBy(asc(searches.createdAt), asc(searches.id));
      const place = running.findIndex((entry) => entry.id === row.id);
      return { row, overLimit: place < 0 || place >= allowed.searchesMax };
    });
  }

  /** Step 2: every provider request of one check, outside any transaction. */
  private async ask(search: SearchRow): Promise<Asked> {
    const now = this.deps.clock.now();
    const fields = fieldsOf(search);
    const caller = { customerId: search.customerId, searchId: search.id };
    const stored = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ vin: listings.vin, status: listings.status, shownAt: listings.shownAt })
        .from(listings)
        .where(and(eq(listings.searchId, search.id), gt(listings.expiresAt, now))),
    );
    const since = search.lastCheckedAt ?? search.createdAt;
    await this.pace.take();
    const newest = (
      await this.deps.listings.search(
        queryOf(fields, now, {
          listedAfter: new Date(since.getTime() - OVERLAP_MS),
          limit: NEW_CARS_ASKED,
        }),
        caller,
      )
    ).listings;

    const shown = stored
      .filter((row) => row.status === "shown")
      .sort((a, b) => (b.shownAt?.getTime() ?? 0) - (a.shownAt?.getTime() ?? 0))
      .slice(0, MOST_VINS)
      .map((row) => row.vin);
    let recheck: CleanListing[] | undefined;
    if (shown.length > 0) {
      await this.pace.take();
      recheck = (
        await this.deps.listings.search(
          { ...queryOf(fields, now, { limit: shown.length }), vins: shown },
          caller,
        )
      ).listings;
    }

    // New: no row for that VIN in this search (rule 8). The statistics are asked for the cars
    // about to be offered, one call for each make, model, year and class among them, three at
    // most; a car beyond those goes without a comparison.
    const known = new Set(stored.map((row) => row.vin));
    const candidates = newest.filter((car) => !known.has(car.vin));
    const offered = candidates.slice(0, MOST_FOUND_ITEMS);
    const similar = new Map<string, { count: number; median: number | null }>();
    for (const car of offered) {
      const group = groupOf(car);
      if (similar.has(group) || similar.size >= STATS_CALLS_MAX) {
        continue;
      }
      await this.pace.take();
      similar.set(group, await this.deps.listings.priceStats(statsQuery(car, fields), caller));
    }
    // The best by price against similar cars, then the newest: the provider answered newest
    // first, and the sort keeps that order between equals.
    const ranked = candidates
      .map((car, at) => ({ car, at, by: against(car, similar.get(groupOf(car))) }))
      .sort((a, b) => a.by - b.by || a.at - b.at)
      .map((entry) => entry.car);
    return { newest, recheck, rechecked: shown, similar, offered: ranked };
  }

  /** A failed check changes nothing stored but its count of failures. The third in a row is logged once. */
  private async noteFailure(search: SearchRow): Promise<void> {
    const [noted] = await systemRun(this.deps.db, (tx) =>
      tx
        .update(searches)
        .set({ failedChecks: sql`${searches.failedChecks} + 1` })
        .where(eq(searches.id, search.id))
        .returning({ failedChecks: searches.failedChecks }),
    );
    if (noted?.failedChecks === FAILURES_LOGGED_AT) {
      this.log(FAILING_LINE);
    }
  }

  /**
   * Step 3, in one transaction under the buyer's lock: the new cars are stored as considered,
   * the rechecked ones brought up to date, a shown car that is gone marked so, and the items
   * of one event worked out. Returns those items; none means nothing to report.
   */
  private async write(search: SearchRow, asked: Asked): Promise<SearchFound["items"]> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, search.customerId);
      const [current] = await tx
        .select({ status: searches.status, unaskedOffAt: customers.unaskedOffAt })
        .from(searches)
        .innerJoin(customers, eq(customers.id, searches.customerId))
        .where(eq(searches.id, search.id))
        .limit(1);
      const done = () =>
        tx
          .update(searches)
          .set({ lastCheckedAt: now, failedChecks: 0 })
          .where(eq(searches.id, search.id));
      if (current?.status !== "active" || current.unaskedOffAt) {
        // Ended, paused or switched off while the provider was asked: nothing is kept or told.
        await done();
        return [];
      }

      // What the provider said about cars already stored brings their rows up to date. A car
      // in both answers is taken from the recheck.
      const byVin = new Map<string, CleanListing>();
      for (const car of [...asked.newest, ...(asked.recheck ?? [])]) {
        byVin.set(car.vin, car);
      }
      const refreshed = await refreshListings(tx, search.id, [...byVin.values()], now);

      const gone = asked.recheck ? await this.markGone(tx, search, asked, now) : [];
      const goneIds = new Set(gone.map((row) => row.id));
      const drops = await this.priceDrops(
        tx,
        search,
        refreshed.filter((row) => !goneIds.has(row.id)),
      );
      const items: SearchFound["items"] = [];
      const add = (rows: readonly { id: string }[], kind: ItemKind) => {
        for (const row of rows) {
          if (items.length < MOST_FOUND_ITEMS) {
            items.push({ listingId: row.id, kind });
          }
        }
      };
      add(gone, "gone");
      add(drops, "price_drop");
      const room = MOST_FOUND_ITEMS - items.length;
      const stored =
        room > 0
          ? await storeListings(tx, search.customerId, search.id, asked.offered.slice(0, room), now)
          : [];
      for (const [group, stats] of asked.similar) {
        await recordSimilar(
          tx,
          stored.filter((row) => groupOf(row) === group).map((row) => row.id),
          stats,
        );
      }
      add(stored, "new");
      await done();
      return items;
    });
  }

  /**
   * Shown cars the recheck no longer finds, or finds no longer for sale (rule 8). Each is
   * marked gone, so it is reported once. One shown in the last 14 days is reported; an older
   * one is marked and not reported. At most a check's worth are marked: the rest stay shown
   * and are reported by the next check.
   */
  private async markGone(
    tx: Tx,
    search: SearchRow,
    asked: Asked,
    now: Date,
  ): Promise<ListingRow[]> {
    const answer = new Map((asked.recheck ?? []).map((car) => [car.vin, car]));
    const shown = await tx
      .select()
      .from(listings)
      .where(
        and(
          eq(listings.searchId, search.id),
          eq(listings.status, "shown"),
          inArray(listings.vin, asked.rechecked.length > 0 ? asked.rechecked : [""]),
        ),
      );
    const missing = shown.filter((row) => {
      const car = answer.get(row.vin);
      const status = car?.inventoryStatus?.toLowerCase();
      return !car || (status !== undefined && status !== "active");
    });
    const recent = missing
      .filter(
        (row) => row.shownAt && now.getTime() - row.shownAt.getTime() <= GONE_REPORTED_WITHIN_MS,
      )
      .slice(0, MOST_FOUND_ITEMS);
    const old = missing.filter(
      (row) => !row.shownAt || now.getTime() - row.shownAt.getTime() > GONE_REPORTED_WITHIN_MS,
    );
    const marked = [...recent, ...old].map((row) => row.id);
    if (marked.length > 0) {
      await tx.update(listings).set({ status: "gone" }).where(inArray(listings.id, marked));
    }
    return recent;
  }

  /**
   * Shown cars whose price is now lower than the price they were shown at by enough (rule 8).
   * Each drop is reported once: a car already reported as dropped since it was last shown is
   * not reported again until it has been shown at its new price.
   */
  private async priceDrops(
    tx: Tx,
    search: SearchRow,
    refreshed: readonly ListingRow[],
  ): Promise<ListingRow[]> {
    const dropped = refreshed.filter(
      (row) =>
        row.status === "shown" &&
        row.shownPrice !== null &&
        row.price !== null &&
        isPriceDrop(row.shownPrice, row.price, this.deps.settings),
    );
    const fresh: ListingRow[] = [];
    for (const row of dropped) {
      const [told] = await tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.customerId, search.customerId),
            eq(events.type, "search.found"),
            row.shownAt ? gt(events.receivedAt, row.shownAt) : undefined,
            sql`${events.payload} @> ${JSON.stringify({
              searchId: search.id,
              items: [{ listingId: row.id, kind: "price_drop" }],
            })}::jsonb`,
          ),
        )
        .limit(1);
      if (!told) {
        fresh.push(row);
      }
    }
    return fresh;
  }
}
