// What is read and written in the database for a buyer's searches (docs/searches.md). Every
// function takes the transaction it runs in, and says which role it needs. In the buyer's
// scope row security shows one customer's rows only, and the run role may insert a search and
// change only its status, when it ended and which text read it back. The trigger
// searches_read_back_first (drizzle/0002_search_read_back.sql) lets a run make a search active
// only once that text is recorded as sent.

import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { actions, customers, type Plan, type SearchStatus, searches } from "../db/schema.js";
import type { SearchRow } from "./fields.js";

/** The statuses of a search that can still change. */
export const LIVE_STATUSES: readonly SearchStatus[] = ["pending", "active", "paused"];

/** The buyer's plan, in their scope. Anything unreadable is the free plan. */
export async function planOf(tx: Tx): Promise<Plan> {
  const [customer] = await tx.select({ plan: customers.plan }).from(customers).limit(1);
  return customer?.plan === "plus" ? "plus" : "free";
}

/** One of the buyer's searches by id, or undefined. In the buyer's scope. */
export async function loadSearch(tx: Tx, id: string): Promise<SearchRow | undefined> {
  const [row] = await tx.select().from(searches).where(eq(searches.id, id)).limit(1);
  return row;
}

/** The buyer's searches, newest first. In the buyer's scope. */
export async function buyerSearches(
  tx: Tx,
  statuses: readonly SearchStatus[] = LIVE_STATUSES,
  limit = 20,
): Promise<SearchRow[]> {
  return tx
    .select()
    .from(searches)
    .where(inArray(searches.status, [...statuses]))
    .orderBy(desc(searches.createdAt), desc(searches.id))
    .limit(limit);
}

/**
 * The statuses of a read-back text that is still on its way, or went out a moment ago (the
 * step that records it as sent also makes its search active). A pending search whose
 * read-back is anything else, failed, unknown or missing, is dead: it can never become active
 * (activateReadBack, the trigger searches_read_back_first). placesTaken and searchesForModel
 * both read this, so the plan's limit and what the model is shown agree on which are dead.
 */
const READ_BACK_ON_ITS_WAY: readonly string[] = ["approved", "sending", "sent"];

/** Whether a search with this status and read-back status can still be, or become, active. */
function notDead(status: SearchStatus, readBack: string | null): boolean {
  return status !== "pending" || (readBack !== null && READ_BACK_ON_ITS_WAY.includes(readBack));
}

/**
 * How many of the buyer's searches take a place under their plan's limit: the active ones,
 * and the pending ones whose read-back is still on its way, which become active when it is
 * sent. A pending search whose read-back failed or could not be confirmed never becomes
 * active, so it takes no place. `leavingOut` is a search a change is about to replace.
 * In the buyer's scope.
 */
export async function placesTaken(tx: Tx, leavingOut?: string): Promise<number> {
  const rows = await tx
    .select({ id: searches.id, status: searches.status, readBack: actions.status })
    .from(searches)
    .leftJoin(actions, eq(actions.id, searches.readBackActionId))
    .where(
      and(
        inArray(searches.status, ["active", "pending"]),
        leavingOut ? ne(searches.id, leavingOut) : undefined,
      ),
    );
  return rows.filter((row) => notDead(row.status, row.readBack)).length;
}

/**
 * The buyer's searches as the model is shown them (buyer_searches in the state note), newest
 * first: the active and paused ones, and a pending one only while its read-back is on its way.
 * A dead search is left out. Shown as "pending", the model took one for a search that was
 * still coming and told the buyer so instead of saving it again (2026-11-29). In the buyer's
 * scope.
 */
export async function searchesForModel(tx: Tx, limit = 20): Promise<SearchRow[]> {
  const rows = await tx
    .select({ search: searches, readBack: actions.status })
    .from(searches)
    .leftJoin(actions, eq(actions.id, searches.readBackActionId))
    .where(inArray(searches.status, [...LIVE_STATUSES]))
    .orderBy(desc(searches.createdAt), desc(searches.id));
  return rows
    .filter((row) => notDead(row.search.status, row.readBack))
    .slice(0, limit)
    .map((row) => row.search);
}

/**
 * Called in the step that records a read-back as sent: only now has the buyer seen what the
 * search is, so only now does it count (rule 2). A change makes the search it replaces
 * `replaced` in the same step. A search ended in the meantime stays ended. Run role or owner.
 */
export async function activateReadBack(
  tx: Tx,
  actionId: string,
  readBack: { search: string; replaces?: string | undefined },
  now: Date,
): Promise<void> {
  const [activated] = await tx
    .update(searches)
    .set({ status: "active" })
    .where(
      and(
        eq(searches.id, readBack.search),
        eq(searches.status, "pending"),
        eq(searches.readBackActionId, actionId),
      ),
    )
    .returning({ id: searches.id });
  if (!activated || !readBack.replaces) {
    return;
  }
  await tx
    .update(searches)
    .set({ status: "replaced", endedAt: now })
    .where(and(eq(searches.id, readBack.replaces), inArray(searches.status, [...LIVE_STATUSES])));
}
