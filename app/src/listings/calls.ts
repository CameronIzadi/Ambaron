// What each call to the listings provider cost, as the provider reported it (docs/listings.md,
// rule 8). The desk writes a row here after every call and reads the day's total before the
// next one, so that spending is capped in code.
//
// This and the housekeeping sweep (sweep.ts) are the files in src/listings/ that use the owner
// role. listing_calls has no grant for the run role at all: a model has no use for what calls
// cost, and the cap must hold whichever buyer's run, or the scheduled check, made the call.

import { gte, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { listingCalls } from "../db/schema.js";
import { systemRun } from "../db/scope.js";

/**
 * "dealer_lookup" is a search of the provider's dealers or one dealer by its id; "understand" is
 * a sentence read into filters for the website's search form.
 */
export type ListingCallKind = "search" | "price_stats" | "dealer_lookup" | "understand";

/** One provider call, as the desk records it. */
export interface ListingCallEntry {
  /** The buyer whose run or search caused the call, or null when none did. */
  customerId: string | null;
  /** The stored search the call was for, or null. It must be a search of that buyer's. */
  searchId: string | null;
  kind: ListingCallKind;
  usageClass: string | null;
  costMicros: number;
  at: Date;
}

/** Where the desk keeps what calls cost. The database is the one used outside tests. */
export interface ListingCallLedger {
  record(entry: ListingCallEntry): Promise<void>;
  /** What every call since this moment cost, in millionths of a dollar. */
  spentSince(start: Date): Promise<number>;
}

export class ListingCalls implements ListingCallLedger {
  constructor(private readonly db: Db) {}

  async record(entry: ListingCallEntry): Promise<void> {
    await systemRun(this.db, (tx) =>
      tx.insert(listingCalls).values({
        customerId: entry.customerId,
        searchId: entry.searchId,
        kind: entry.kind,
        usageClass: entry.usageClass,
        costMicros: entry.costMicros,
        createdAt: entry.at,
      }),
    );
  }

  async spentSince(start: Date): Promise<number> {
    const [row] = await systemRun(this.db, (tx) =>
      tx
        .select({
          total: sql<string | number | null>`coalesce(sum(${listingCalls.costMicros}), 0)`,
        })
        .from(listingCalls)
        .where(gte(listingCalls.createdAt, start)),
    );
    // A sum comes back as text from some drivers, since it can outgrow a JavaScript number.
    const total = Number(row?.total ?? 0);
    return Number.isFinite(total) ? total : Number.POSITIVE_INFINITY;
  }
}
