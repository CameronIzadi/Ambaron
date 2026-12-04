// What every kind of account on the website shares (docs/account.md, "One account, two ways to
// prove it"): an account is one thing whether "Continue with Google" or a code mailed to an
// address opened it, and a phone is tied to it the same way. Google's own seam is
// src/account/google-types.ts; this file is what is not Google's.

/**
 * The step a signed-in account with no phone yet is shown ("One step left"): the address it is
 * signed in with (accountAddress), and a sign-up code made for this load of the page. The code is
 * kept nowhere but as a hash, works once and lives GOOGLE_CODE_LIFE_MS. `limit` when the account
 * has been shown GOOGLE_CODES_PER_DAY codes in the last day: no code is made, and the page says so.
 */
export type PhoneStep = { email: string; code: string } | { email: string; limit: true };

/**
 * The address an account is shown and named by: the address a mailed code proved, else the address
 * Google proved. Undefined only for a row that has neither, which the database refuses
 * (google_accounts_identity_check). Every page and text that names an account names it by this.
 */
export function accountAddress(account: {
  provedEmail: string | null;
  googleEmail: string | null;
}): string | undefined {
  return account.provedEmail ?? account.googleEmail ?? undefined;
}

/**
 * What a sign-in by an address a mailed code has just proved did (Account.emailSignIn): the account
 * exists now and this browser is signed in to it, or the account is a buyer's whose deletion has
 * closed the door (docs/deletion.md), and then nobody is signed in and nothing is made or changed.
 */
export type EmailSignInAnswer = { kind: "session"; secret: string } | { kind: "closed" };

/**
 * What proving the address on a signed-in buyer's card did (Account.proveForBuyer, the account
 * page's Verify): "proved", the address is proved on the buyer's account from now on (on the
 * account they had, on one that had no buyer yet and is now theirs, or on one made now);
 * "already", it was proved on their account before; "has_other", their account has another proved
 * address, and an account holds one; "taken", the address is proved on another buyer's account, or
 * on an account that cannot be joined to theirs, or Google is authoritative for it on another
 * buyer's account; "no_session", the session is no longer live or its buyer's deletion has closed
 * the door. Only "proved" writes.
 */
export type ProveAnswer = "proved" | "already" | "has_other" | "taken" | "no_session";
