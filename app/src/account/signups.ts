// A sign-up: an email address and a short code, kept for a day. The code is what joins the
// address the buyer typed on the website to the number their first text comes from. Nothing
// here signs anyone in, and nothing here is reachable from a run: the table has no grant for
// the run role, so every function below needs a transaction of the owner role.
//
// The address is not verified. Nothing proves it belongs to the person who typed it, so it is
// never an identity: it goes on the buyer's card marked unverified, never into
// customer_identities, and two sign-ups or two customers may hold the same one.
//
// One other kind of row: the code a signed-in Google account with no phone yet is shown on "One
// step left" (Account.googlePhoneStep, docs/account.md, "Signing in with Google"). It names the
// Google account (`google_account_id`) and the session whose page showed it (`web_session_id`),
// carries that account's address, works for GOOGLE_CODE_LIFE_MS and not a day (its row is kept
// for a day, see sweepSignUps), holds no place and is not counted against the form's limits on
// sign-ups (it has a limit of its own, GOOGLE_CODES_PER_DAY). The browser is
// signed in by Google, never by the code: the text that carries it asks, on the phone, whether to
// tie that number to the Google account (src/account/google-connect.ts).

import { randomInt } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lt, or } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { signups } from "../db/schema.js";

/** How long a sign-up waits for the buyer's first text. */
export const SIGNUP_LIFE_MS = 24 * 60 * 60_000;
/** The longest email address kept, the most a mail server's path allows. */
export const EMAIL_MAX = 254;

// zod's own check: a plain rule that takes no quoted parts, no comments and no address
// without a dot in its domain. Anything it refuses is asked for again.
const EMAIL = z.email();

// No I, L or O and no 0 or 1: none of these letters and digits can be taken for another
// when the buyer reads the code off the page and types it.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * The one shape a code has: two groups of four from the alphabet above, joined by a dash.
 * Exported for the code that looks for a sign-up code in the buyer's first text, which must look
 * for this shape and nothing looser.
 */
export const SIGNUP_CODE_SHAPE = /[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}/;
const WHOLE_CODE = new RegExp(`^${SIGNUP_CODE_SHAPE.source}$`);

/** A new random code, such as "K7QM-2XHD". */
export function newSignUpCode(): string {
  let code = "";
  for (let i = 0; i < 8; i += 1) {
    code += ALPHABET[randomInt(ALPHABET.length)];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The text the sign-up button prepares. Fixed wording that ends with the code. */
export function signUpText(code: string): string {
  return `Hi Ambaron! My sign-up code is ${code}`;
}

/**
 * The email address as it is kept, or undefined when it is not one. Trimmed, at most
 * EMAIL_MAX characters, one "@", a domain with a dot, no space or control character, and
 * the domain in lower case. The part before the "@" is kept as typed: a mail server may
 * tell its cases apart.
 */
export function cleanSignUpEmail(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  // Printable ASCII only: no space, no control character, and nothing that could pass for
  // another character when it is shown.
  if (trimmed.length === 0 || trimmed.length > EMAIL_MAX || !/^[\x21-\x7e]+$/.test(trimmed)) {
    return undefined;
  }
  const at = trimmed.indexOf("@");
  if (at <= 0 || at !== trimmed.lastIndexOf("@")) {
    return undefined;
  }
  const domain = trimmed.slice(at + 1).toLowerCase();
  if (!domain.includes(".")) {
    return undefined;
  }
  const email = `${trimmed.slice(0, at)}@${domain}`;
  return EMAIL.safeParse(email).success ? email : undefined;
}

/** The longest Google id for an account that is kept. Google's are far shorter. */
export const GOOGLE_SUB_MAX = 255;

/** Whether a value is a Google id for an account as it is kept: a non-empty string of at most GOOGLE_SUB_MAX. */
export function isGoogleSub(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= GOOGLE_SUB_MAX;
}

function hashOf(code: string): string {
  return sha256Hex(`ambaron sign-up code\u001f${code}`);
}

/**
 * Stores a sign-up and returns its code, which is kept nowhere. Owner role only. `holdsPlace` is
 * set only by taking an invitation from the waitlist (src/account/waitlist.ts), under the cap's
 * lock: an ordinary sign-up holds no place under SIGNUP_CAP. `googleAccountId`, `webSessionId`
 * and `lifeMs` are given only for the code a signed-in Google account is shown
 * (Account.googlePhoneStep), which lives minutes and names its account and the session whose page
 * showed it.
 */
export async function storeSignUp(
  tx: Tx,
  input: {
    email: string;
    addressHash: string | undefined;
    now: Date;
    holdsPlace?: boolean;
    googleAccountId?: string | undefined;
    webSessionId?: string | undefined;
    lifeMs?: number | undefined;
  },
): Promise<string> {
  const code = newSignUpCode();
  await tx.insert(signups).values({
    codeHash: hashOf(code),
    email: input.email,
    addressHash: input.addressHash,
    holdsPlace: input.holdsPlace === true,
    googleAccountId: input.googleAccountId ?? null,
    webSessionId: input.webSessionId ?? null,
    expiresAt: new Date(input.now.getTime() + (input.lifeMs ?? SIGNUP_LIFE_MS)),
    createdAt: input.now,
  });
  return code;
}

/**
 * Takes a sign-up code as it was written in a text. If it is live and unused, marks it
 * used and returns the email address it was signed up with. Otherwise changes nothing and
 * returns undefined: a wrong, used and stale code are not told apart.
 *
 * It works in the caller's transaction, so the address can be put on the buyer's card in the same
 * step, both or neither. That transaction must be the owner role's: the run role has no
 * right on this table. Letters may arrive in either case. Anything that is not exactly one
 * code is refused without a lookup.
 */
/** What makes a code one that can still be used. */
const liveCode = (code: string, now: Date) =>
  and(eq(signups.codeHash, hashOf(code)), isNull(signups.usedAt), gt(signups.expiresAt, now));

export async function claimSignUp(
  tx: Tx,
  codeAsWritten: string,
  now: Date,
): Promise<{ email: string } | undefined> {
  const claimed = await claimSignUpWithTime(tx, codeAsWritten, now);
  return claimed ? { email: claimed.email } : undefined;
}

/**
 * claimSignUp, also handing back when the sign-up was made, whether it holds a place, the Google
 * account whose code it was, if any, and the session whose page showed that code (null for a typed
 * sign-up, or once that session's row is gone). The router uses it under the cap's lock
 * (docs/signup-cap.md): a sign-up from an invitation is let in on its own place, and a code that
 * finds no place puts its address on the waitlist from when the sign-up was made. The same rules
 * and the same one update.
 *
 * With `googleOnly`, only a code shown to a Google account is claimed, and any other is left
 * unused: a text from someone who is already a customer is looked at for that kind alone
 * (src/account/google-connect.ts), so a typed sign-up's code they send changes nothing.
 */
export async function claimSignUpWithTime(
  tx: Tx,
  codeAsWritten: string,
  now: Date,
  options: { googleOnly?: boolean } = {},
): Promise<
  | {
      email: string;
      createdAt: Date;
      holdsPlace: boolean;
      googleAccountId: string | null;
      webSessionId: string | null;
    }
  | undefined
> {
  const code = codeAsWritten.trim().toUpperCase();
  if (!WHOLE_CODE.test(code)) {
    return undefined;
  }
  // Only one text can win this update.
  const [claimed] = await tx
    .update(signups)
    .set({ usedAt: now })
    .where(
      options.googleOnly
        ? and(liveCode(code, now), isNotNull(signups.googleAccountId))
        : liveCode(code, now),
    )
    .returning({
      email: signups.email,
      createdAt: signups.createdAt,
      holdsPlace: signups.holdsPlace,
      googleAccountId: signups.googleAccountId,
      webSessionId: signups.webSessionId,
    });
  return claimed;
}

/**
 * Whether these characters are a sign-up code that is on record: live, used, or stale and
 * not yet swept. Changes nothing. The router asks this to know which code-shaped words in
 * a text are codes, so that it stores none of them. Owner role only.
 */
export async function isSignUpCode(tx: Tx, codeAsWritten: string): Promise<boolean> {
  const code = codeAsWritten.trim().toUpperCase();
  if (!WHOLE_CODE.test(code)) {
    return false;
  }
  const [found] = await tx
    .select({ id: signups.id })
    .from(signups)
    .where(eq(signups.codeHash, hashOf(code)))
    .limit(1);
  return found !== undefined;
}

/**
 * Ends a Google account's codes that are still waiting, in the caller's owner transaction: when
 * the account is tied to a buyer, by the phone's YES or by Connect Google, no code shown before
 * can tie it again. Nothing is deleted: a lapsed code's row is kept until the sweep, so that the
 * router still knows its words as a code and never stores them in a text. Owner role only.
 */
export async function expireGoogleCodes(tx: Tx, accountId: string, now: Date): Promise<void> {
  await tx
    .update(signups)
    .set({ expiresAt: now })
    .where(
      and(
        eq(signups.googleAccountId, accountId),
        isNull(signups.usedAt),
        gt(signups.expiresAt, now),
      ),
    );
}

/**
 * Removes sign-ups whose time is over. Owner role only. A typed sign-up's row goes at its expiry,
 * a day after it was made. A Google account's code lives minutes, but its row is kept until a day
 * after it was MADE, used or lapsed: until then the router still knows its words as a code and
 * never stores them in a text (isSignUpCode), and the day's count of the account's codes
 * (GOOGLE_CODES_PER_DAY) is read from these rows.
 */
export async function sweepSignUps(tx: Tx, now: Date): Promise<void> {
  await tx
    .delete(signups)
    .where(
      or(
        and(isNull(signups.googleAccountId), lt(signups.expiresAt, now)),
        and(
          isNotNull(signups.googleAccountId),
          lt(signups.createdAt, new Date(now.getTime() - SIGNUP_LIFE_MS)),
        ),
      ),
    );
}
