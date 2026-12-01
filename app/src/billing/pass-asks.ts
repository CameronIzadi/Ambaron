// Who asked for the Buying Pass, and the waitlist by state (docs/pass.md, "Who asked, and the
// waitlist by state"). One row a buyer, of their latest ask: the search whose cars it was about,
// the state and ZIP code the pass is sold by, what came of it, and the reach's numbers and members
// when one was worked out. Read by state for "not_in_state", it is the waitlist. Owner-role code: a
// buyer's run may read its own row (row security) and write none. Nothing texts a buyer from this
// record.

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { type PassAskOutcome, passAsks, type ReachMember } from "../db/schema/pass.js";
import { events, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { stateOfZip } from "../estimate/estimator.js";
import type { SearchRow } from "../searches/fields.js";

/** What one reach found, as the wording and the record are written from (docs/pass.md). */
export interface ReachCounts {
  /**
   * Distinct Florida dealers with a car for sale matching the search, whatever the cap, with the
   * dealers looked at that are one store (one website) counted once.
   */
  dealersWithCar: number;
  /** True when the provider's answer was cut at its page limit: dealersWithCar is then a floor. */
  dealersWithCarFloor: boolean;
  /** Of those, the stores looked at, nearest first: at most PASS_REACH_DEALERS dealers. */
  dealersLooked: number;
  /** Of those looked at, the stores Ambaron can email: byAgreed and byPublished together. */
  reachable: number;
  /** By an address the dealer agreed to, once confirmed. */
  byAgreed: number;
  /** By a sales address the dealer publishes, or a listed internet-sales person's. */
  byPublished: number;
  /** Looked at, settled, and with no address Ambaron may write to. */
  notReachable: number;
  /** Looked at, and the store (any of its dealers) or its every address said no. */
  saidNo: number;
  /** Looked at, and not settled before the deadline: never counted as reachable. */
  notKnown: number;
}

/** What a reach's provider answer came to, before any dealer was looked at. */
export interface ReachFound {
  /** Distinct Florida dealers with a matching car for sale in the answer, as the provider names them. */
  dealersFound: number;
  /** True when the answer was cut at the provider's page limit. */
  floor: boolean;
}

/** A reach as it is stored with an ask, and counted again from. */
export interface StoredReach {
  counts: ReachCounts;
  members: ReachMember[];
  found: ReachFound;
  at: Date;
}

/**
 * One of the buyer's searches that has not ended or been replaced (active or paused): the one
 * named, when it is such a search of the buyer's; with none named, the most recent such search,
 * the same that passZipOf takes its ZIP code from. Undefined when there is none, or the one named
 * is not such a search of the buyer's. It chooses the cars a reach counts, and nothing else: who
 * may buy is decided by passZipOf. Works in the buyer's own scope, and as the owner.
 */
export async function passSearchOf(
  tx: Tx,
  customerId: string,
  searchId?: string | undefined,
): Promise<SearchRow | undefined> {
  const live = and(
    eq(searches.customerId, customerId),
    inArray(searches.status, ["active", "paused"]),
  );
  const [row] = await tx
    .select()
    .from(searches)
    .where(searchId ? and(live, eq(searches.id, searchId)) : live)
    .orderBy(desc(searches.createdAt), desc(searches.id))
    .limit(1);
  return row;
}

/** The order in which an event arrived (events.arrival). Throws when the event is not stored. */
export async function eventArrival(tx: Tx, eventId: string): Promise<number> {
  const [row] = await tx
    .select({ arrival: events.arrival })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!row) {
    throw new Error("the event of a pass ask is not stored");
  }
  return Number(row.arrival);
}

/** One ask, as recordPassAskIn writes it. */
export interface PassAskInput {
  customerId: string;
  /** The search whose cars the ask was about (its reach), or the buyer's latest when none was counted. */
  searchId: string;
  /** The ZIP code the pass is sold by (passZipOf): the state is read from it. */
  zip: string;
  outcome: PassAskOutcome;
  /** The event's key of the decision: a second try of the same event is not counted again. */
  key: string;
  /** The event's order (events.arrival): an older attempt never overwrites a newer ask. */
  arrival: number;
  at: Date;
  reach?: StoredReach | undefined;
}

/**
 * Records a buyer's ask inside an owner transaction the caller holds (under the buyer's lock, with
 * the event's claim renewed): one row a buyer, which holds the latest ask. A second try of the
 * same event (the same key) is not counted again, and an ask of an event that arrived before the
 * one stored changes nothing. The reach's numbers and members are kept only with an ask that
 * worked one out; with any other they are cleared, so the row never pairs one ask's outcome with
 * another's numbers. `reach.at` is when the reach was worked out, which a reach counted again from
 * what was stored keeps.
 */
export async function recordPassAskIn(tx: Tx, input: PassAskInput): Promise<void> {
  const reach = input.reach;
  const numbers = {
    reachAt: reach?.at ?? null,
    dealersWithCar: reach?.counts.dealersWithCar ?? null,
    dealersWithCarFloor: reach?.counts.dealersWithCarFloor ?? null,
    dealersFound: reach?.found.dealersFound ?? null,
    dealersLooked: reach?.counts.dealersLooked ?? null,
    reachable: reach?.counts.reachable ?? null,
    byAgreed: reach?.counts.byAgreed ?? null,
    byPublished: reach?.counts.byPublished ?? null,
    notReachable: reach?.counts.notReachable ?? null,
    saidNo: reach?.counts.saidNo ?? null,
    notKnown: reach?.counts.notKnown ?? null,
    reachMembers: reach?.members ?? null,
  };
  const latest = {
    searchId: input.searchId,
    // The state by the `zipcodes` package, as the estimate reads it; null when it is not known.
    state: stateOfZip(input.zip) ?? null,
    zip: input.zip,
    outcome: input.outcome,
    lastAskKey: input.key.slice(0, 200),
    lastAskArrival: input.arrival,
    lastAskedAt: input.at,
    ...numbers,
  };
  await tx
    .insert(passAsks)
    .values({ customerId: input.customerId, firstAskedAt: input.at, asks: 1, ...latest })
    .onConflictDoUpdate({
      target: passAsks.customerId,
      set: {
        ...latest,
        // The same event tried again is the same ask.
        asks: sql`${passAsks.asks} + case when ${passAsks.lastAskKey} = excluded.last_ask_key then 0 else 1 end`,
        lastAskedAt: sql`greatest(${passAsks.lastAskedAt}, excluded.last_asked_at)`,
      },
      // An attempt of an older event, finishing late, leaves the newer ask as it is.
      setWhere: sql`${passAsks.lastAskArrival} <= excluded.last_ask_arrival`,
    });
}

/** recordPassAskIn in a transaction of its own, as the owner: for tests and scripts. */
export async function recordPassAsk(db: Db, input: PassAskInput): Promise<void> {
  await systemRun(db, (tx) => recordPassAskIn(tx, input));
}

/**
 * The reach stored with the buyer's latest ask for this search, when it was worked out after
 * `since` and its members were kept: what a fresh ask counts again from. Undefined otherwise. As
 * the owner.
 */
export async function storedReach(
  db: Db,
  input: { customerId: string; searchId: string; since: Date },
): Promise<StoredReach | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select()
      .from(passAsks)
      .where(and(eq(passAsks.customerId, input.customerId), eq(passAsks.searchId, input.searchId)))
      .limit(1),
  );
  if (
    !row?.reachAt ||
    row.reachAt.getTime() < input.since.getTime() ||
    !Array.isArray(row.reachMembers) ||
    row.dealersFound === null
  ) {
    return undefined;
  }
  return {
    at: row.reachAt,
    members: row.reachMembers,
    found: { dealersFound: row.dealersFound, floor: row.dealersWithCarFloor === true },
    counts: {
      dealersWithCar: row.dealersWithCar ?? 0,
      dealersWithCarFloor: row.dealersWithCarFloor === true,
      dealersLooked: row.dealersLooked ?? 0,
      reachable: row.reachable ?? 0,
      byAgreed: row.byAgreed ?? 0,
      byPublished: row.byPublished ?? 0,
      notReachable: row.notReachable ?? 0,
      saidNo: row.saidNo ?? 0,
      notKnown: row.notKnown ?? 0,
    },
  };
}

/** What `npm run dealers -- counts` shows of the asks: counts only, no buyer, number or ZIP. */
export interface AskCounts {
  /** Buyers by the outcome of their latest ask, in a fixed order. */
  byOutcome: { outcome: PassAskOutcome; buyers: number }[];
  /** Buyers whose latest ask was outside Florida, by state ("unknown" when the ZIP was not known), most first. */
  waitlistByState: { state: string; buyers: number }[];
}

const OUTCOMES: readonly PassAskOutcome[] = [
  "offered",
  "too_few_dealers",
  "not_in_state",
  "not_on_sale",
];

export async function askCounts(db: Db): Promise<AskCounts> {
  return systemRun(db, async (tx) => {
    const outcomes = await tx
      .select({ outcome: passAsks.outcome, buyers: sql<number>`count(*)::int` })
      .from(passAsks)
      .groupBy(passAsks.outcome);
    const states = await tx
      .select({
        state: sql<string>`coalesce(${passAsks.state}, 'unknown')`,
        buyers: sql<number>`count(*)::int`,
      })
      .from(passAsks)
      .where(eq(passAsks.outcome, "not_in_state"))
      .groupBy(sql`coalesce(${passAsks.state}, 'unknown')`)
      .orderBy(sql`count(*) desc`, sql`coalesce(${passAsks.state}, 'unknown')`);
    return {
      byOutcome: OUTCOMES.map((outcome) => ({
        outcome,
        buyers: Number(outcomes.find((row) => row.outcome === outcome)?.buyers ?? 0),
      })),
      waitlistByState: states.map((row) => ({ state: row.state, buyers: Number(row.buyers) })),
    };
  });
}
