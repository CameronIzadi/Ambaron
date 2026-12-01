// The sign-up cap and its list (docs/signup-cap.md is the contract). The name "waitlist" here is
// older than the owner's decision of 2026-12-01: it names the cap's list, not the Buying Pass's
// waitlist.
//
// There is no limit on sign-ups unless SIGNUP_CAP is set, which is kept for the day the texting
// provider's plan forces a limit on how many people can text the line. With it unset nothing here
// writes a row. With it set, the one count that matters is the buyers who can actually text
// Ambaron, plus the places that invitations from the list hold for people about to. An ordinary
// sign-up holds nothing: the first to text gets a free place, and a visitor who never texts blocks
// nobody. Everything that asks "is there room" asks placesTaken, and everything that changes the
// answer takes the cap's lock.
//
// Nothing here is reachable from a run: waitlist has no grant for the run role, so every function
// below works in a transaction of the owner role. Nothing here sends anything to an address on the
// list: the owner writes to each invited person from his own mailbox.

import { and, asc, count, eq, gt, isNotNull, lte, notInArray, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import { newToken, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockKey } from "../db/queries.js";
import { customerIdentities, signups, waitlist } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { storeSignUp } from "./signups.js";

/** The settings the cap reads. The app's config has them all. */
export type CapSettings = Pick<Config, "SIGNUP_CAP" | "WAITLIST_INVITE_DAYS">;

/** Where an invitation's link points. Its token follows, as /join/<token>. */
export const JOIN_PATH = "/join";
/**
 * Where the state form on the page for a full sign-up posts. Not under /waitlist, which is the
 * Buying Pass's waitlist's (docs/signup-cap.md).
 */
export const WAITLIST_STATE_PATH = "/pilot/state";
/** How long the state form's token works, and it works more than once inside it. */
export const STATE_TOKEN_LIFE_MS = 60 * 60_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * The cap's own lock, never the buyer's lock or the arrival lock. The one order every path keeps,
 * so that no two can wait on each other: the cap's lock is taken BEFORE any row of `signups` or
 * `waitlist` the transaction will change, and nothing is waited on while holding it but rows.
 * - the form (Account.signUp): the cap's lock, the sign-ups key, then rows;
 * - the first text of a number that is no customer's, with a word of a code's shape in it
 *   (Router.whoTexted): the number's key, the cap's lock, the sign-up's row, the customer's rows
 *   or a waitlist row, and only after all of them the new customer's arrival key;
 * The form and the first text take it with no cap set too: the order is the same either way.
 * - a text from someone who is already a customer, with a word of a code's shape in it
 *   (Router.customerTexted): the cap's lock, a Google account's code's row, then the customer's
 *   arrival key, the new event and last the Google account's row;
 * - housekeeping's sweep (Account.sweep), inviteNext, taking an invitation and the state form:
 *   the cap's lock, then rows;
 * - the code a Google account is shown (Account.googlePhoneStep): the cap's lock, then rows;
 * - the steps that tie or untie a Google account and change its codes (the phone's YES in
 *   src/account/google-connect.ts, Account.googleConnect, Account.googleDisconnect) and the sweep:
 *   the cap's lock, then the Google accounts' lock, then the buyer's lock, then rows.
 * So while holding it a path waits only on rows that every other holder also takes after it, on
 * the sign-ups key (taken only by the form, and only after the cap's lock), on the Google accounts'
 * lock and a buyer's lock (which no holder of either asks the cap's lock after), and on the arrival
 * key of a customer, which only the router takes, and never before the cap's lock.
 */
const CAP_LOCK = "ambaron sign-up cap";

/** A token as newToken makes it: 32 random bytes, base64url. Anything else is never looked up. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** The fifty states and the District of Columbia, by their two letters, in the order shown. */
export const US_STATES: readonly (readonly [code: string, name: string])[] = [
  ["AL", "Alabama"],
  ["AK", "Alaska"],
  ["AZ", "Arizona"],
  ["AR", "Arkansas"],
  ["CA", "California"],
  ["CO", "Colorado"],
  ["CT", "Connecticut"],
  ["DE", "Delaware"],
  ["DC", "District of Columbia"],
  ["FL", "Florida"],
  ["GA", "Georgia"],
  ["HI", "Hawaii"],
  ["ID", "Idaho"],
  ["IL", "Illinois"],
  ["IN", "Indiana"],
  ["IA", "Iowa"],
  ["KS", "Kansas"],
  ["KY", "Kentucky"],
  ["LA", "Louisiana"],
  ["ME", "Maine"],
  ["MD", "Maryland"],
  ["MA", "Massachusetts"],
  ["MI", "Michigan"],
  ["MN", "Minnesota"],
  ["MS", "Mississippi"],
  ["MO", "Missouri"],
  ["MT", "Montana"],
  ["NE", "Nebraska"],
  ["NV", "Nevada"],
  ["NH", "New Hampshire"],
  ["NJ", "New Jersey"],
  ["NM", "New Mexico"],
  ["NY", "New York"],
  ["NC", "North Carolina"],
  ["ND", "North Dakota"],
  ["OH", "Ohio"],
  ["OK", "Oklahoma"],
  ["OR", "Oregon"],
  ["PA", "Pennsylvania"],
  ["RI", "Rhode Island"],
  ["SC", "South Carolina"],
  ["SD", "South Dakota"],
  ["TN", "Tennessee"],
  ["TX", "Texas"],
  ["UT", "Utah"],
  ["VT", "Vermont"],
  ["VA", "Virginia"],
  ["WA", "Washington"],
  ["WV", "West Virginia"],
  ["WI", "Wisconsin"],
  ["WY", "Wyoming"],
];
const STATE_CODES: ReadonlySet<string> = new Set(US_STATES.map(([code]) => code));

function stateTokenHash(token: string): string {
  return sha256Hex(`ambaron waitlist state\u001f${token}`);
}

function inviteTokenHash(token: string): string {
  return sha256Hex(`ambaron waitlist invite\u001f${token}`);
}

/** Takes the cap's lock until the transaction ends, in the order CAP_LOCK states. */
export async function lockCap(tx: Tx): Promise<void> {
  await lockKey(tx, CAP_LOCK);
}

/** What fills the places under the cap. */
export interface PlacesTaken {
  /**
   * Customers with a phone identity: the one kind a text comes from, and the kind the router
   * matches a text's number against (customer_identities.kind = 'phone', verified or not, since
   * the router does not ask). An email is never an identity (docs/account.md, rule 15), and a
   * customer is counted once however many numbers they have.
   */
  customers: number;
  /**
   * Places held, all of them from the waitlist: invitations not yet taken and not run out, and
   * sign-ups made by taking an invitation (signups.holds_place), not used and not expired. An
   * ordinary sign-up holds no place.
   */
  held: number;
}

/**
 * The count, in one query so that it is one moment's answer. In the caller's transaction, which
 * must be the owner role's: the run role can read neither signups nor waitlist. Every moment that
 * asks whether there is room (the form, the first text, inviteNext) asks this.
 */
export async function placesTaken(tx: Tx, now: Date): Promise<PlacesTaken> {
  const at = sql`${now.toISOString()}::timestamptz`;
  // An aggregate with no grouping gives one row even when nothing matches.
  const [row] = await tx
    .select({
      customers: sql<number>`count(distinct ${customerIdentities.customerId})`.mapWith(Number),
      signUps:
        sql<number>`(select count(*) from ${signups} where ${signups.holdsPlace} and ${signups.usedAt} is null and ${signups.expiresAt} > ${at})`.mapWith(
          Number,
        ),
      invitations:
        sql<number>`(select count(*) from ${waitlist} where ${waitlist.inviteTokenHash} is not null and ${waitlist.inviteExpiresAt} > ${at})`.mapWith(
          Number,
        ),
    })
    .from(customerIdentities)
    .where(eq(customerIdentities.kind, "phone"));
  return {
    customers: row?.customers ?? 0,
    held: (row?.signUps ?? 0) + (row?.invitations ?? 0),
  };
}

/** What roomNow answers. With no cap set, `cap` and `room` are undefined: there is no limit. */
export interface Room extends PlacesTaken {
  cap: number | undefined;
  /** Places left, never below zero. Undefined when no cap is set. */
  room: number | undefined;
}

function roomOf(cap: number | undefined, taken: PlacesTaken): Room {
  return {
    cap,
    ...taken,
    room: cap === undefined ? undefined : Math.max(0, cap - taken.customers - taken.held),
  };
}

/** The cap, what fills it and the room left, as the owner role. */
export async function roomNow(db: Db, settings: CapSettings, now: Date): Promise<Room> {
  return systemRun(db, async (tx) => roomOf(settings.SIGNUP_CAP, await placesTaken(tx, now)));
}

/**
 * At a buyer's first text, once its code is claimed, in the router's transaction and under the
 * cap's lock, which the router took before the claim: whether this person may become a customer.
 * A sign-up from an invitation comes on its own place, so it is let in while the customers are
 * under the cap. An ordinary sign-up holds none, so it is let in only while the customers and every
 * place held are under the cap: it never takes a place an invitation holds. The claim has already
 * marked this sign-up used, so its own place, if it had one, is not among those counted.
 */
export async function mayJoinAtClaim(
  tx: Tx,
  input: { cap: number; holdsPlace: boolean; now: Date },
): Promise<boolean> {
  const { customers, held } = await placesTaken(tx, input.now);
  return input.holdsPlace ? customers < input.cap : customers + held < input.cap;
}

/**
 * Puts a claimed sign-up's address on the list as a row of its own, its place counted from when
 * the sign-up was made. No network address is kept: the sign-up was counted against its own when
 * it was made. The caller holds the cap's lock.
 */
export async function listFromClaim(
  tx: Tx,
  input: { email: string; signedUpAt: Date },
): Promise<void> {
  await tx.insert(waitlist).values({
    email: input.email,
    emailKey: input.email.toLowerCase(),
    createdAt: input.signedUpAt,
  });
}

/**
 * Puts an address from the form on the list as a row of its own, with its own token for the
 * page's state form, whether or not the address has rows already: a second submitter of an
 * address can change nothing of the first one's, and the page is the same either way. Returns the
 * token, which is kept nowhere. The caller holds the cap's lock.
 */
export async function listFromForm(
  tx: Tx,
  input: { email: string; addressHash: string | undefined; now: Date },
): Promise<string> {
  const token = newToken();
  await tx.insert(waitlist).values({
    email: input.email,
    emailKey: input.email.toLowerCase(),
    addressHash: input.addressHash,
    stateTokenHash: stateTokenHash(token),
    stateTokenExpiresAt: new Date(input.now.getTime() + STATE_TOKEN_LIFE_MS),
    createdAt: input.now,
  });
  return token;
}

/**
 * Rows placed after `since`, all of them or one network address's, for the limits on sign-ups,
 * which count each row as they count a sign-up. A row put on the list at a first text keeps no
 * network address, so it is not counted against one.
 */
export async function waitlistRowsSince(
  tx: Tx,
  since: Date,
  addressHash?: string,
): Promise<number> {
  const [row] = await tx
    .select({ total: count() })
    .from(waitlist)
    .where(
      addressHash === undefined
        ? gt(waitlist.createdAt, since)
        : and(eq(waitlist.addressHash, addressHash), gt(waitlist.createdAt, since)),
    );
  return row?.total ?? 0;
}

/** Whether a state's two letters are one the page lists. */
export function isListedState(value: unknown): value is string {
  return typeof value === "string" && STATE_CODES.has(value);
}

/**
 * Stores the state the page's form gave, on the one row its token belongs to, when the token is
 * good and the state is listed. Otherwise changes nothing. Returns whether it was stored, and never
 * which part failed.
 */
export async function saveState(
  db: Db,
  input: { token: unknown; state: unknown; now: Date },
): Promise<boolean> {
  const { token, state, now } = input;
  if (typeof token !== "string" || !TOKEN_SHAPE.test(token) || !isListedState(state)) {
    return false;
  }
  const saved = await systemRun(db, async (tx) => {
    await lockCap(tx);
    return tx
      .update(waitlist)
      .set({ state })
      .where(
        and(
          eq(waitlist.stateTokenHash, stateTokenHash(token)),
          gt(waitlist.stateTokenExpiresAt, now),
        ),
      )
      .returning({ id: waitlist.id });
  });
  return saved.length > 0;
}

/** One invitation inviteNext made, for the owner to send from his own mailbox. */
export interface Invitation {
  email: string;
  /** Two letters from the address's earliest row, or null when that row has none. */
  state: string | null;
  /** The token for /join/<token>. Kept nowhere: only its hash is stored. */
  token: string;
}

/**
 * Gives invitations to the addresses whose earliest row is oldest, among those with no live
 * invitation on any row, one invitation an address however many rows it has, at most `count` and
 * at most the room left, as the owner role and under the cap's lock. The invitation is stored on
 * the address's earliest row and carries that row's state. Each holds a place from now for
 * WAITLIST_INVITE_DAYS. With no cap set, only `count` limits it. Sends nothing.
 */
export async function inviteNext(
  db: Db,
  settings: CapSettings,
  input: { count: number; now: Date },
): Promise<Invitation[]> {
  const { now } = input;
  const wanted = Math.max(0, Math.floor(input.count));
  if (wanted === 0) {
    return [];
  }
  return systemRun(db, async (tx) => {
    await lockCap(tx);
    const { room } = roomOf(settings.SIGNUP_CAP, await placesTaken(tx, now));
    const most = room === undefined ? wanted : Math.min(wanted, room);
    if (most === 0) {
      return [];
    }
    const invited = tx
      .select({ key: waitlist.emailKey })
      .from(waitlist)
      .where(and(isNotNull(waitlist.inviteTokenHash), gt(waitlist.inviteExpiresAt, now)));
    // Each address's earliest row, then the oldest of those.
    const earliest = tx
      .selectDistinctOn([waitlist.emailKey], {
        id: waitlist.id,
        email: waitlist.email,
        state: waitlist.state,
        createdAt: waitlist.createdAt,
      })
      .from(waitlist)
      .where(notInArray(waitlist.emailKey, invited))
      .orderBy(waitlist.emailKey, asc(waitlist.createdAt), asc(waitlist.id))
      .as("earliest");
    const next = await tx
      .select()
      .from(earliest)
      .orderBy(asc(earliest.createdAt), asc(earliest.id))
      .limit(most);
    const expiresAt = new Date(now.getTime() + settings.WAITLIST_INVITE_DAYS * DAY_MS);
    const made: Invitation[] = [];
    for (const row of next) {
      const token = newToken();
      await tx
        .update(waitlist)
        .set({
          invitedAt: now,
          inviteTokenHash: inviteTokenHash(token),
          inviteExpiresAt: expiresAt,
        })
        .where(eq(waitlist.id, row.id));
      made.push({ email: row.email, state: row.state, token });
    }
    return made;
  });
}

/** Whether an invitation could still be taken. Changes nothing: a mail scanner may open the link. */
export async function invitationIsLive(db: Db, token: string, now: Date): Promise<boolean> {
  if (!TOKEN_SHAPE.test(token)) {
    return false;
  }
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({ id: waitlist.id })
      .from(waitlist)
      .where(
        and(
          eq(waitlist.inviteTokenHash, inviteTokenHash(token)),
          gt(waitlist.inviteExpiresAt, now),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

/**
 * Takes an invitation: removes every row of its address, which uses the invitation up, and makes
 * a sign-up for the address that holds a place (signups.holds_place), both or neither. The place
 * moves from the invitation to the sign-up, which keeps it until it is used or its day is over.
 * Returns the sign-up's code, or undefined for a used, stale or unknown token, which are not told
 * apart. The sign-up keeps no network address: it did not come from the form, and the rows were
 * counted against their addresses when they were made.
 */
export async function joinFromInvitation(
  db: Db,
  token: string,
  now: Date,
): Promise<string | undefined> {
  if (!TOKEN_SHAPE.test(token)) {
    return undefined;
  }
  return systemRun(db, async (tx) => {
    await lockCap(tx);
    const [taken] = await tx
      .select({ email: waitlist.email, emailKey: waitlist.emailKey })
      .from(waitlist)
      .where(
        and(
          eq(waitlist.inviteTokenHash, inviteTokenHash(token)),
          gt(waitlist.inviteExpiresAt, now),
        ),
      )
      .limit(1);
    if (!taken) {
      return undefined;
    }
    // Two taps on one link take turns on the cap's lock, so the second finds no row.
    await tx.delete(waitlist).where(eq(waitlist.emailKey, taken.emailKey));
    return storeSignUp(tx, { email: taken.email, addressHash: undefined, now, holdsPlace: true });
  });
}

/**
 * Clears state tokens and invitations that have run out, in housekeeping. The caller holds the
 * cap's lock (Account.sweep), so this never takes rows in another order than inviteNext. A row
 * itself stays until its address takes an invitation or the owner removes it (docs/signup-cap.md).
 */
export async function sweepWaitlist(tx: Tx, now: Date): Promise<void> {
  await tx
    .update(waitlist)
    .set({ stateTokenHash: null, stateTokenExpiresAt: null })
    .where(lte(waitlist.stateTokenExpiresAt, now));
  await tx
    .update(waitlist)
    .set({ invitedAt: null, inviteTokenHash: null, inviteExpiresAt: null })
    .where(lte(waitlist.inviteExpiresAt, now));
}
