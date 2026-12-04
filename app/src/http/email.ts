// Signing in by email: the routes in front of the email door (src/account/email-types.ts;
// docs/account.md, "Signing in by email"). They are registered from src/http/account.ts, which
// hands them the session and its cookie, and only while the door is on (BUYER_MAIL): with it off
// none of these paths is registered and each answers the app's 404, and the sign-up and sign-in
// forms are what they were before.
//
// What they answer: the code page for the browser's own request (`GET /signin/code`), the typed
// code (`POST /signin/code`), "Send a new code" (`POST /signin/code/again`), the account's Verify
// (`POST /account/email/verify`), and the texted link's own page (`/signin/phone`). The sign-up and
// sign-in forms' POSTs ask through `ask` below, from src/http/account.ts.
//
// Every page is a private page with no script (src/site/policy.ts), and a POST from another site
// is refused there before anything here runs. Nothing a visitor typed, no code, cookie or network
// address is logged, written into an address, or written into a page but the address the code
// went to, escaped, and only to the browser whose cookie names it. The answer to an ask is the same
// whether or not a mail went (the door's rule): a redirect to the code page and a fresh cookie.

import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { viewPath } from "../account/account-frame.js";
import { EMAIL_VERIFY_PATH } from "../account/account-page.js";
import {
  EMAIL_CODE_AGAIN_PATH,
  EMAIL_CODE_PATH,
  emailClosedPage,
  emailCodeOverPage,
  emailCodePage,
  emailHasOtherPage,
  emailTakenPage,
} from "../account/email-code-page.js";
import { EMAIL_COOKIE_LIFE_MS, emailCookieName } from "../account/email-door.js";
import type { EmailDoor, EmailIntent } from "../account/email-types.js";
import type { GoogleConnectSession } from "../account/google-types.js";
import { refusedPage, signInAskedPage, signInPhoneForm } from "../account/pages.js";
import { normaliseUsPhone } from "../account/phone.js";
import type { Account, Session } from "../account/service.js";
import { cleanSignUpEmail } from "../account/signups.js";
import { registerPagePath } from "../site/policy.js";

/** The texted link's own page while signing in by email is on: /signin's phone form, moved. */
export const SIGNIN_PHONE_PATH = "/signin/phone";

/** The Account view, where Verify is, and where a verify's answers go back to. */
const DETAILS = viewPath("details");

/** What src/http/account.ts hands these routes: its own code for what they share with it. */
export interface EmailHttpDeps {
  door: EmailDoor;
  account: Account;
  baseUrl: string;
  /** Whether the site is https: the cookie is Secure and __Host- exactly then. */
  secure: boolean;
  /** The buyer's session the browser's cookie names, if any. */
  sessionOf: (c: Context) => Promise<Session | undefined>;
  /** The buyer's session, or where a browser with none goes instead (src/http/account.ts). */
  buyerOr: (c: Context) => Promise<Session | Response>;
  /** Sets the session's cookie exactly as the texted link's tap does. */
  setSession: (c: Context, secret: string) => void;
  /** The visitor's network address for the limits (clientAddress in src/http/account.ts). */
  addressOf: (c: Context) => string | undefined;
}

/** What the sign-up and sign-in forms' POSTs call while the door is on. */
export interface EmailRoutes {
  /**
   * Asks for a code for a typed address: a redirect to the code page with the email cookie set, or
   * `again()`, the form with its error and 400, when what was typed is not an address.
   */
  ask(c: Context, typed: string | undefined, again: () => string): Promise<Response>;
  /** Clears the email cookie, with the attributes it was set with: on sign-out. */
  clear(c: Context): void;
}

/**
 * The email cookie's attributes, the same when it is set and when it is cleared, so that every
 * browser takes the clearing for the same cookie.
 */
function cookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "Lax" as const, path: "/", secure };
}

/** The whole posted form, read to its end. A body that cannot be read is an empty form. */
function postedForm(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

/** One named field of a form already read, when it is a plain string. */
function fieldOf(form: Record<string, unknown>, name: string): string | undefined {
  const value = form[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * Adds the routes. Called only while the door is on; the paths are registered here, before their
 * routes, except Verify's, which src/http/account.ts registers before "/account/*" so that its
 * refusal goes back to the Account view.
 */
export function registerEmail(app: Hono, deps: EmailHttpDeps): EmailRoutes {
  const { door, account, secure } = deps;
  const cookieName = emailCookieName(deps.baseUrl);

  registerPagePath(app, "/signin/*", "private", {
    baseUrl: deps.baseUrl,
    refused: () => refusedPage("/signin"),
  });

  const setEmailCookie = (c: Context, value: string): void => {
    setCookie(c, cookieName, value, {
      ...cookieOptions(secure),
      maxAge: EMAIL_COOKIE_LIFE_MS / 1000,
    });
  };
  const clear = (c: Context): void => {
    deleteCookie(c, cookieName, cookieOptions(secure));
  };

  /**
   * The session a code-page form may act with: the buyer's, and only when the form carries that
   * session's own token. Verify's page draws the token into both its forms; a sign-in's draws none,
   * and needs no session. "refused": the form carries a token that is not this session's.
   */
  const actingSession = async (
    c: Context,
    posted: Record<string, unknown>,
  ): Promise<GoogleConnectSession | undefined | "refused"> => {
    const token = fieldOf(posted, "form");
    if (token === undefined) {
      return undefined;
    }
    const session = await deps.sessionOf(c);
    if (session === undefined) {
      // Signed out since the page was drawn: a verify's door answers "over" with no session.
      return undefined;
    }
    if (!account.formTokenMatches(session, token)) {
      return "refused";
    }
    return { customerId: session.customerId, sessionId: session.id };
  };

  /** "That code can no longer be used", with the cookie cleared. */
  const over = (c: Context, intent: EmailIntent): Response | Promise<Response> => {
    clear(c);
    return c.html(emailCodeOverPage(intent), 410);
  };

  // The texted link's own page: today's /signin, moved, and its one fixed answer.
  app.get(SIGNIN_PHONE_PATH, (c) => c.html(signInPhoneForm()));
  app.post(SIGNIN_PHONE_PATH, async (c) => {
    const phone = normaliseUsPhone(fieldOf(await postedForm(c), "phone"));
    if (phone !== undefined) {
      // Not waited for, as at /signin: the answer is the same page, sent as fast, whatever happened.
      account.requestLink(phone);
    }
    return c.html(signInAskedPage(SIGNIN_PHONE_PATH));
  });

  // The code page for the request this browser's cookie names. Reading it changes nothing, so a
  // HEAD or a prefetch is answered as a GET is.
  app.get(EMAIL_CODE_PATH, async (c) => {
    const pending = await door.pending(getCookie(c, cookieName));
    if (pending === undefined) {
      return c.redirect("/signin", 303);
    }
    if (pending.intent === "signin") {
      return c.html(emailCodePage({ email: pending.email, intent: "signin" }));
    }
    // Verify: only for a signed-in buyer whose card carries the address, so a browser signed in as
    // someone else since is never shown the earlier buyer's address.
    const session = await deps.sessionOf(c);
    if (session === undefined) {
      return c.redirect("/signin", 303);
    }
    const facts = await account.settings(session.customerId);
    if (cleanSignUpEmail(facts?.email)?.toLowerCase() !== pending.email.toLowerCase()) {
      return c.redirect(DETAILS, 303);
    }
    return c.html(
      emailCodePage({ email: pending.email, intent: "verify", formToken: session.formToken }),
    );
  });

  // The typed code. The whole form is read first, and the session only after it, so a sender that
  // holds its body back cannot keep a session read before a sign-out alive past it.
  app.post(EMAIL_CODE_PATH, async (c) => {
    const posted = await postedForm(c);
    const cookie = getCookie(c, cookieName);
    const session = await actingSession(c, posted);
    if (session === "refused") {
      return c.html(refusedPage(DETAILS), 403);
    }
    // What the page shows again after a wrong code, read before the code is tried.
    const pending = await door.pending(cookie);
    const intent: EmailIntent = pending?.intent ?? (session ? "verify" : "signin");
    const answer = await door.redeem({ cookie, code: fieldOf(posted, "code"), session });
    switch (answer.kind) {
      case "session":
        clear(c);
        deps.setSession(c, answer.secret);
        return c.redirect("/account", 303);
      case "verified":
        clear(c);
        return c.redirect(DETAILS, 303);
      case "wrong": {
        if (pending === undefined) {
          return over(c, intent);
        }
        const formToken =
          pending.intent === "verify" ? (await deps.sessionOf(c))?.formToken : undefined;
        return c.html(
          emailCodePage({
            email: pending.email,
            intent: pending.intent,
            formToken,
            problem: "code",
          }),
          422,
        );
      }
      case "over":
        return over(c, intent);
      case "taken":
        clear(c);
        return c.html(emailTakenPage(), 409);
      case "has_other":
        clear(c);
        return c.html(emailHasOtherPage(), 409);
      case "closed":
        clear(c);
        return c.html(emailClosedPage(), 403);
    }
  });

  // "Send a new code": a new request for the cookie's own address and intent, under the same limits.
  app.post(EMAIL_CODE_AGAIN_PATH, async (c) => {
    const posted = await postedForm(c);
    const cookie = getCookie(c, cookieName);
    const session = await actingSession(c, posted);
    if (session === "refused") {
      return c.html(refusedPage(DETAILS), 403);
    }
    const answer = await door.again({ cookie, address: deps.addressOf(c), session });
    if (answer.kind !== "asked") {
      return over(c, session ? "verify" : "signin");
    }
    setEmailCookie(c, answer.cookie);
    return c.redirect(EMAIL_CODE_PATH, 303);
  });

  // The Account view's Verify: a code to the address on the session's buyer's card, never a form's.
  app.post(EMAIL_VERIFY_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await deps.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(DETAILS), 403);
    }
    const answer = await door.ask({
      intent: "verify",
      session: { customerId: session.customerId, sessionId: session.id },
      address: deps.addressOf(c),
      cookie: getCookie(c, cookieName),
    });
    if (answer.kind !== "asked") {
      // No address on the card that a code can be sent to: the view, as it was.
      return c.redirect(DETAILS, 303);
    }
    setEmailCookie(c, answer.cookie);
    return c.redirect(EMAIL_CODE_PATH, 303);
  });

  return {
    ask: async (c, typed, again) => {
      const answer = await door.ask({
        intent: "signin",
        email: typed,
        address: deps.addressOf(c),
        cookie: getCookie(c, cookieName),
      });
      if (answer.kind !== "asked") {
        return c.html(again(), 400);
      }
      setEmailCookie(c, answer.cookie);
      return c.redirect(EMAIL_CODE_PATH, 303);
    },
    clear,
  };
}
