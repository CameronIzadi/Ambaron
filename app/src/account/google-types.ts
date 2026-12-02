// The seam between Google sign-in's two halves (docs/account.md, "Signing in with Google"): the
// flow and the account's side of it (src/account/google.ts, src/account/service.ts), and the
// routes and pages (src/http/, src/account/google-pages.ts). The routes reach both only through
// GoogleDoor.
//
// The rule everything here keeps: the first "Continue with Google" makes the account and signs
// that browser in, and every later one signs in. A Google account is found by Google's own id for
// it and by nothing else: an address Google proves is never matched against anyone's address to
// find an account. A phone is tied to a Google account by the buyer's own text and their YES on
// that phone (src/account/google-connect.ts), never by a page.

/** Which button started the flow. "connect" is the account page's, and needs a buyer's session. */
export type GoogleIntent = "signin" | "signup" | "connect";

/** What Google proved, and nothing more of the Google account than this is ever kept. */
export interface GoogleProof {
  /** Google's own id for the account: the key. Never the address. */
  sub: string;
  /** The address Google says is verified, cleaned and capped as a typed one is. */
  email: string;
  /** Google is authoritative for the address: it ends in @gmail.com, or the hd claim is set. */
  authoritative: boolean;
}

/**
 * The one session that started a connect, and the only one that may finish it: the session row's
 * id and its customer, both from the session and from nowhere else.
 */
export interface GoogleConnectSession {
  customerId: string;
  sessionId: string;
}

/** What the start sends back: where to send the browser, and the cookie that binds it. */
export interface GoogleStart {
  /** Google's authorisation address, with state, nonce and the PKCE challenge. */
  redirectTo: string;
  /** The sealed value of the short-lived cookie. Holds state, nonce, verifier and the intent. */
  cookie: string;
}

/** How the return from Google ended. */
export type GoogleReturn =
  | {
      kind: "proved";
      intent: GoogleIntent;
      /** For "connect", and only for it: the session that started the flow. */
      connect: GoogleConnectSession | undefined;
      proof: GoogleProof;
    }
  /**
   * Nothing was proved: no cookie or a stale one, a state that does not match, Google's own
   * error or the visitor's refusal, a token the library or our own checks refused, or an address
   * Google does not call verified. One answer for all of them: the page never says which.
   * `cookie` says what becomes of the flow's cookie: "keep" only when the return's state is not
   * the cookie's, so that the flow the cookie belongs to can still finish; "clear" otherwise.
   */
  | { kind: "failed"; cookie: "clear" | "keep" };

/**
 * What "Continue with Google" on the sign-in or the sign-up page did with a proved Google
 * account. Both pages get the same answer: a Google account not seen before is made, and one seen
 * before is found, by Google's id alone.
 */
export type GoogleSignInAnswer =
  /** The account exists now and this browser is signed in to it: a new session's secret. */
  | { kind: "session"; secret: string }
  /**
   * The Google account is a buyer's whose deletion has closed the door (docs/deletion.md): it
   * signs nobody in and nothing is made.
   */
  | { kind: "closed" };

/**
 * What a connect's return did, for the buyer's session that started it:
 * "connected", the Google account is this buyer's from now on (made now, or one that had no
 * phone yet); "taken", it is another buyer's; "has_google", this buyer already has a Google
 * account; "no_session", the session that started it is no longer live. Only "connected" writes.
 */
export type GoogleConnectAnswer = "connected" | "taken" | "has_google" | "no_session";

/** The account page's Sign-in row. `id` is what the Disconnect form names. */
export type GoogleAccountView =
  | { state: "off" }
  | { state: "none" }
  | { state: "connected"; id: string; email: string; authoritative: boolean };

/**
 * The step a signed-in Google account with no phone yet is shown ("One step left"): the address
 * it is signed in with, and a sign-up code made for this load of the page. The code is kept
 * nowhere but as a hash, works once and lives GOOGLE_CODE_LIFE_MS. `limit` when the account has
 * been shown GOOGLE_CODES_PER_DAY codes in the last day: no code is made, and the page says so.
 */
export type GooglePhoneStep = { email: string; code: string } | { email: string; limit: true };

export interface GoogleDoor {
  /** False unless both settings are given: no button is drawn and the routes answer 404. */
  readonly enabled: boolean;
  /** Starts the flow. `connect` is the session's, given exactly when the intent is "connect". */
  start(intent: GoogleIntent, connect?: GoogleConnectSession): Promise<GoogleStart>;
  /** Ends it: the cookie as the browser sent it, and the query Google sent the browser back with. */
  finish(input: { cookie: string | undefined; query: URLSearchParams }): Promise<GoogleReturn>;
  /** Signs a proved Google account in, making its account when Google's id is new. */
  signIn(proof: GoogleProof): Promise<GoogleSignInAnswer>;
  /** Makes a proved Google account the buyer's whose session started the connect. */
  connect(session: GoogleConnectSession, proof: GoogleProof): Promise<GoogleConnectAnswer>;
  /** Removes the buyer's Google account with this id, and every session it started. */
  disconnect(input: { customerId: string; accountId: string }): Promise<boolean>;
}
