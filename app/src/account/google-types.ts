// The seam between Google sign-in's two halves (docs/account.md, "Signing in with Google"): the
// flow and the account's side of it (src/account/google.ts, src/account/service.ts), and the
// routes and pages (src/http/, src/account/google-pages.ts). The routes reach both only through
// GoogleDoor.
//
// The rule everything here keeps: a Google account signs in to an Ambaron account only after the
// buyer allowed it from inside a session that a texted link started. An address Google proves is
// never matched against anyone's address to find an account.

/** Which button started the flow. "connect" is the account page's, and needs a session. */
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

/** What a proved Google account may do, asked when it is not connecting from a session. */
export type GoogleSignInAnswer =
  /** Allowed on an account: a new session's secret, for the cookie. */
  | { kind: "session"; secret: string }
  /** Asked for on an account and not yet allowed there. Signs nobody in. */
  | { kind: "pending" }
  /** On no account. */
  | { kind: "unknown" };

/**
 * What a connect's return did: "asked" wrote a pending link; "taken", the Google account is
 * allowed on another customer; "has_link", the customer already has a link, pending or allowed;
 * "no_session", the session that started it is no longer live, or a texted link did not start
 * it. Only "asked" writes anything.
 */
export type GoogleAskAnswer = "asked" | "taken" | "has_link" | "no_session";

/** The account page's row. `id` is what the row's forms name. */
export type GoogleLinkView =
  | { state: "off" }
  | { state: "none" }
  | { state: "pending"; id: string; email: string }
  | { state: "allowed"; id: string; email: string; authoritative: boolean };

export interface GoogleDoor {
  /** False unless both settings are given: no button is drawn and the routes answer 404. */
  readonly enabled: boolean;
  /** Starts the flow. `connect` is the session's, given exactly when the intent is "connect". */
  start(intent: GoogleIntent, connect?: GoogleConnectSession): Promise<GoogleStart>;
  /** Ends it: the cookie as the browser sent it, and the query Google sent the browser back with. */
  finish(input: { cookie: string | undefined; query: URLSearchParams }): Promise<GoogleReturn>;
  /** Signs a proved Google account in when, and only when, it is allowed on an account. */
  signIn(proof: GoogleProof): Promise<GoogleSignInAnswer>;
  /**
   * Records, for the session that started the connect, that this Google account asked to sign
   * in: a pending link, written only when the customer has no link at all.
   */
  ask(session: GoogleConnectSession, proof: GoogleProof): Promise<GoogleAskAnswer>;
  /**
   * Allows the customer's pending link with this id, from a live session a texted link started.
   * False when nothing was allowed.
   */
  allow(input: { customerId: string; sessionId: string; linkId: string }): Promise<boolean>;
  /** Removes the customer's link with this id, pending or allowed. False when there is none. */
  remove(input: { customerId: string; linkId: string }): Promise<boolean>;
}
