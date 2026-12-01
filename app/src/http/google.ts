// "Continue with Google": the routes that start Google's flow, take the browser back from it, and
// connect, allow or remove a buyer's Google link from the account page (docs/account.md, "Signing in
// with Google"). They reach the flow and the account's side of it only through GoogleDoor
// (src/account/google-types.ts), and are registered from src/http/account.ts, which hands them the
// session, the session's cookie and the sign-up's answer, so that each is the same code the texted
// link and the typed sign-up use.
//
// Every page here is a private page with no script (src/site/policy.ts). Two answers lead off the
// site, and both to the door's own address exactly: the sign-in's and sign-up's start, a redirect,
// and the connect's page, one plain link, since a redirect after a form's POST would be held by the
// page's form-action. The return from Google is a GET that can sign someone in: the one stated
// exception to "only a button's POST uses something up", because only the browser that holds the
// cookie set at the start can finish it. Nothing of the return's query (the code, the state) is
// logged or written into a page, and every answer of the callback is a redirect or a page with no
// link that carries it.

import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { GOOGLE_COOKIE_LIFE_MS, googleCookieName } from "../account/google.js";
import {
  googleConnectPage,
  googleFailedPage,
  googleHasLinkPage,
  googleNotConnectedPage,
  googlePendingPage,
  googleTakenPage,
} from "../account/google-pages.js";
import type { GoogleDoor, GoogleProof, GoogleSignInAnswer } from "../account/google-types.js";
import { refusedPage } from "../account/pages.js";
import type { Account, Session, SignUpResult } from "../account/service.js";
import { registerPagePath } from "../site/policy.js";

/** The door when Google sign-in is off: nothing is drawn and every route answers 404. */
export const GOOGLE_OFF: GoogleDoor = {
  enabled: false,
  start: () => Promise.reject(new Error("Google sign-in is off")),
  finish: () => Promise.resolve({ kind: "failed", cookie: "clear" }),
  signIn: (): Promise<GoogleSignInAnswer> => Promise.resolve({ kind: "unknown" }),
  ask: () => Promise.reject(new Error("Google sign-in is off")),
  allow: () => Promise.resolve(false),
  remove: () => Promise.resolve(false),
};

/** Where connecting, allowing and removing a link send the buyer back to. */
export const GOOGLE_DONE = "/account#signin";

/** The account page's POST that starts a connect. There is no GET that starts one. */
export const GOOGLE_CONNECT_PATH = "/account/google/connect";

/** A link's id as the account page's forms carry it. Anything else changes nothing. */
const LINK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
 * Sec-Purpose (or the older Purpose). Nothing is started, finished, set or cleared for one.
 */
function isPrefetch(c: Context): boolean {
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
  /** The session the browser's cookie names, if any. */
  sessionOf: (c: Context) => Promise<Session | undefined>;
  /** Sets the session's cookie exactly as the texted link's tap does. */
  setSession: (c: Context, secret: string) => void;
  /** The visitor's network address, for the sign-up limit, as POST /signup reads it. */
  visitorAddress: (c: Context) => string | undefined;
  /** Answers a sign-up's result exactly as POST /signup answers a typed address that was accepted. */
  answerSignUp: (
    c: Context,
    result: Exclude<SignUpResult, { ok: false; reason: "email" }>,
  ) => Response | Promise<Response>;
}

/** The intents a start GET may name, read from `?for=`. Anything else, connect among it, is a 404. */
function intentOf(value: string | undefined): "signin" | "signup" | undefined {
  return value === "signin" || value === "signup" ? value : undefined;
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

  /** The sign-in or sign-up page's button, once Google proved an account. */
  const signInOrUp = async (
    c: Context,
    intent: "signin" | "signup",
    proof: GoogleProof,
  ): Promise<Response> => {
    const answer = await door.signIn(proof);
    switch (answer.kind) {
      case "session":
        deps.setSession(c, answer.secret);
        return c.redirect("/account", 303);
      case "pending":
        return c.html(googlePendingPage());
      case "unknown": {
        if (intent === "signin") {
          return c.html(googleNotConnectedPage());
        }
        // An ordinary sign-up, under the same cap, waitlist and limits as a typed one, whose
        // address came from Google. The address Google proved is never matched against anyone's.
        const result = await deps.account.signUpWithGoogle(proof, deps.visitorAddress(c));
        if (!result.ok && result.reason === "email") {
          // Google's address (or its id) did not pass the sign-up's checks: nothing was stored, and
          // the page says only that Google did not sign the visitor in.
          return c.html(googleFailedPage(), 400);
        }
        return deps.answerSignUp(c, result);
      }
    }
  };

  /**
   * A form of the Sign-in row: a session, then its form token, then the link's id the form names.
   * Whatever the work finds, the buyer goes back to the row, which shows the link as it is now.
   */
  const linkPost =
    (work: (session: Session, linkId: string) => Promise<boolean>) => async (c: Context) => {
      const session = await deps.sessionOf(c);
      if (!session) {
        return c.redirect("/signin", 303);
      }
      const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
      if (!deps.account.formTokenMatches(session, body.form)) {
        return c.html(refusedPage("/account"), 403);
      }
      const linkId = body.link;
      if (typeof linkId === "string" && LINK_ID.test(linkId)) {
        await work(session, linkId);
      }
      return c.redirect(GOOGLE_DONE, 303);
    };

  // A GET on purpose: the button is a plain link, and a form's POST could not be followed by a
  // redirect to Google under the pages' form-action 'self'. Starting changes nothing of anyone's,
  // and it is refused when the browser says another site sent it here or that it is a prefetch.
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
    let started: Awaited<ReturnType<GoogleDoor["start"]>>;
    try {
      started = await door.start(intent);
    } catch (error) {
      console.error(googleRouteFailedLine("GET /auth/google/start", error));
      return c.html(googleFailedPage(), 500);
    }
    setFlowCookie(c, started.cookie);
    // The door's address exactly: nothing the request named is in it.
    return c.redirect(started.redirectTo, 303);
  });

  // "Connect Google" on the account page: a button, a POST with the session's form token, same-site
  // as every POST here. It answers with a small page whose one link goes to Google.
  app.post(GOOGLE_CONNECT_PATH, async (c) => {
    const session = await deps.sessionOf(c);
    if (!session) {
      return c.redirect("/signin", 303);
    }
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    if (!deps.account.formTokenMatches(session, body.form)) {
      return c.html(refusedPage("/account"), 403);
    }
    if (!session.byTextedLink) {
      // Only a session a texted link started may connect a Google account. The page offers none
      // to any other; the return's ask refuses one too.
      return c.redirect(GOOGLE_DONE, 303);
    }
    try {
      const link = await deps.account.googleLinkOf(session.customerId);
      if (link.state === "pending" || link.state === "allowed") {
        // One link a customer, never replaced: the buyer disconnects the one there first.
        return c.html(googleHasLinkPage(), 409);
      }
      const started = await door.start("connect", {
        customerId: session.customerId,
        sessionId: session.id,
      });
      setFlowCookie(c, started.cookie);
      return c.html(googleConnectPage(started.redirectTo));
    } catch (error) {
      console.error(googleRouteFailedLine(`POST ${GOOGLE_CONNECT_PATH}`, error));
      return c.html(googleFailedPage(), 500);
    }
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
        // browser's live session, a texted link started it, and it is the same customer's.
        const session = await deps.sessionOf(c);
        if (
          !session ||
          back.connect === undefined ||
          session.id !== back.connect.sessionId ||
          session.customerId !== back.connect.customerId ||
          !session.byTextedLink
        ) {
          return c.html(googleFailedPage(), 400);
        }
        switch (await door.ask(back.connect, back.proof)) {
          case "asked":
            return c.redirect(GOOGLE_DONE, 303);
          case "taken":
            return c.html(googleTakenPage(), 409);
          case "has_link":
            return c.html(googleHasLinkPage(), 409);
          case "no_session":
            return c.html(googleFailedPage(), 400);
        }
      }
      return await signInOrUp(c, back.intent === "signup" ? "signup" : "signin", back.proof);
    } catch (error) {
      console.error(googleRouteFailedLine("GET /auth/google/callback", error));
      return c.html(googleFailedPage(), 500);
    }
  });

  // Allow needs a session a texted link started, here and again in the service against the
  // session's row; it names the link the page showed.
  app.post(
    "/account/google/allow",
    linkPost(async (session, linkId) =>
      session.byTextedLink
        ? door.allow({ customerId: session.customerId, sessionId: session.id, linkId })
        : false,
    ),
  );
  app.post(
    "/account/google/remove",
    linkPost((session, linkId) => door.remove({ customerId: session.customerId, linkId })),
  );
}
