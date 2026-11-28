// The listings pass of housekeeping: it deletes the cars whose time is up (docs/listings.md,
// rule 4). Visor's licence allows keeping what the product needs and bars a market archive, so
// every stored car has an end. This works across customers, as the owner role, because finding
// what has run out cannot start from one customer; and the run role may not delete a row.

import { and, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { listings, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { ENDED_SEARCH_LIFE_MS, SHOWN_LIFE_MS } from "./store.js";

export class ListingSweep {
  constructor(private readonly deps: { db: Db; clock: Clock }) {}

  /** Brings each row's end in line with rule 4, then deletes the rows past it. */
  async run(): Promise<{ deleted: number }> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      // A run marks a car shown and may not move its end, so a car shown since the check last
      // saw it still has a considered car's seven days. It is given a shown car's 45 here.
      await tx
        .update(listings)
        .set({
          expiresAt: sql`${listings.lastSeenAt} + ${`${SHOWN_LIFE_MS / 1000} seconds`}::interval`,
        })
        .where(
          and(
            isNotNull(listings.shownAt),
            sql`${listings.expiresAt} < ${listings.lastSeenAt} + ${`${SHOWN_LIFE_MS / 1000} seconds`}::interval`,
          ),
        );
      // Every car of a search that has been ended goes 14 days after it was ended, whatever
      // its own end. A search a change replaced has ended too: the new search holds its own
      // rows.
      await tx
        .update(listings)
        .set({
          expiresAt: sql`${searches.endedAt} + ${`${ENDED_SEARCH_LIFE_MS / 1000} seconds`}::interval`,
        })
        .from(searches)
        .where(
          and(
            eq(searches.id, listings.searchId),
            eq(searches.customerId, listings.customerId),
            inArray(searches.status, ["ended", "replaced"]),
            isNotNull(searches.endedAt),
            sql`${listings.expiresAt} > ${searches.endedAt} + ${`${ENDED_SEARCH_LIFE_MS / 1000} seconds`}::interval`,
          ),
        );
      const deleted = await tx
        .delete(listings)
        .where(lte(listings.expiresAt, now))
        .returning({ id: listings.id });
      return { deleted: deleted.length };
    });
  }
}
