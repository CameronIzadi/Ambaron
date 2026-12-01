// A sign-up: an email address and a short code, kept for a day. The code is what joins the
// address the buyer typed on the website to the number their first text comes from. Nothing
// here signs anyone in, and nothing here is reachable from a run: the table has no grant for
// the run role, so every function below needs a transaction of the owner role.
//
// The address is not verified. Nothing proves it belongs to the person who typed it, so it is
// never an identity: it goes on the buyer's card marked unverified, never into
// customer_identities, and two sign-ups or two customers may hold the same one. A sign-up made
// with Google is the same kind of row, with Google's id for the account beside the address; its
// first text leaves a pending Google link, which signs nobody in (linkGoogleAtFirstText).

import { randomInt } from "node:crypto";
import { and, eq, gt, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { googleLinks, signups } from "../db/schema.js";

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
 * lock: an ordinary sign-up holds no place under SIGNUP_CAP.
 */
export async function storeSignUp(
  tx: Tx,
  input: {
    email: string;
    addressHash: string | undefined;
    now: Date;
    holdsPlace?: boolean;
    /**
     * For a sign-up made with Google: Google's id for the account that proved the address, and
     * whether Google is authoritative for it. The buyer's first text turns them into a pending
     * link (linkGoogleAtFirstText), which signs nobody in.
     */
    google?: { sub: string; authoritative: boolean } | undefined;
  },
): Promise<string> {
  const code = newSignUpCode();
  await tx.insert(signups).values({
    codeHash: hashOf(code),
    email: input.email,
    addressHash: input.addressHash,
    holdsPlace: input.holdsPlace === true,
    googleSub: input.google?.sub ?? null,
    googleAuthoritative: input.google ? input.google.authoritative : null,
    expiresAt: new Date(input.now.getTime() + SIGNUP_LIFE_MS),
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
 * claimSignUp, also handing back when the sign-up was made and whether it holds a place. The
 * router uses it under the cap's lock (docs/waitlist.md): a sign-up from an invitation is let in
 * on its own place, and a code that finds no place puts its address on the waitlist from when the
 * sign-up was made. The same rules and the same one update.
 */
export async function claimSignUpWithTime(
  tx: Tx,
  codeAsWritten: string,
  now: Date,
): Promise<ClaimedSignUp | undefined> {
  const code = codeAsWritten.trim().toUpperCase();
  if (!WHOLE_CODE.test(code)) {
    return undefined;
  }
  // Only one text can win this update.
  const [claimed] = await tx
    .update(signups)
    .set({ usedAt: now })
    .where(liveCode(code, now))
    .returning({
      email: signups.email,
      createdAt: signups.createdAt,
      holdsPlace: signups.holdsPlace,
      googleSub: signups.googleSub,
      googleAuthoritative: signups.googleAuthoritative,
    });
  return claimed;
}

/** A sign-up its code has just claimed: what the router needs to make the customer. */
export interface ClaimedSignUp {
  email: string;
  createdAt: Date;
  holdsPlace: boolean;
  /** Set only for a sign-up made with Google. */
  googleSub: string | null;
  googleAuthoritative: boolean | null;
}

/**
 * For a sign-up made with Google, writes a PENDING Google link for the customer its first text
 * has just made, in the router's own owner-role transaction, beside the card (docs/account.md,
 * "Signing in with Google"). Pending, because the texter and the person who signed in to Google
 * are not proved to be one person: it signs nobody in until the buyer allows it from a session a
 * texted link started. When a row with that Google account already exists, for anyone, nothing
 * is written and nothing fails: the customer is new, so the conflict can only be on the account.
 * A typed sign-up writes nothing.
 */
export async function linkGoogleAtFirstText(
  tx: Tx,
  input: { customerId: string; signUp: ClaimedSignUp; now: Date },
): Promise<void> {
  const { googleSub, googleAuthoritative, email } = input.signUp;
  if (googleSub === null || googleSub.length === 0) {
    return;
  }
  await tx
    .insert(googleLinks)
    .values({
      customerId: input.customerId,
      sub: googleSub,
      email,
      emailAuthoritative: googleAuthoritative === true,
      askedAt: input.now,
      allowedAt: null,
    })
    .onConflictDoNothing();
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

/** Removes sign-ups whose day is over. Owner role only. */
export async function sweepSignUps(tx: Tx, now: Date): Promise<void> {
  await tx.delete(signups).where(lt(signups.expiresAt, now));
}
