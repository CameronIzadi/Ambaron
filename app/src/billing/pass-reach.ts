// The reach shown before paying (docs/pass.md, "The reach shown before paying"): for one of the
// buyer's searches, how many Florida dealers have a matching car, and how many of them Ambaron can
// email, by an address the dealer agreed to or one it publishes. Worked out by code, as the owner,
// for start_buying_pass (through ctx.passes), before any checkout is made.
//
// One listings query through the desk, for the search's own fields. Of its answer, only the car
// the reach keeps at each Florida dealer is stored (the cheapest, as a considered car with its
// expiry), as the listings licence allows. Then, for each dealer looked at, nearest first: on the
// list, or put on it after one lookup; its site read when it has not been read lately, once for
// every buyer; how reachOf answers; and that answer recorded for the buyer's search.
//
// No transaction or lock is held across a network call: each write is its own short owner
// transaction, taking the dealer's lock by the one order (src/dealers/locks.ts). A site is not read
// by two reaches at once (a lease on the dealer's row). One deadline covers the whole reach: what
// has not settled then is aborted and counted as not known, and not known is never reachable.

import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { dealers, passDealers } from "../db/schema/pass.js";
import { listings } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { ensureDealer, storeSiteReading } from "../dealers/directory.js";
import { lockDealerKeys } from "../dealers/locks.js";
import {
  type DealerRow,
  dealerById,
  dealerByRef,
  type Reach,
  reachOfDealer,
  recordReach,
} from "../dealers/reach.js";
import type { DealerSiteReader } from "../dealers/site.js";
import { type ListingDesk, MOST_LISTINGS } from "../listings/desk.js";
import { storeListings } from "../listings/store.js";
import type { CleanListing } from "../listings/types.js";
import { fieldsOf, queryOf, type SearchRow } from "../searches/fields.js";
import { type ReachCounts, storedReach } from "./pass-asks.js";

/** The settings a reach is worked out by (docs/pass.md, "Settings"). */
export interface ReachSettings {
  PASS_REACH_DEALERS: number;
  PASS_REACH_SECONDS: number;
  PASS_REACH_READS_AT_ONCE: number;
  PASS_REACH_FRESH_HOURS: number;
  DEALER_SITE_REREAD_DAYS: number;
}

/**
 * What a reach came to. "counted": the numbers, and when the reach was worked out (a fresh one
 * counted again keeps its first time). "failed": the listings query failed or was refused by the
 * daily cap, so nothing is known and nothing is offered.
 */
export type ReachResult = { kind: "counted"; counts: ReachCounts; at: Date } | { kind: "failed" };

export interface PassReachDeps {
  db: Db;
  /** The one caller of the listings provider. Left out, no reach can be worked out. */
  desk: ListingDesk | undefined;
  /** DEALER_SITE_READER's reader. Left out (off), no site is read: the reach rests on the list. */
  siteReader: DealerSiteReader | undefined;
  clock: Clock;
  settings: ReachSettings;
  /**
   * Resolves once `ms` have passed, and never once `cancel` has aborted. The reach's deadline:
   * tests pass a clock of their own.
   */
  after?: (ms: number, cancel: AbortSignal) => Promise<void>;
}

/** How long a reach's claim on reading a dealer's site lasts beyond the reach's own deadline. */
const CLAIM_MARGIN_SECONDS = 60;

/** The dealer of a car, as the provider writes Florida: "FL" or "Florida", in any case. */
export function inFlorida(dealerState: string | null): boolean {
  const state = (dealerState ?? "").trim().toLowerCase();
  return state === "fl" || state === "florida";
}

/** One dealer with a matching car: its provider's id, and the one car of it the reach keeps. */
interface DealerWithCar {
  provider: string;
  ref: string;
  car: CleanListing;
}

/**
 * The distinct Florida dealers among the cars, each with its cheapest car (a car with no price
 * after every priced one; ties in the provider's order), nearest first (no distance last; ties in
 * the order the dealers first appear). Cars with no dealer id, no dealer state or a dealer outside
 * Florida are left out.
 */
export function floridaDealersOf(cars: readonly CleanListing[]): DealerWithCar[] {
  const byDealer = new Map<string, { kept: DealerWithCar; first: number }>();
  for (const [at, car] of cars.entries()) {
    if (!car.dealerRef || !inFlorida(car.dealerState)) {
      continue;
    }
    const key = `${car.provider}\u0000${car.dealerRef}`;
    const seen = byDealer.get(key);
    if (!seen) {
      byDealer.set(key, { kept: { provider: car.provider, ref: car.dealerRef, car }, first: at });
      continue;
    }
    if (priceOrder(car.price) < priceOrder(seen.kept.car.price)) {
      seen.kept = { ...seen.kept, car };
    }
  }
  return [...byDealer.values()]
    .sort(
      (a, b) =>
        distanceOrder(a.kept.car.distanceMiles) - distanceOrder(b.kept.car.distanceMiles) ||
        a.first - b.first,
    )
    .map((entry) => entry.kept);
}

const priceOrder = (price: number | null) =>
  price === null || price <= 0 ? Number.POSITIVE_INFINITY : price;
const distanceOrder = (miles: number | null) => (miles === null ? Number.POSITIVE_INFINITY : miles);

/** What one dealer looked at came to. */
type Settled = "agreed" | "published" | "not_reachable" | "said_no" | "not_known";

function settledOf(reach: Reach): Settled {
  switch (reach.kind) {
    case "agreed_address":
      return "agreed";
    case "published_sales_address":
    case "internet_sales_person":
      return "published";
    case "suppressed":
      return "said_no";
    default:
      return "not_reachable";
  }
}

function countsOf(
  dealersWithCar: number,
  settled: readonly (Settled | undefined)[],
  extraNotKnown = 0,
): ReachCounts {
  const count = (kind: Settled) => settled.filter((one) => (one ?? "not_known") === kind).length;
  const byAgreed = count("agreed");
  const byPublished = count("published");
  return {
    dealersWithCar,
    dealersLooked: settled.length + extraNotKnown,
    reachable: byAgreed + byPublished,
    byAgreed,
    byPublished,
    notReachable: count("not_reachable"),
    saidNo: count("said_no"),
    notKnown: count("not_known") + extraNotKnown,
  };
}

export class PassReach {
  private readonly after: (ms: number, cancel: AbortSignal) => Promise<void>;

  constructor(private readonly deps: PassReachDeps) {
    this.after =
      deps.after ??
      ((ms, cancel) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
          cancel.addEventListener("abort", () => clearTimeout(timer), { once: true });
        }));
  }

  /**
   * The reach for one of the buyer's searches. A reach for the same search worked out less than
   * PASS_REACH_FRESH_HOURS ago is counted again from what was stored: no listings query, no lookup
   * and no site request, with each recorded dealer's reach read again, so a no given since counts.
   */
  async workOut(input: { customerId: string; search: SearchRow }): Promise<ReachResult> {
    const now = this.deps.clock.now();
    const fresh =
      this.deps.settings.PASS_REACH_FRESH_HOURS > 0
        ? await storedReach(this.deps.db, {
            customerId: input.customerId,
            searchId: input.search.id,
            since: new Date(now.getTime() - this.deps.settings.PASS_REACH_FRESH_HOURS * 3_600_000),
          })
        : undefined;
    if (fresh) {
      return this.countAgain(input, fresh);
    }
    return this.workOutAfresh(input, now);
  }

  private async countAgain(
    input: { customerId: string; search: SearchRow },
    stored: { counts: ReachCounts; at: Date },
  ): Promise<ReachResult> {
    const now = this.deps.clock.now();
    const recorded = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ dealerId: passDealers.dealerId, listingId: passDealers.listingId })
        .from(passDealers)
        .where(
          and(
            eq(passDealers.customerId, input.customerId),
            eq(passDealers.searchId, input.search.id),
            sql`${passDealers.passId} is null`,
            gte(passDealers.lookedAt, stored.at),
          ),
        ),
    );
    const settled: Settled[] = [];
    for (const row of recorded) {
      const outcome = await systemRun(this.deps.db, async (tx) => {
        const dealer = await dealerById(tx, row.dealerId);
        if (!dealer) {
          return "not_known" as const;
        }
        const reach = await reachOfDealer(tx, dealer);
        await recordReach(tx, {
          customerId: input.customerId,
          key: { searchId: input.search.id },
          dealer,
          listingId: row.listingId,
          reach,
          at: now,
        });
        return settledOf(reach);
      });
      settled.push(outcome);
    }
    // The dealers not known last time stay not known; a dealer whose reach was recorded just as
    // the deadline fell is counted once, from its row.
    const stillNotKnown = Math.max(
      0,
      Math.min(stored.counts.notKnown, stored.counts.dealersLooked - settled.length),
    );
    const counts = countsOf(stored.counts.dealersWithCar, settled, stillNotKnown);
    return {
      kind: "counted",
      at: stored.at,
      counts: {
        ...counts,
        dealersWithCar: Math.max(stored.counts.dealersWithCar, counts.dealersLooked),
      },
    };
  }

  private async workOutAfresh(
    input: { customerId: string; search: SearchRow },
    at: Date,
  ): Promise<ReachResult> {
    const desk = this.deps.desk;
    if (!desk?.connected) {
      return { kind: "failed" };
    }
    const caller = { customerId: input.customerId, searchId: input.search.id };
    let found: CleanListing[];
    try {
      found = (
        await desk.search(
          queryOf(fieldsOf(input.search), at, { limit: MOST_LISTINGS, sort: "distance" }),
          caller,
        )
      ).listings;
    } catch {
      // A failed query, or the day's cap: nothing is known, and nothing is offered on it.
      return { kind: "failed" };
    }
    const withCar = floridaDealersOf(found);
    const looked = withCar.slice(0, this.deps.settings.PASS_REACH_DEALERS);
    const carIds = await this.storeKeptCars(input, looked, at);

    // One deadline for everything after the query. `done` lets go of the timer once all settle.
    const deadline = new AbortController();
    const done = new AbortController();
    const late = this.after(this.deps.settings.PASS_REACH_SECONDS * 1000, done.signal).then(() =>
      deadline.abort(),
    );
    const settled: (Settled | undefined)[] = looked.map(() => undefined);
    let next = 0;
    const worker = async () => {
      while (next < looked.length && !deadline.signal.aborted) {
        const index = next;
        next += 1;
        const dealer = looked[index];
        if (!dealer) {
          continue;
        }
        settled[index] = await this.settleDealer(
          input,
          dealer,
          carIds.get(dealer.car.vin) ?? null,
          deadline.signal,
        ).catch(() => "not_known" as const);
      }
    };
    const workers = Array.from(
      { length: Math.min(this.deps.settings.PASS_REACH_READS_AT_ONCE, looked.length) },
      worker,
    );
    await Promise.race([Promise.all(workers), late]);
    // Whatever has not settled now is not known: its reading is aborted and not stored.
    deadline.abort();
    done.abort();
    const final = settled.map((one) => one ?? ("not_known" as const));
    return { kind: "counted", at, counts: countsOf(withCar.length, final) };
  }

  /**
   * Stores the car the reach keeps at each dealer looked at, as a considered car of the buyer's
   * search with its expiry (docs/listings.md, rule 4), and answers the stored ids by VIN. A car the
   * search already holds is left as it is, and its row is named.
   */
  private async storeKeptCars(
    input: { customerId: string; search: SearchRow },
    looked: readonly DealerWithCar[],
    at: Date,
  ): Promise<Map<string, string>> {
    const cars = looked.map((dealer) => dealer.car);
    if (cars.length === 0) {
      return new Map();
    }
    return systemRun(this.deps.db, async (tx) => {
      await storeListings(tx, input.customerId, input.search.id, cars, at, "saved");
      const rows = await tx
        .select({ id: listings.id, vin: listings.vin })
        .from(listings)
        .where(
          and(
            eq(listings.searchId, input.search.id),
            inArray(
              listings.vin,
              cars.map((car) => car.vin),
            ),
          ),
        );
      return new Map(rows.map((row) => [row.vin, row.id]));
    });
  }

  /** One dealer looked at, to what it comes to. Every write checks the deadline first. */
  private async settleDealer(
    input: { customerId: string; search: SearchRow },
    found: DealerWithCar,
    listingId: string | null,
    deadline: AbortSignal,
  ): Promise<Settled> {
    let dealer = await systemRun(this.deps.db, (tx) => dealerByRef(tx, found.provider, found.ref));
    if (!dealer) {
      const desk = this.deps.desk;
      if (!desk) {
        return "not_known";
      }
      // One lookup, its cost counted against the buyer; a failure or the day's cap leaves the
      // dealer not known, and so does an answer that comes after the deadline.
      const looked = await raced(
        desk.dealer(found.ref, { customerId: input.customerId, searchId: input.search.id }),
        deadline,
      ).catch(() => undefined);
      if (!looked || looked === "late" || deadline.aborted) {
        return "not_known";
      }
      const stored = await ensureDealer(this.deps.db, {
        provider: looked.provider,
        providerRef: looked.ref,
        name: looked.name,
        website: looked.website,
      });
      dealer = await systemRun(this.deps.db, (tx) => dealerById(tx, stored.id));
      if (!dealer) {
        return "not_known";
      }
    }
    const read = await this.readSiteIfDue(dealer, deadline);
    if (read === "not_known" || deadline.aborted) {
      return "not_known";
    }
    const id = dealer.id;
    return systemRun(this.deps.db, async (tx) => {
      // Read again: the reading just stored, or a no given meanwhile, is what counts.
      const current = await dealerById(tx, id);
      if (!current || deadline.aborted) {
        return "not_known" as const;
      }
      const reach = await reachOfDealer(tx, current);
      await recordReach(tx, {
        customerId: input.customerId,
        key: { searchId: input.search.id },
        dealer: current,
        listingId,
        reach,
        at: this.deps.clock.now(),
      });
      return settledOf(reach);
    });
  }

  /**
   * Reads the dealer's site and stores the reading, when it is due: a reader is configured, the
   * dealer has a website and no agreed address, and its last reading (a refusal counts) is older
   * than DEALER_SITE_REREAD_DAYS. The reading is first claimed on the dealer's row, so no two
   * reaches read one site at once: a reach that finds another's claim leaves the dealer not known.
   * "done" when the reach may go on with what is stored.
   */
  private async readSiteIfDue(
    dealer: DealerRow,
    deadline: AbortSignal,
  ): Promise<"done" | "not_known"> {
    const reader = this.deps.siteReader;
    if (!reader || !dealer.website || dealer.agreedAddress) {
      return "done";
    }
    const days = this.deps.settings.DEALER_SITE_REREAD_DAYS;
    const lease = this.deps.settings.PASS_REACH_SECONDS + CLAIM_MARGIN_SECONDS;
    const claim = await systemRun(this.deps.db, async (tx) => {
      await lockDealerKeys(tx, { dealerIds: [dealer.id] });
      const [claimed] = await tx
        .update(dealers)
        .set({ siteClaimedUntil: sql`now() + make_interval(secs => ${lease}::int)` })
        .where(
          and(
            eq(dealers.id, dealer.id),
            sql`(${dealers.siteClaimedUntil} is null or ${dealers.siteClaimedUntil} < now())`,
            sql`(${dealers.siteReadAt} is null or ${dealers.siteReadAt} < now() - make_interval(days => ${days}::int))`,
          ),
        )
        .returning({ id: dealers.id, website: dealers.website });
      if (claimed) {
        return { kind: "claimed" as const, website: claimed.website };
      }
      // Not claimed: read lately (nothing to do), or another reach is reading it now.
      const [row] = await tx
        .select({
          fresh: sql<boolean>`${dealers.siteReadAt} is not null and ${dealers.siteReadAt} >= now() - make_interval(days => ${days}::int)`,
        })
        .from(dealers)
        .where(eq(dealers.id, dealer.id));
      return { kind: row?.fresh ? ("fresh" as const) : ("taken" as const) };
    });
    if (claim.kind === "fresh") {
      return "done";
    }
    if (claim.kind === "taken" || !claim.website) {
      return "not_known";
    }
    try {
      const reading = await raced(
        reader.read({ website: claim.website }, { signal: deadline }),
        deadline,
      );
      if (reading === "late" || deadline.aborted) {
        // Given up: the reading is not a reading of the site, so nothing of it is stored.
        return "not_known";
      }
      await storeSiteReading(this.deps.db, dealer.id, reading);
      return "done";
    } finally {
      await systemRun(this.deps.db, async (tx) => {
        await lockDealerKeys(tx, { dealerIds: [dealer.id] });
        await tx.update(dealers).set({ siteClaimedUntil: null }).where(eq(dealers.id, dealer.id));
      }).catch(() => {
        // Left to lapse by itself.
      });
    }
  }
}

/** The work's answer, or "late" once the deadline has aborted, whichever comes first. */
function raced<T>(work: Promise<T>, deadline: AbortSignal): Promise<T | "late"> {
  if (deadline.aborted) {
    work.catch(() => {});
    return Promise.resolve("late");
  }
  return new Promise<T | "late">((resolve, reject) => {
    const onAbort = () => resolve("late");
    deadline.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        deadline.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        deadline.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
