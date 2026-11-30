// The sign-up cap and the waitlist (docs/waitlist.md is the contract).
//
// The pilot is at most SIGNUP_CAP buyers, because the texting provider's free tier carries that
// many contacts. So the one count that matters is the buyers who can actually text Ambaron, plus
// the places that sign-ups and invitations hold for people about to. Everything that asks "is
// there room" asks placesTaken, and everything that changes the answer takes the cap's lock.
//
// Nothing here is reachable from a run: waitlist has no grant for the run role, so every function
// below works in a transaction of the owner role. Nothing here sends anything to an address on the
// list: the owner writes to each invited person from his own mailbox.

import { and, asc, count, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import { newToken, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockKey } from "../db/queries.js";
import { customerIdentities, signups, waitlist } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { storeSignUp } from "./signups.js";

/** The settings the cap reads. The app's config has them all. */
export type CapSettings = Pick<
  Config,
  "SIGNUP_CAP" | "SIGNUP_HOLD_MINUTES" | "WAITLIST_INVITE_DAYS"
>;

/** Where an invitation's link points. Its token follows, as /join/<token>. */
export const JOIN_PATH = "/join";
/** Where the waitlist page's state form posts. */
export const WAITLIST_STATE_PATH = "/waitlist/state";
/** How long the state form's token works, and it works more than once inside it. */
export const STATE_TOKEN_LIFE_MS = 60 * 60_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * The cap's own lock. Never the buyer's lock or the arrival lock: the router takes this one
 * inside an ingest, after the number's lock, and nothing that holds this one waits on either.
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

/** Takes the cap's lock until the transaction ends. Every change to the count takes it. */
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
   * Places held: sign-ups not used, not expired and made less than SIGNUP_HOLD_MINUTES ago,
   * and invitations from the list not yet taken and not run out.
   */
  held: number;
}

/**
 * The count, in one query so that it is one moment's answer. In the caller's transaction, which
 * must be the owner role's: the run role can read neither signups nor waitlist.
 */
export async function placesTaken(
  tx: Tx,
  settings: Pick<CapSettings, "SIGNUP_HOLD_MINUTES">,
  now: Date,
): Promise<PlacesTaken> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const holdSince = sql`${new Date(now.getTime() - settings.SIGNUP_HOLD_MINUTES * MINUTE_MS).toISOString()}::timestamptz`;
  // An aggregate with no grouping gives one row even when nothing matches.
  const [row] = await tx
    .select({
      customers: sql<number>`count(distinct ${customerIdentities.customerId})`.mapWith(Number),
      signUps:
        sql<number>`(select count(*) from ${signups} where ${signups.usedAt} is null and ${signups.expiresAt} > ${at} and ${signups.createdAt} > ${holdSince})`.mapWith(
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
  return systemRun(db, async (tx) =>
    roomOf(settings.SIGNUP_CAP, await placesTaken(tx, settings, now)),
  );
}

/**
 * At a buyer's first text with a live code, in the router's transaction: whether the customers
 * who can text have reached the cap, so that no customer may be made. Takes the cap's lock first.
 * Places held are not counted here: they are held for people like this one, and the provider's
 * limit is on numbers that text.
 */
export async function capReachedAtClaim(tx: Tx, cap: number): Promise<boolean> {
  await lockCap(tx);
  const [row] = await tx
    .select({
      customers: sql<number>`count(distinct ${customerIdentities.customerId})`.mapWith(Number),
    })
    .from(customerIdentities)
    .where(eq(customerIdentities.kind, "phone"));
  return (row?.customers ?? 0) >= cap;
}

/**
 * Puts a claimed sign-up's address on the list, its place counted from when the sign-up was made.
 * An address already on the list keeps the earlier of the two places. No network address is kept:
 * the sign-up was counted against its own when it was made. The caller holds the cap's lock.
 */
export async function listFromClaim(
  tx: Tx,
  input: { email: string; signedUpAt: Date },
): Promise<void> {
  await tx
    .insert(waitlist)
    .values({
      email: input.email,
      emailKey: input.email.toLowerCase(),
      createdAt: input.signedUpAt,
    })
    .onConflictDoUpdate({
      target: waitlist.emailKey,
      set: { createdAt: sql`least(${waitlist.createdAt}, excluded.created_at)` },
    });
}

/**
 * Puts an address from the form on the list, or finds it there, and gives the page a new token
 * for its state form. An address already on the list keeps its place and everything else it has:
 * only its token is replaced, so the page is the same either way. Returns the token, which is
 * kept nowhere. The caller holds the cap's lock.
 */
export async function listFromForm(
  tx: Tx,
  input: { email: string; addressHash: string | undefined; now: Date },
): Promise<string> {
  const token = newToken();
  const tokenHash = stateTokenHash(token);
  const expiresAt = new Date(input.now.getTime() + STATE_TOKEN_LIFE_MS);
  await tx
    .insert(waitlist)
    .values({
      email: input.email,
      emailKey: input.email.toLowerCase(),
      addressHash: input.addressHash,
      stateTokenHash: tokenHash,
      stateTokenExpiresAt: expiresAt,
      createdAt: input.now,
    })
    .onConflictDoUpdate({
      target: waitlist.emailKey,
      set: { stateTokenHash: tokenHash, stateTokenExpiresAt: expiresAt },
    });
  return token;
}

/**
 * Rows placed after `since`, all of them or one network address's,
 * for the limits on sign-ups, which count them as they count a sign-up. A row put on the list at
 * a first text keeps no network address, so it is not counted against one.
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
 * Stores the state the page's form gave, when its token is good and the state is listed.
 * Otherwise changes nothing. Returns whether it was stored, and never which part failed.
 */
export async function saveState(
  db: Db,
  input: { token: unknown; state: unknown; now: Date },
): Promise<boolean> {
  const { token, state, now } = input;
  if (typeof token !== "string" || !TOKEN_SHAPE.test(token) || !isListedState(state)) {
    return false;
  }
  const saved = await systemRun(db, (tx) =>
    tx
      .update(waitlist)
      .set({ state })
      .where(
        and(
          eq(waitlist.stateTokenHash, stateTokenHash(token)),
          gt(waitlist.stateTokenExpiresAt, now),
        ),
      )
      .returning({ id: waitlist.id }),
  );
  return saved.length > 0;
}

/** One invitation inviteNext made, for the owner to send from his own mailbox. */
export interface Invitation {
  email: string;
  /** Two letters, or null when the person did not give one. */
  state: string | null;
  /** The token for /join/<token>. Kept nowhere: only its hash is stored. */
  token: string;
}

/**
 * Gives invitations to the oldest rows that have no live invitation, at most `count` and at most
 * the room left, as the owner role and under the cap's lock. Each holds a place from now for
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
    const { room } = roomOf(settings.SIGNUP_CAP, await placesTaken(tx, settings, now));
    const most = room === undefined ? wanted : Math.min(wanted, room);
    if (most === 0) {
      return [];
    }
    const next = await tx
      .select({ id: waitlist.id, email: waitlist.email, state: waitlist.state })
      .from(waitlist)
      .where(or(isNull(waitlist.inviteTokenHash), lte(waitlist.inviteExpiresAt, now)))
      .orderBy(asc(waitlist.createdAt), asc(waitlist.id))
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
 * Takes an invitation: removes the row, which uses the invitation up, and makes an ordinary
 * sign-up for its address, both or neither. The place moves from the invitation to the sign-up,
 * which holds it by the usual rule. Returns the sign-up's code, or undefined for a used, stale
 * or unknown token, which are not told apart. The sign-up keeps no network address: it did not
 * come from the form, and the row was counted against its address when it was made.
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
    // Only one tap can win this delete.
    const [taken] = await tx
      .delete(waitlist)
      .where(
        and(
          eq(waitlist.inviteTokenHash, inviteTokenHash(token)),
          gt(waitlist.inviteExpiresAt, now),
        ),
      )
      .returning({ email: waitlist.email });
    if (!taken) {
      return undefined;
    }
    return storeSignUp(tx, { email: taken.email, addressHash: undefined, now });
  });
}

/**
 * Clears state tokens and invitations that have run out, in housekeeping. A row itself stays
 * until it is taken by an invitation or the owner removes it (docs/waitlist.md).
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
