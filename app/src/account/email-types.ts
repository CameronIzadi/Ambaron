// The seam the website's routes reach signing in by email through (docs/account.md, "Signing in by
// email"). The routes hold the browser's cookies and the session; the door holds the code, its
// limits, its mail and what a right code proves. Nothing here throws for anything a visitor does:
// every answer is one of a closed list, and the page that follows an ask is the same whether or
// not a mail went.

import type { GoogleConnectSession } from "./google-types.js";

/**
 * What a code is for: "signin", proving a typed address opens (or makes) the account it signs in
 * to; "verify", proving the address on a signed-in buyer's card for their own account (the account
 * page's Verify).
 */
export type EmailIntent = "signin" | "verify";

/**
 * What asking for a code answers. "asked": the sealed value of the email cookie, which the route
 * sets (emailCookieName, EMAIL_COOKIE_LIFE_MS) and sends the browser to the code page with,
 * whether a mail went, a limit withheld it, or its outcome is not known. "not_an_address": a typed
 * address that cleanSignUpEmail does not keep; the form is shown again with its error.
 */
export type EmailAsked = { kind: "asked"; cookie: string } | { kind: "not_an_address" };

/**
 * What a typed code did.
 * - "session": signin, the browser is signed in; `secret` goes into the session cookie, and the
 *   email cookie is cleared.
 * - "verified": verify, the address is proved on the buyer's account (now, or it was before).
 * - "wrong": not the code; tries are left. The code page again, with its one error.
 * - "over": the code can no longer be used (expired, used, five wrong tries, a newer one asked
 *   for, a limit withheld its mail), or the cookie names no request this browser may finish.
 * - "taken": verify, the address already opens another buyer's account, or one that cannot be
 *   joined to theirs; nothing was changed.
 * - "has_other": verify, the buyer's account already has another proved address (an account holds
 *   one); nothing was changed.
 * - "closed": the buyer's deletion has closed the door; nobody is signed in.
 */
export type EmailRedeemed =
  | { kind: "session"; secret: string }
  | { kind: "verified" }
  | { kind: "wrong" }
  | { kind: "over" }
  | { kind: "taken" }
  | { kind: "has_other" }
  | { kind: "closed" };

/** What the code page shows for a cookie: the address the code went to, and what it is for. */
export interface EmailPending {
  email: string;
  intent: EmailIntent;
}

/**
 * The door. `enabled` is false unless BUYER_MAIL is set: then the routes draw no email way and
 * answer 404, and anything asked of the door changes nothing (an ask answers "not_an_address" or
 * "no_address", a redeem "over", `pending` undefined). The session given to a verify ask, to
 * `again` and to `redeem` is the route's own live session and nothing a form says; `address` is the
 * visitor's network address as the routes read it (CLIENT_ADDRESS_HEADER), counted for the limits
 * and kept only as a keyed hash.
 */
export interface EmailDoor {
  readonly enabled: boolean;
  /**
   * Asks for a code. "signin" takes the address as typed; "verify" reads the address on the
   * session's buyer's card, never a form's, and answers "no_address" when the card has none that
   * cleanSignUpEmail keeps. `cookie` is the email cookie this browser holds now, if any: when a
   * limit withholds the new mail and that cookie still names an open request for the same
   * address, intent and session, the same cookie is answered, so a code already mailed to this
   * browser still works in it.
   */
  ask(
    input:
      | {
          intent: "signin";
          email: unknown;
          address: string | undefined;
          cookie?: string | undefined;
        }
      | {
          intent: "verify";
          session: GoogleConnectSession;
          address: string | undefined;
          cookie?: string | undefined;
        },
  ): Promise<EmailAsked | { kind: "no_address" }>;
  /** What the code page shows for a cookie: undefined when it names no open request. */
  pending(cookie: string | undefined): Promise<EmailPending | undefined>;
  /**
   * "Send a new code": a new request for the cookie's own address and intent, under the same
   * limits. "over" when the cookie names no request, or (for verify) when `session` is not the
   * cookie's own.
   */
  again(input: {
    cookie: string | undefined;
    address: string | undefined;
    session?: GoogleConnectSession | undefined;
  }): Promise<EmailAsked | { kind: "over" }>;
  /** The typed code against the cookie's request. Verify needs `session`, the cookie's own. */
  redeem(input: {
    cookie: string | undefined;
    code: unknown;
    session?: GoogleConnectSession | undefined;
  }): Promise<EmailRedeemed>;
}
