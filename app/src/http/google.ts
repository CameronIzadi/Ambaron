// "Continue with Google": the routes that start Google's flow, take the browser back from it, and
// disconnect a buyer's Google account from the account's Account view (docs/account.md, "Signing in with
// Google"). They reach the flow and the account's side of it only through GoogleDoor
// (src/account/google-types.ts), and are registered from src/http/account.ts, which hands them the
// session and the session's cookie, so that each is the same code the texted link uses.
//
// Every page here is a private page with no script (src/site/policy.ts). One answer leads off the
// site, to the door's own address exactly: the start's redirect, for the sign-in and sign-up pages'
// "Continue with Google" and for the account page's "Connect Google" alike. The return from Google
// is a GET that can sign someone in: the one stated exception to "only a button's POST uses
// something up", because only the browser that holds the cookie set at the start can finish it.
// Nothing of the return's query (the code, the state) is logged or written into a page, and every
// answer of the callback is a redirect or a page with no link that carries it.

import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { viewPath } from "../account/account-frame.js";
import { GOOGLE_COOKIE_LIFE_MS, googleCookieName } from "../account/google.js";
import { googleFailedPage, googleTakenPage } from "../account/google-pages.js";
import type {
  GoogleConnectSession,
  GoogleDoor,
  GoogleIntent,
  GoogleSignInAnswer,
} from "../account/google-types.js";
import { refusedPage } from "../account/pages.js";
import type { Account, Session } from "../account/service.js";
import { registerPagePath } from "../site/policy.js";

/** The door when Google sign-in is off: nothing is drawn and every route answers 404. */
export const GOOGLE_OFF: GoogleDoor = {
  enabled: false,
  start: () => Promise.reject(new Error("Google sign-in is off")),
  finish: () => Promise.resolve({ kind: "failed", cookie: "clear" }),
  signIn: (): Promise<GoogleSignInAnswer> => Promise.reject(new Error("Google sign-in is off")),
  connect: () => Promise.reject(new Error("Google sign-in is off")),
  disconnect: () => Promise.resolve(false),
};

/** The Account view (src/account/account-page.ts), where the Sign-in card and Disconnect are. */
const ACCOUNT_VIEW = viewPath("details");

/** Where connecting and disconnecting send the buyer back to: the Account view's Sign-in card. */
export const GOOGLE_DONE = `${ACCOUNT_VIEW}#signin`;

/**
 * Where Disconnect sends a browser whose own session went with the Google account: the sign-in
 * page, which reads this query and shows one fixed sentence above its form.
 */
export const GOOGLE_DISCONNECTED = "/signin?google=disconnected";

/** The Account view's POST that disconnects the buyer's Google account. */
export const GOOGLE_DISCONNECT_PATH = "/account/google/disconnect";

/** A Google account's id as the Disconnect form carries it. Anything else changes nothing. */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one line logged when a call of these routes throws. It names the route as written here and
 * the error's class, never the error's words and never anything of the request: the query of the
 * return from Google holds its code and its state.
 */
export function googleRouteFailedLine(route: string, error: unknown): string {
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  return `google: ${route} failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`;
}

/**
 * The flow's cookie's attributes, the same when it is set and when it is cleared, so that every
 * browser takes the clearing for the same cookie: HttpOnly, SameSite=Lax, Path=/, and Secure
 * exactly when the site is https (where the name carries the __Host- prefix).
 */
function flowCookieOptions(secure: boolean) {
  return { httpOnly: true, sameSite: "Lax" as const, path: "/", secure };
}

/** Clears the flow's cookie, with the attributes it was set with. */
export function clearGoogleCookie(c: Context, baseUrl: string): void {
  const secure = /^https:\/\//i.test(baseUrl);
  deleteCookie(c, googleCookieName(baseUrl), flowCookieOptions(secure));
}

/**
 * A request the browser made ahead of the visitor, to have the page ready: a prefetch says so in
 * Sec-Purpose (or the older Purpose). Nothing is started, finished, set, cleared or made for one.
 */
export function isPrefetch(c: Context): boolean {
  return [c.req.header("sec-purpose"), c.req.header("purpose")].some(
    (value) => value !== undefined && /prefetch/i.test(value),
  );
}

/**
 * A navigation the browser says came from another site (Sec-Fetch-Site present and not
 * same-origin, same-site or none, which a typed address or a bookmark sends).
 */
function isCrossSite(c: Context): boolean {
  const site = c.req.header("sec-fetch-site");
  return site !== undefined && !["same-origin", "same-site", "none"].includes(site.toLowerCase());
}

/** What src/http/account.ts hands these routes: its own code for what they share with it. */
export interface GoogleHttpDeps {
  door: GoogleDoor;
  account: Account;
  baseUrl: string;
  /** Whether the site is https: the cookie is Secure and __Host- exactly then. */
  secure: boolean;
  /** The buyer's session the browser's cookie names, if any: never a Google account's with no phone. */
  sessionOf: (c: Context) => Promise<Session | undefined>;
  /** Sets the session's cookie exactly as the texted link's tap does. */
  setSession: (c: Context, secret: string) => void;
}

/** The intents a start GET may name, read from `?for=`. Anything else is a 404. */
function intentOf(value: string | undefined): GoogleIntent | undefined {
  return value === "signin" || value === "signup" || value === "connect" ? value : undefined;
}

/** Adds the Google routes. With the door off no route is added, so each answers the app's 404. */
export function registerGoogle(app: Hono, deps: GoogleHttpDeps): void {
  const { door, secure } = deps;
  const cookieName = googleCookieName(deps.baseUrl);
  // The path's class is recorded whether or not the door is on: its answers are private pages.
  registerPagePath(app, "/auth/google/*", "private", {
    baseUrl: deps.baseUrl,
    refused: () => refusedPage("/signin"),
  });
  if (!door.enabled) {
    return;
  }

  const setFlowCookie = (c: Context, value: string): void => {
    setCookie(c, cookieName, value, {
      ...flowCookieOptions(secure),
      // The same life the sealed value carries, so the browser drops the cookie when it lapses.
      maxAge: GOOGLE_COOKIE_LIFE_MS / 1000,
    });
  };
  const clearFlowCookie = (c: Context): void => {
    deleteCookie(c, cookieName, flowCookieOptions(secure));
  };

  // A GET on purpose: every button is a plain link, and a form's POST could not be followed by a
  // redirect to Google under the pages' form-action 'self'. Starting changes nothing of anyone's,
  // and it is refused when the browser says another site sent it here or that it is a prefetch:
  // that matters most for a connect, which another site must never start in a buyer's session.
  app.get("/auth/google/start", async (c) => {
    const intent = intentOf(c.req.query("for"));
    if (intent === undefined) {
      return c.notFound();
    }
    if (c.req.method === "HEAD") {
      // Hono routes a HEAD here as a GET. A HEAD carries no page and is followed by nothing, so it
      // starts no flow and sets no cookie.
      return c.body(null, 200);
    }
    if (isPrefetch(c)) {
      return c.body(null, 204);
    }
    if (isCrossSite(c)) {
      // Another site cannot start a flow in this browser: the visitor presses the button here.
      return c.redirect("/signin", 303);
    }
    let connect: GoogleConnectSession | undefined;
    if (intent === "connect") {
      // A buyer's own session, and only one with no Google account yet: one a customer, never
      // replaced. The flow is bound to this very session, which alone may finish it.
      const session = await deps.sessionOf(c);
      if (!session) {
        return c.redirect("/signin", 303);
      }
      try {
        if ((await deps.account.googleAccountOf(session.customerId)).state === "connected") {
          return c.redirect(GOOGLE_DONE, 303);
        }
      } catch (error) {
        console.error(googleRouteFailedLine("GET /auth/google/start", error));
        return c.html(googleFailedPage(), 500);
      }
      connect = { customerId: session.customerId, sessionId: session.id };
    }
    let started: Awaited<ReturnType<GoogleDoor["start"]>>;
    try {
      started = await door.start(intent, connect);
    } catch (error) {
      console.error(googleRouteFailedLine("GET /auth/google/start", error));
      return c.html(googleFailedPage(), 500);
    }
    setFlowCookie(c, started.cookie);
    // The door's address exactly: nothing the request named is in it.
    return c.redirect(started.redirectTo, 303);
  });

  app.get("/auth/google/callback", async (c) => {
    if (c.req.method === "HEAD" || isPrefetch(c)) {
      // Routed here as a GET. A HEAD or a prefetch finishes nothing: the cookie is left as it is
      // and the door is not asked, so the browser's own GET can still finish the flow it started.
      return c.body(null, c.req.method === "HEAD" ? 200 : 204);
    }
    const cookie = getCookie(c, cookieName);
    const query = new URL(c.req.url).searchParams;
    // Cleared only once the return is known to be this cookie's flow (or the cookie is no use):
    // a return for another flow leaves it for that flow. Once cleared, it stays cleared whatever
    // follows, a thrown error included.
    try {
      const back = await door.finish({ cookie, query });
      if (back.kind === "failed") {
        if (back.cookie === "clear") {
          clearFlowCookie(c);
        }
        return c.html(googleFailedPage(), 400);
      }
      clearFlowCookie(c);
      if (back.intent === "connect") {
        // Only the very session that started the connect may finish it, and only while it is this
        // browser's live session and the same buyer's.
        const session = await deps.sessionOf(c);
        if (
          !session ||
          back.connect === undefined ||
          session.id !== back.connect.sessionId ||
          session.customerId !== back.connect.customerId
        ) {
          return c.html(googleFailedPage(), 400);
        }
        switch (await door.connect(back.connect, back.proof)) {
          case "connected":
          case "has_google":
            // Either way the Sign-in row shows the buyer's one Google account as it is now.
            return c.redirect(GOOGLE_DONE, 303);
          case "taken":
            return c.html(googleTakenPage(), 409);
          case "no_session":
            return c.html(googleFailedPage(), 400);
        }
      }
      // The sign-in page's button and the sign-up page's alike: the Google account is made or
      // found by Google's id, and this browser is signed in to it.
      const answer = await door.signIn(back.proof);
      if (answer.kind === "closed") {
        return c.html(googleFailedPage(), 400);
      }
      deps.setSession(c, answer.secret);
      return c.redirect("/account", 303);
    } catch (error) {
      console.error(googleRouteFailedLine("GET /auth/google/callback", error));
      return c.html(googleFailedPage(), 500);
    }
  });

  // Disconnect: a buyer's session, its form token, and the account's id the page showed. Every
  // session that Google account started ends with it, this browser's own among them when it was
  // signed in with Google: then there is no account page to go back to.
  app.post(GOOGLE_DISCONNECT_PATH, async (c) => {
    const session = await deps.sessionOf(c);
    if (!session) {
      return c.redirect("/signin", 303);
    }
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    if (!deps.account.formTokenMatches(session, body.form)) {
      return c.html(refusedPage(ACCOUNT_VIEW), 403);
    }
    const accountId = body.account;
    if (typeof accountId !== "string" || !ACCOUNT_ID.test(accountId)) {
      return c.redirect(GOOGLE_DONE, 303);
    }
    await door.disconnect({ customerId: session.customerId, accountId });
    return (await deps.sessionOf(c))
      ? c.redirect(GOOGLE_DONE, 303)
      : c.redirect(GOOGLE_DISCONNECTED, 303);
  });
}
