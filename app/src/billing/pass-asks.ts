// Who asked for the Buying Pass, and the waitlist by state (docs/pass.md, "Who asked, and the
// waitlist by state"). One row a buyer, of their latest ask: the search it was about, that search's
// state and ZIP code, what came of it, and the reach's numbers when one was worked out. Read by
// state for "not_in_state", it is the waitlist. Owner-role code: a buyer's run may read its own row
// (row security) and write none. Nothing texts a buyer from this record.

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { type PassAskOutcome, passAsks } from "../db/schema/pass.js";
import { searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { stateOfZip } from "../estimate/estimator.js";
import type { SearchRow } from "../searches/fields.js";

/** What one reach found, as the wording and the record are written from (docs/pass.md). */
export interface ReachCounts {
  /** Distinct Florida dealers with a car matching the search: the true count, whatever the cap. */
  dealersWithCar: number;
  /** Of those, the dealers looked at, nearest first: at most PASS_REACH_DEALERS. */
  dealersLooked: number;
  /** Of those looked at, the dealers Ambaron can email: byAgreed and byPublished together. */
  reachable: number;
  /** By an address the dealer agreed to, once confirmed. */
  byAgreed: number;
  /** By a sales address the dealer publishes, or a listed internet-sales person's. */
  byPublished: number;
  /** Looked at, and with no address Ambaron may write to. */
  notReachable: number;
  /** Looked at, and the dealer or its every address said no. */
  saidNo: number;
  /** Looked at, and not settled: never counted as reachable, so the number shown is a floor. */
  notKnown: number;
}

/**
 * The search a pass is asked about: the one named, when it is the buyer's own and has not ended or
 * been replaced (active or paused); with none named, the one passZipOf chooses, the most recent
 * such search. Undefined when there is none, or the one named is not such a search of the buyer's.
 * Works in the buyer's own scope, and as the owner.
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

/**
 * Records a buyer's ask, as the owner: one row a buyer, which holds the latest ask. A second try
 * of the same event (the same key) is not counted again. The reach's numbers are kept only with an
 * ask that worked one out; with any other they are cleared, so the row never pairs one ask's
 * outcome with another's numbers. `reachAt` is when the reach was worked out, which a reach
 * counted again from what was stored keeps.
 */
export async function recordPassAsk(
  db: Db,
  input: {
    customerId: string;
    search: { id: string; postalCode: string };
    outcome: PassAskOutcome;
    key: string;
    at: Date;
    reach?: { counts: ReachCounts; at: Date } | undefined;
  },
): Promise<void> {
  const reach = input.reach;
  const numbers = {
    reachAt: reach?.at ?? null,
    dealersWithCar: reach?.counts.dealersWithCar ?? null,
    dealersLooked: reach?.counts.dealersLooked ?? null,
    reachable: reach?.counts.reachable ?? null,
    byAgreed: reach?.counts.byAgreed ?? null,
    byPublished: reach?.counts.byPublished ?? null,
    notReachable: reach?.counts.notReachable ?? null,
    saidNo: reach?.counts.saidNo ?? null,
    notKnown: reach?.counts.notKnown ?? null,
  };
  const latest = {
    searchId: input.search.id,
    // The state by the `zipcodes` package, as the estimate reads it; null when it is not known.
    state: stateOfZip(input.search.postalCode) ?? null,
    zip: input.search.postalCode,
    outcome: input.outcome,
    lastAskKey: input.key.slice(0, 200),
    lastAskedAt: input.at,
    ...numbers,
  };
  await systemRun(db, (tx) =>
    tx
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
      }),
  );
}

/**
 * The reach stored with the buyer's latest ask for this search, when it was worked out after
 * `since`: what a fresh ask counts again from. Undefined otherwise. As the owner.
 */
export async function storedReach(
  db: Db,
  input: { customerId: string; searchId: string; since: Date },
): Promise<{ counts: ReachCounts; at: Date } | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select()
      .from(passAsks)
      .where(and(eq(passAsks.customerId, input.customerId), eq(passAsks.searchId, input.searchId)))
      .limit(1),
  );
  if (!row?.reachAt || row.reachAt.getTime() < input.since.getTime()) {
    return undefined;
  }
  return {
    at: row.reachAt,
    counts: {
      dealersWithCar: row.dealersWithCar ?? 0,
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
