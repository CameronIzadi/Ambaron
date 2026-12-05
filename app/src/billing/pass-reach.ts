// The reach shown before paying (docs/pass.md, "The reach shown before paying"): for one of the
// buyer's searches, how many Florida dealers have a matching car for sale, and how many of them
// Ambaron can email, by an address the dealer agreed to or one it publishes. Worked out by code, as
// the owner, for start_buying_pass (through ctx.passes), before any checkout is made.
//
// One listings query through the desk, for the search's own fields. Of its answer, only the car the
// reach keeps at each Florida dealer is stored (the cheapest, as a car of origin "reach", which no
// scheduled check counts as held or offers as news), as the listings licence allows. Then, for each
// dealer looked at, nearest first: on the list, or put on it after one lookup; its site read when it
// has not been read lately, once for every buyer; and its reach recorded for the buyer's search.
//
// No transaction or lock is held across a network call: each write is its own short owner
// transaction, taking the dealer's lock by the one order (src/dealers/locks.ts). A site is not read
// by two reaches at once (a claim on the dealer's row, with a token that owns it). One deadline
// covers the whole reach, from before the listings query: whatever has not settled then is
// abandoned, nothing is written for it after, and it is counted as not known, which is never
// reachable. What a reach looked at (its members) is kept by owner code with the buyer's ask, and
// a reach is counted from those members alone: here, again inside the fresh window, and in the
// transaction that records an offer (countMembers).

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { dealers, type ReachMember } from "../db/schema/pass.js";
import { listings } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { ensureDealer, storeSiteReading } from "../dealers/directory.js";
import { isFloridaDealerState } from "../dealers/florida.js";
import { lockDealerKeys } from "../dealers/locks.js";
import type { MailServers } from "../dealers/mail-servers.js";
import {
  type DealerRow,
  dealerById,
  dealerByRef,
  reachOfDealer,
  recordReach,
} from "../dealers/reach.js";
import type { DealerSiteReader } from "../dealers/site.js";
import { type ListingDesk, MOST_LISTINGS, websiteHost } from "../listings/desk.js";
import { storeListings } from "../listings/store.js";
import type { CleanListing } from "../listings/types.js";
import { isForSale } from "../searches/check.js";
import { fieldsOf, queryOf, type SearchRow } from "../searches/fields.js";
import { type ReachCounts, type ReachFound, storedReach } from "./pass-asks.js";

/** The settings a reach is worked out by (docs/pass.md, "Settings"). */
export interface ReachSettings {
  PASS_REACH_DEALERS: number;
  PASS_REACH_SECONDS: number;
  PASS_REACH_READS_AT_ONCE: number;
  PASS_REACH_FRESH_HOURS: number;
  DEALER_SITE_REREAD_DAYS: number;
}

/**
 * What a reach came to. "counted": the numbers, the members they were counted from, and when the
 * reach was worked out (a fresh one counted again keeps its first time). "failed": the listings
 * query failed, was refused by the daily cap or did not answer in time, or a count again did not
 * finish in time, so nothing is known and nothing is offered.
 */
export type ReachResult =
  | { kind: "counted"; counts: ReachCounts; members: ReachMember[]; found: ReachFound; at: Date }
  | { kind: "failed" };

export interface PassReachDeps {
  db: Db;
  /** The one caller of the listings provider. Left out, no reach can be worked out. */
  desk: ListingDesk | undefined;
  /** DEALER_SITE_READER's reader. Left out (off), no site is read: the reach rests on the list. */
  siteReader: DealerSiteReader | undefined;
  /** The one MX lookup of a published address's domain before it is stored (storeSiteReading). */
  mailServers: MailServers;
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

/** One dealer with a matching car: its provider's id, and the one car of it the reach keeps. */
interface DealerWithCar {
  provider: string;
  ref: string;
  car: CleanListing;
}

/**
 * The distinct Florida dealers among the cars for sale, each with its cheapest car (a car with no
 * price after every priced one; ties in the provider's order), nearest first (no distance last;
 * ties in the order the dealers first appear). Cars that are not for sale (the check's own rule),
 * with no dealer id, or at a dealer that is not in Florida (the rule outreach opens a thread by)
 * are left out.
 */
export function floridaDealersOf(cars: readonly CleanListing[]): DealerWithCar[] {
  const byDealer = new Map<string, { kept: DealerWithCar; first: number }>();
  for (const [at, car] of cars.entries()) {
    if (!car.dealerRef || !isForSale(car) || !isFloridaDealerState(car.dealerState)) {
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

/** What one store (the dealers of one website, or one dealer) comes to. */
type StoreOutcome = "agreed" | "published" | "not_reachable" | "said_no" | "not_known";

/**
 * The reach of a set of members, read now in the transaction given (as the owner, or under the
 * dealers' locks when an offer is being recorded): each settled member's reachOf asked again, so a
 * no given since counts; a member not settled stays not known. Members whose dealers share a
 * website's host are one store, counted once: a store any of whose dealers said no has said no;
 * otherwise it is reachable when any of its dealers is (by an agreed address first); otherwise not
 * known when any is not settled; otherwise not reachable. `dealersWithCar` is the dealers the
 * provider's answer named, less the dealers found here to be one store.
 */
export async function countMembers(
  tx: Tx,
  members: readonly ReachMember[],
  found: ReachFound,
): Promise<ReachCounts> {
  const stores = new Map<string, StoreOutcome[]>();
  let alone = 0;
  for (const member of members) {
    const dealer = member.dealerId ? await dealerById(tx, member.dealerId) : undefined;
    const host = dealer?.website ? websiteHost(dealer.website) : undefined;
    const key = host ? `host:${host}` : dealer ? `dealer:${dealer.id}` : `alone:${alone++}`;
    let outcome: StoreOutcome = "not_known";
    if (member.settled && dealer) {
      const reach = await reachOfDealer(tx, dealer);
      outcome =
        reach.kind === "agreed_address"
          ? "agreed"
          : reach.kind === "published_sales_address" || reach.kind === "internet_sales_person"
            ? "published"
            : reach.kind === "suppressed"
              ? "said_no"
              : "not_reachable";
    }
    stores.set(key, [...(stores.get(key) ?? []), outcome]);
  }
  const counts = {
    byAgreed: 0,
    byPublished: 0,
    notReachable: 0,
    saidNo: 0,
    notKnown: 0,
  };
  for (const outcomes of stores.values()) {
    if (outcomes.includes("said_no")) {
      counts.saidNo += 1;
    } else if (outcomes.includes("agreed")) {
      counts.byAgreed += 1;
    } else if (outcomes.includes("published")) {
      counts.byPublished += 1;
    } else if (outcomes.includes("not_known")) {
      counts.notKnown += 1;
    } else {
      counts.notReachable += 1;
    }
  }
  const looked = stores.size;
  const merged = members.length - looked;
  return {
    dealersWithCar: Math.max(looked, found.dealersFound - merged),
    dealersWithCarFloor: found.floor,
    dealersLooked: looked,
    reachable: counts.byAgreed + counts.byPublished,
    ...counts,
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
   * PASS_REACH_FRESH_HOURS ago is counted again from its stored members: no listings query, no
   * lookup and no site request, with each settled member's reach read again, so a no given since
   * counts. One deadline covers either, from the start.
   */
  async workOut(input: { customerId: string; search: SearchRow }): Promise<ReachResult> {
    const deadline = new AbortController();
    const done = new AbortController();
    void this.after(this.deps.settings.PASS_REACH_SECONDS * 1000, done.signal).then(() =>
      deadline.abort(),
    );
    try {
      return await this.within(input, deadline.signal);
    } finally {
      deadline.abort();
      done.abort();
    }
  }

  private async within(
    input: { customerId: string; search: SearchRow },
    deadline: AbortSignal,
  ): Promise<ReachResult> {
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
      const counted = await raced(
        systemRun(this.deps.db, (tx) => countMembers(tx, fresh.members, fresh.found)),
        deadline,
      );
      return counted === "late"
        ? { kind: "failed" }
        : {
            kind: "counted",
            counts: counted,
            members: fresh.members,
            found: fresh.found,
            at: fresh.at,
          };
    }
    return this.workOutAfresh(input, now, deadline);
  }

  private async workOutAfresh(
    input: { customerId: string; search: SearchRow },
    at: Date,
    deadline: AbortSignal,
  ): Promise<ReachResult> {
    const desk = this.deps.desk;
    if (!desk?.connected) {
      return { kind: "failed" };
    }
    const caller = { customerId: input.customerId, searchId: input.search.id };
    let answer: { listings: CleanListing[]; total: number };
    try {
      const asked = await raced(
        desk.search(
          queryOf(fieldsOf(input.search), at, { limit: MOST_LISTINGS, sort: "distance" }),
          caller,
        ),
        deadline,
      );
      if (asked === "late") {
        return { kind: "failed" };
      }
      answer = asked;
    } catch {
      // A failed query, or the day's cap: nothing is known, and nothing is offered on it.
      return { kind: "failed" };
    }
    // Cut at the provider's page: more cars matched than came back, so the dealers found are a floor.
    const cut = answer.total > answer.listings.length || answer.listings.length >= MOST_LISTINGS;
    const withCar = floridaDealersOf(answer.listings);
    const looked = withCar.slice(0, this.deps.settings.PASS_REACH_DEALERS);
    const carIds = await this.storeKeptCars(input, looked, at, deadline);

    const members: ReachMember[] = looked.map((dealer) => ({
      providerRef: dealer.ref,
      dealerId: null,
      listingId: carIds.get(dealer.car.vin) ?? null,
      settled: false,
    }));
    let next = 0;
    const worker = async () => {
      while (next < looked.length && !deadline.aborted) {
        const index = next;
        next += 1;
        const dealer = looked[index];
        const member = members[index];
        if (!dealer || !member) {
          continue;
        }
        await this.settleDealer(input, dealer, member, deadline).catch(() => undefined);
      }
    };
    const workers = Array.from(
      { length: Math.min(this.deps.settings.PASS_REACH_READS_AT_ONCE, looked.length) },
      worker,
    );
    await raced(Promise.all(workers), deadline);
    // From here the members are as they stand: a dealer that had not settled is not known.
    const final = members.map((member) => ({ ...member }));
    const found: ReachFound = { dealersFound: withCar.length, floor: cut };
    const counts = await raced(
      systemRun(this.deps.db, (tx) => countMembers(tx, final, found)),
      // The count reads only stored rows: it is given its own short bound, not the spent deadline.
      boundOf(5_000),
    );
    if (counts === "late") {
      return { kind: "failed" };
    }
    return { kind: "counted", at, counts, members: final, found };
  }

  /**
   * Stores the car the reach keeps at each dealer looked at, as a car of origin "reach" of the
   * buyer's search, considered, with a considered car's expiry (docs/listings.md, rule 4), and
   * answers the stored ids by VIN. A car the search already holds is left exactly as it is (its
   * expiry included), and its row is named. Nothing is stored once the deadline has passed.
   */
  private async storeKeptCars(
    input: { customerId: string; search: SearchRow },
    looked: readonly DealerWithCar[],
    at: Date,
    deadline: AbortSignal,
  ): Promise<Map<string, string>> {
    const cars = looked.map((dealer) => dealer.car);
    if (cars.length === 0 || deadline.aborted) {
      return new Map();
    }
    return systemRun(this.deps.db, async (tx) => {
      if (deadline.aborted) {
        return new Map<string, string>();
      }
      await storeListings(tx, input.customerId, input.search.id, cars, at, "reach");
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

  /**
   * One dealer looked at: put on the list when it is not, its site read when due, its reach
   * recorded for the buyer's search. The member is marked settled only when all of that is done
   * before the deadline; nothing is written once the deadline has passed.
   */
  private async settleDealer(
    input: { customerId: string; search: SearchRow },
    found: DealerWithCar,
    member: ReachMember,
    deadline: AbortSignal,
  ): Promise<void> {
    let dealer = await systemRun(this.deps.db, (tx) => dealerByRef(tx, found.provider, found.ref));
    if (!dealer) {
      const desk = this.deps.desk;
      if (!desk) {
        return;
      }
      // One lookup, its cost counted against the buyer; a failure or the day's cap leaves the
      // dealer not known, and so does an answer that comes after the deadline.
      const looked = await raced(
        desk.dealer(found.ref, { customerId: input.customerId, searchId: input.search.id }),
        deadline,
      ).catch(() => undefined);
      if (!looked || looked === "late" || deadline.aborted) {
        return;
      }
      const stored = await ensureDealer(this.deps.db, {
        provider: looked.provider,
        providerRef: looked.ref,
        name: looked.name,
        website: looked.website,
      });
      dealer = await systemRun(this.deps.db, (tx) => dealerById(tx, stored.id));
      if (!dealer) {
        return;
      }
    }
    member.dealerId = dealer.id;
    const read = await this.readSiteIfDue(dealer, deadline);
    if (read === "not_known" || deadline.aborted) {
      return;
    }
    const id = dealer.id;
    const recorded = await systemRun(this.deps.db, async (tx) => {
      // Read again: the reading just stored, or a no given meanwhile, is what counts; and checked
      // against the deadline at the moment of writing.
      const current = await dealerById(tx, id);
      if (!current || deadline.aborted) {
        return false;
      }
      await recordReach(tx, {
        customerId: input.customerId,
        key: { searchId: input.search.id },
        dealer: current,
        listingId: member.listingId,
        reach: await reachOfDealer(tx, current),
        at: this.deps.clock.now(),
      });
      return true;
    });
    if (recorded && !deadline.aborted) {
      member.settled = true;
    }
  }

  /**
   * Reads the dealer's site and stores the reading, when it is due: a reader is configured, the
   * dealer has a website and no agreed address, and its last reading (a refusal counts) is older
   * than DEALER_SITE_REREAD_DAYS. The reading is first claimed on the dealer's row with a token of
   * this reach's, so no two reaches read one site at once; the reading is stored, and the claim let
   * go, only while the claim is still this token's (storeSiteReading's `claim`). A reach that finds
   * another's claim leaves the dealer not known. "done" when the reach may go on with what is
   * stored.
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
    const token = randomUUID();
    const claim = await systemRun(this.deps.db, async (tx) => {
      await lockDealerKeys(tx, { dealerIds: [dealer.id] });
      const [claimed] = await tx
        .update(dealers)
        .set({
          siteClaimedUntil: sql`now() + make_interval(secs => ${lease}::int)`,
          siteClaimToken: token,
        })
        .where(
          and(
            eq(dealers.id, dealer.id),
            sql`(${dealers.siteClaimedUntil} is null or ${dealers.siteClaimedUntil} < now())`,
            sql`(${dealers.siteReadAt} is null or ${dealers.siteReadAt} < now() - make_interval(days => ${days}::int))`,
          ),
        )
        .returning({ website: dealers.website });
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
    const website = claim.website;
    try {
      const reading = await raced(reader.read({ website }, { signal: deadline }), deadline);
      if (reading === "late" || deadline.aborted) {
        // Given up: the reading is not a reading of the site, so nothing of it is stored.
        return "not_known";
      }
      const stored = await storeSiteReading(this.deps.db, dealer.id, reading, {
        mailServers: this.deps.mailServers,
        claim: { token, website, live: () => !deadline.aborted },
      });
      return stored ? "done" : "not_known";
    } finally {
      await releaseClaim(this.deps.db, dealer.id, token).catch(() => {
        // Left to lapse by itself.
      });
    }
  }
}

/** Lets go of a claim on reading a dealer's site, only while it is still this token's. */
export async function releaseClaim(db: Db, dealerId: string, token: string): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockDealerKeys(tx, { dealerIds: [dealerId] });
    const released = await tx
      .update(dealers)
      .set({ siteClaimedUntil: null, siteClaimToken: null })
      .where(and(eq(dealers.id, dealerId), eq(dealers.siteClaimToken, token)))
      .returning({ id: dealers.id });
    return released.length > 0;
  });
}

/** A signal that aborts after `ms` of real time. */
function boundOf(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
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
