// What every writer of a Google account shares (docs/account.md, "Signing in with Google"): the
// two lifetimes and the one lock. The writers are src/account/service.ts (a sign-in makes or finds
// the row; Connect Google and Disconnect; the code a signed-in Google account is shown),
// src/account/google-connect.ts (the question on the phone and the YES that ties a phone) and
// the router, which only records that a text carried one of an account's codes.

import type { Tx } from "../db/client.js";
import { lockKey } from "../db/queries.js";

/**
 * How long a code shown to a signed-in Google account works. Minutes, not the day a typed
 * sign-up's code has: this code can tie a phone to an account a browser is signed in to, so it
 * follows the codes of that kind (RFC 8628, section 5.4: short enough "to limit the usability of
 * a code obtained for phishing"; Microsoft's device code lives 15 minutes).
 */
export const GOOGLE_CODE_LIFE_MS = 15 * 60_000;

/**
 * How many codes one Google account may be shown in a day. A code is made at each load of "One
 * step left", and a used or lapsed one is kept for a day (so that it is still known as a code and
 * never stored in a text), so without a limit one account could fill the table. An honest person
 * loads the page a handful of times.
 */
export const GOOGLE_CODES_PER_DAY = 30;

/** How long the phone has to answer YES to the question that names the Google account. */
export const GOOGLE_QUESTION_LIFE_MS = 15 * 60_000;

const GOOGLE_ACCOUNTS_LOCK = "ambaron google accounts";

/**
 * The one lock every step that ties a Google account to a customer, or unties it, takes: before
 * the buyer's own lock, and never with another customer's lock, so two buyers' steps take turns
 * and nothing waits in a circle. Connecting Google is rare, so one lock for all costs nothing.
 * The router does not take it: it records a question with one conditional update, and the tie
 * checks everything again under this lock. Every step that takes it and changes a sign-up's row
 * (the phone's YES and Connect Google, which end the account's codes; Disconnect, which removes
 * them; the account's sweep) takes the cap's lock just before it, as every changer of a sign-up's
 * row does: a text's ingest claims a code's row under the cap's lock and then writes the account's
 * row, so a tie that wrote the account's row first and then waited for that code's row would wait
 * in a circle with it. The question on the phone changes no code's row and takes this lock alone.
 * Nothing may take this lock and then the cap's.
 */
export async function lockGoogleAccounts(tx: Tx): Promise<void> {
  await lockKey(tx, GOOGLE_ACCOUNTS_LOCK);
}
