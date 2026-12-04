// The Buying Pass's waitlist from the website (docs/pass-waitlist.md is the contract). A signed-in
// buyer, or a visitor who is not a buyer, asks to hear when the pass opens in their state. The
// other way onto the waitlist is the texted ask, recorded in pass_asks (src/billing/pass-asks.ts).
//
// This is the one file that reaches pass_waitlist, always as the owner role: the run role has no
// right on it at all, which is why the file is on the short list in test/architecture.test.ts.
// Nothing here sends anything. A visitor's address is unproved and never an identity: it is
// never compared with a buyer's, never put on a card and never said to be known.

import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { SIGNUPS_IN_ALL, SIGNUPS_PER_ADDRESS } from "../account/service.js";
import { cleanSignUpEmail } from "../account/signups.js";
import { isListedState } from "../account/waitlist.js";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer, lockKey } from "../db/queries.js";
import { passWaitlist } from "../db/schema/pass.js";
import { systemRun } from "../db/scope.js";
import { standingOf } from "../deletion/closing.js";

const DAY_MS = 24 * 60 * 60_000;

/** A row's notice, once sent, is kept this long before housekeeping deletes the row. */
export const NOTIFIED_KEEP_DAYS = 30;

/**
 * The waitlist's own lock, so the limits' count and the insert are one reading. The order of locks,
 * the same in every function here: this lock first, when the function takes it (only a join does),
 * then the buyer's lock (lockCustomer), for a signed-in buyer, then rows. A buyer's deletion takes
 * the buyer's lock and never this one (src/deletion/door.ts, rows.ts), so the two cannot wait on
 * each other in a cycle.
 */
const PASS_WAITLIST_LOCK = "ambaron pass waitlist";

/** Who joins or leaves: a signed-in buyer, by the session's customer, or a visitor, by address. */
export type WaitlistPerson = { customerId: string } | { email: unknown };

/**
 * What a join came to. `joined`: the person is on the list for the state, whether this added the
 * row or it was there already, which the caller cannot tell apart. `open`: the pass is on sale in
 * that state now, so nothing was stored. `limit`: past the limits on sign-ups, nothing stored.
 * `invalid`: no listed state, or no address that cleanSignUpEmail keeps, nothing stored.
 * `no_buyer`: the signed-in buyer's account is being deleted or is gone, so nothing was stored and
 * the browser is sent to sign in, as it is with no session.
 */
export type JoinAnswer = "joined" | "open" | "limit" | "invalid" | "no_buyer";

/**
 * Takes the buyer's lock and reads whether their account still stands, in the caller's
 * transaction. The session was read in an earlier transaction, so a buyer's deletion may have begun
 * (closing_at) or ended (no row) since: a write that decides something for a buyer reads closing_at
 * under the buyer's lock (docs/deletion.md).
 */
async function buyerStands(tx: Tx, customerId: string): Promise<boolean> {
  await lockCustomer(tx, customerId);
  return (await standingOf(tx, customerId)) === "open";
}

/** The settings a join reads. */
export type PassWaitlistSettings = Pick<Config, "PASS_SALES">;

/**
 * Whether the Buying Pass is on sale in a state now: only Florida, and only while PASS_SALES is
 * on, as who may buy is decided (isFloridaZip and PASS_SALES, docs/pass.md). While the pass is
 * sold nowhere, Florida is a state to wait for like any other.
 */
export function passOpenIn(state: string, settings: PassWaitlistSettings): boolean {
  return settings.PASS_SALES === "on" && state === "FL";
}

/**
 * Puts a person on the list for one state, as the owner role. The limits count this table's own
 * rows made in the last day, by the network address's keyed hash and in all, with the sign-up
 * form's two numbers.
 *
 * A visitor's every submission is a row of its own, as on the sign-up cap's list
 * (docs/signup-cap.md): if a repeat stored nothing it would use none of the limit, and the limit
 * would then tell a prober whether an address was already listed. Nobody can change another
 * person's row: a join never updates one. A buyer's row stays one for a buyer and a state: the
 * insert does nothing on that unique index, and a buyer's repeat says nothing of anyone else.
 */
export async function joinPassWaitlist(
  db: Db,
  input: {
    who: WaitlistPerson;
    state: unknown;
    addressHash: string | undefined;
    now: Date;
    settings: PassWaitlistSettings;
  },
): Promise<JoinAnswer> {
  const { state, addressHash, now } = input;
  if (!isListedState(state)) {
    return "invalid";
  }
  let person: { customerId: string } | { email: string; emailKey: string };
  if ("customerId" in input.who) {
    person = { customerId: input.who.customerId };
  } else {
    const email = cleanSignUpEmail(input.who.email);
    if (email === undefined) {
      return "invalid";
    }
    person = { email, emailKey: email.toLowerCase() };
  }
  if (passOpenIn(state, input.settings)) {
    return "open";
  }
  return systemRun(db, async (tx): Promise<JoinAnswer> => {
    await lockKey(tx, PASS_WAITLIST_LOCK);
    if ("customerId" in person && !(await buyerStands(tx, person.customerId))) {
      return "no_buyer";
    }
    const since = new Date(now.getTime() - DAY_MS);
    const [all] = await tx
      .select({ total: count() })
      .from(passWaitlist)
      .where(gt(passWaitlist.createdAt, since));
    if ((all?.total ?? 0) >= SIGNUPS_IN_ALL) {
      return "limit";
    }
    if (addressHash !== undefined) {
      const [own] = await tx
        .select({ total: count() })
        .from(passWaitlist)
        .where(and(eq(passWaitlist.addressHash, addressHash), gt(passWaitlist.createdAt, since)));
      if ((own?.total ?? 0) >= SIGNUPS_PER_ADDRESS) {
        return "limit";
      }
    }
    const insert = tx
      .insert(passWaitlist)
      .values({ ...person, state, addressHash, createdAt: now });
    if ("customerId" in person) {
      // The one unique index besides the key is a buyer's and a state's.
      await insert.onConflictDoNothing();
    } else {
      await insert;
    }
    return "joined";
  });
}

/**
 * Takes a person off the list for every state, as the owner role: every row of the buyer, or
 * every row of the address, found by its lower-case form. Answers `done` whatever was found, so no
 * caller can say whether a row was there. An address cleanSignUpEmail does not keep finds nothing.
 * `no_buyer`: the signed-in buyer's account is being deleted or is gone, so nothing was deleted
 * here (the deletion removes the rows itself) and the browser is sent to sign in.
 *
 * A visitor's leave frees no place under the day's limits. Anyone may leave for any address, so
 * if a leave freed a place, a prober who had first used up a limit could learn from the next join
 * whether the address had been on the list (found by the review of 2026-12-04). So an address's
 * rows of the last day, the only ones the limits count, are emptied and not deleted: the address
 * goes at once and the row stays as a counted place, with its state, its time and the network
 * address's hash, until the sweep removes it a day after it was made. Older rows are deleted. A
 * buyer's leave deletes: the places it frees are the buyer's own, and say nothing of anyone else.
 */
export async function leavePassWaitlist(
  db: Db,
  who: WaitlistPerson,
  now: Date,
): Promise<"done" | "no_buyer"> {
  if ("customerId" in who) {
    return systemRun(db, async (tx) => {
      if (!(await buyerStands(tx, who.customerId))) {
        return "no_buyer";
      }
      await tx.delete(passWaitlist).where(eq(passWaitlist.customerId, who.customerId));
      return "done";
    });
  }
  const email = cleanSignUpEmail(who.email);
  if (email === undefined) {
    return "done";
  }
  const key = email.toLowerCase();
  const since = new Date(now.getTime() - DAY_MS);
  await systemRun(db, async (tx) => {
    await tx
      .update(passWaitlist)
      .set({ email: null, emailKey: null, confirmedAt: null, notifiedAt: null })
      .where(and(eq(passWaitlist.emailKey, key), gt(passWaitlist.createdAt, since)));
    await tx.delete(passWaitlist).where(eq(passWaitlist.emailKey, key));
  });
  return "done";
}

/**
 * The states a signed-in buyer is listed for, in their two letters, in order: for their own page.
 * Undefined when the buyer's account is being deleted or is gone, and the browser is sent to sign in.
 */
export async function passWaitlistOf(db: Db, customerId: string): Promise<string[] | undefined> {
  return systemRun(db, async (tx) => {
    if (!(await buyerStands(tx, customerId))) {
      return undefined;
    }
    const rows = await tx
      .select({ state: passWaitlist.state })
      .from(passWaitlist)
      .where(eq(passWaitlist.customerId, customerId))
      .orderBy(asc(passWaitlist.state));
    return rows.map((row) => row.state);
  });
}

/** What `npm run dealers -- counts` shows of the website's waitlist: counts only. */
export interface PassWaitlistCounts {
  /**
   * People by state, most first, split into signed-in buyers and visitors' addresses. An address
   * with several rows for a state is counted once there.
   */
  byState: { state: string; buyers: number; visitors: number }[];
}

export async function passWaitlistCounts(db: Db): Promise<PassWaitlistCounts> {
  const buyers = sql<number>`count(distinct ${passWaitlist.customerId})::int`;
  const visitors = sql<number>`count(distinct ${passWaitlist.emailKey})::int`;
  const rows = await systemRun(db, (tx) =>
    tx
      .select({ state: passWaitlist.state, buyers, visitors })
      .from(passWaitlist)
      // A row a visitor's leave emptied is a counted place and nobody's.
      .where(or(isNotNull(passWaitlist.customerId), isNotNull(passWaitlist.emailKey)))
      .groupBy(passWaitlist.state)
      .orderBy(desc(sql`${buyers} + ${visitors}`), asc(passWaitlist.state)),
  );
  return {
    byState: rows.map((row) => ({
      state: row.state,
      buyers: Number(row.buyers),
      visitors: Number(row.visitors),
    })),
  };
}

/**
 * Housekeeping's sweep, as the owner role: deletes a row older than PASS_WAITLIST_KEEP_DAYS, a
 * row whose notice went out more than NOTIFIED_KEEP_DAYS ago, and a row a visitor's leave emptied
 * once it is a day old and the limits no longer count it. Returns how many it deleted.
 *
 * It deletes only the expired rows it can lock at once, and skips a row another transaction holds.
 * A leave deletes an address's or a buyer's rows by its index, and a buyer's deletion by the
 * cascade from customers, each in its own order; a sweep that waited on a row in whatever order it
 * found them could hold one row the other wants while waiting on one the other holds, and
 * PostgreSQL would end one of them. A sweep that never waits cannot be in such a cycle. A row it
 * skipped is either being deleted by the other, or still expired at the next pass, which deletes
 * it then: nothing failed, so nothing is tried again or counted.
 */
export async function sweepPassWaitlist(
  db: Db,
  input: { now: Date; keepDays: number },
): Promise<number> {
  const made = new Date(input.now.getTime() - input.keepDays * DAY_MS);
  const told = new Date(input.now.getTime() - NOTIFIED_KEEP_DAYS * DAY_MS);
  const counted = new Date(input.now.getTime() - DAY_MS);
  const gone = await systemRun(db, (tx) => {
    const free = tx
      .select({ id: passWaitlist.id })
      .from(passWaitlist)
      .where(
        or(
          lt(passWaitlist.createdAt, made),
          and(isNotNull(passWaitlist.notifiedAt), lt(passWaitlist.notifiedAt, told)),
          and(
            isNull(passWaitlist.customerId),
            isNull(passWaitlist.emailKey),
            lt(passWaitlist.createdAt, counted),
          ),
        ),
      )
      .for("update", { skipLocked: true });
    return tx
      .delete(passWaitlist)
      .where(inArray(passWaitlist.id, free))
      .returning({ id: passWaitlist.id });
  });
  return gone.length;
}
