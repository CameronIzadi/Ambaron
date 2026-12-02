// The listings pass of housekeeping: it deletes the cars whose time is up (docs/listings.md,
// rule 4). Visor's licence allows keeping what the product needs and bars a market archive, so
// every stored car has an end. This works across customers, as the owner role, because finding
// what has run out cannot start from one customer; and the run role may not delete a row.

import { and, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { dealerThreads, passes, passPlanDealers, passPlans } from "../db/schema/pass.js";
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
      // A car a live Buying Pass is working on is kept while the pass is live, whatever its own end:
      // one a dealer of a plan not yet ended is to be, or was, emailed about, and one an open
      // dealer thread of a live pass names. Its first email, its follow-up and its closing note name
      // it from the row. Once the pass is no longer live, the ordinary rule applies from that day.
      // Live by the database's clock, its end not passed, whether or not housekeeping has ended the
      // pass's row yet.
      const deleted = await tx
        .delete(listings)
        .where(
          and(
            lte(listings.expiresAt, now),
            sql`not exists (select 1 from ${passPlanDealers} r
              join ${passPlans} p on p.id = r.plan_id and p.customer_id = r.customer_id
              join ${passes} s on s.id = p.pass_id and s.customer_id = p.customer_id
              where r.customer_id = ${listings.customerId} and r.listing_id = ${listings.id}
                and r.state in ('planned', 'asked') and p.state in ('waiting', 'released')
                and s.status = 'live' and s.ends_at > now())`,
            sql`not exists (select 1 from ${dealerThreads} t
              join ${passes} s on s.id = t.pass_id and s.customer_id = t.customer_id
              where t.customer_id = ${listings.customerId} and t.listing_id = ${listings.id}
                and t.status = 'open' and s.status = 'live' and s.ends_at > now())`,
          ),
        )
        .returning({ id: listings.id });
      return { deleted: deleted.length };
    });
  }
}
