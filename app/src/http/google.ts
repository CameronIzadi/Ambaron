// "Continue with Google": the routes that start Google's flow, take the browser back from it, and
// allow or remove a buyer's Google link from the account page (docs/account.md, "Signing in with
// Google"). They reach the flow and the account's side of it only through GoogleDoor
// (src/account/google-types.ts), and are registered from src/http/account.ts, which hands them the
// session, the session's cookie and the sign-up's answer, so that each is the same code the texted
// link and the typed sign-up use.
//
// Every page here is a private page with no script (src/site/policy.ts). The one answer that leaves
// the site is the start's redirect to Google, whose Location is the door's address exactly. The
// return from Google is a GET that can sign someone in: the one stated exception to "only a button's
// POST uses something up", because only the browser that holds the cookie set at the start can
// finish it. Nothing of the return's query (the code, the state) is logged or written into a page,
// and every answer of the callback is a redirect or a page with no link that carries it.

import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { GOOGLE_COOKIE_LIFE_MS, googleCookieName } from "../account/google.js";
import {
  googleFailedPage,
  googleNotConnectedPage,
  googlePendingPage,
  googleTakenPage,
} from "../account/google-pages.js";
import type {
  GoogleDoor,
  GoogleIntent,
  GoogleProof,
  GoogleSignInAnswer,
} from "../account/google-types.js";
import { refusedPage } from "../account/pages.js";
import type { Account, Session, SignUpResult } from "../account/service.js";
import { registerPagePath } from "../site/policy.js";

/** The door when Google sign-in is off: nothing is drawn and every route answers 404. */
export const GOOGLE_OFF: GoogleDoor = {
  enabled: false,
  start: () => Promise.reject(new Error("Google sign-in is off")),
  finish: () => Promise.resolve({ kind: "failed" }),
  signIn: (): Promise<GoogleSignInAnswer> => Promise.resolve({ kind: "unknown" }),
  ask: () => Promise.reject(new Error("Google sign-in is off")),
  allow: () => Promise.resolve(false),
  remove: () => Promise.resolve(false),
};

/** Where allowing or removing a link, and a connect that was asked, send the buyer back to. */
export const GOOGLE_DONE = "/account#signin";

/**
 * The one line logged when a call of these routes throws. It names the route as written here and
 * the error's class, never the error's words and never anything of the request: the query of the
 * return from Google holds its code and its state.
 */
export function googleRouteFailedLine(route: string, error: unknown): string {
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  return `google: ${route} failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`;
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

/** The intents a start may name, read from `?for=`. Anything else is a 404. */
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
        // An ordinary sign-up, under the same cap, waitlist and limits as a typed one. The address
        // Google proved is never matched against anyone's to find an account.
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

  /** Allow or remove: a session, then its form token, then the door, for the session's customer. */
  const linkPost = (work: (customerId: string) => Promise<boolean>) => async (c: Context) => {
    const session = await deps.sessionOf(c);
    if (!session) {
      return c.redirect("/signin", 303);
    }
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    if (!deps.account.formTokenMatches(session, body.form)) {
      return c.html(refusedPage("/account"), 403);
    }
    // Nothing in the form says whose link. Whether there was one to change, the page the buyer
    // comes back to shows the link as it is now.
    await work(session.customerId);
    return c.redirect(GOOGLE_DONE, 303);
  };

  // A GET on purpose: the button is a plain link, and a form's POST could not be followed by a
  // redirect to Google under the pages' form-action 'self'. Starting changes nothing of anyone's.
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
    let customerId: string | undefined;
    if (intent === "connect") {
      const session = await deps.sessionOf(c);
      if (!session) {
        return c.redirect("/signin", 303);
      }
      customerId = session.customerId;
    }
    let started: Awaited<ReturnType<GoogleDoor["start"]>>;
    try {
      started = await door.start(intent, customerId);
    } catch (error) {
      console.error(googleRouteFailedLine("GET /auth/google/start", error));
      return c.html(googleFailedPage(), 500);
    }
    setCookie(c, cookieName, started.cookie, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure,
      // The same life the sealed value carries, so the browser drops the cookie when it lapses.
      maxAge: GOOGLE_COOKIE_LIFE_MS / 1000,
    });
    // The door's address exactly: nothing the request named is in it.
    return c.redirect(started.redirectTo, 303);
  });

  app.get("/auth/google/callback", async (c) => {
    if (c.req.method === "HEAD") {
      // Routed here as a GET. A HEAD finishes nothing: the cookie is left as it is and the door is
      // not asked, so a browser's own GET can still finish the flow it started.
      return c.body(null, 200);
    }
    const cookie = getCookie(c, cookieName);
    // Cleared whatever follows: a flow is finished once.
    deleteCookie(c, cookieName, { path: "/", secure });
    const query = new URL(c.req.url).searchParams;
    try {
      const back = await door.finish({ cookie, query });
      if (back.kind === "failed") {
        return c.html(googleFailedPage(), 400);
      }
      if (back.intent === "connect") {
        // Only the session that started the connect may finish it.
        const session = await deps.sessionOf(c);
        if (!session || back.customerId === undefined || session.customerId !== back.customerId) {
          return c.html(googleFailedPage(), 400);
        }
        return (await door.ask(session.customerId, back.proof)) === "asked"
          ? c.redirect(GOOGLE_DONE, 303)
          : c.html(googleTakenPage(), 409);
      }
      return await signInOrUp(c, back.intent, back.proof);
    } catch (error) {
      console.error(googleRouteFailedLine("GET /auth/google/callback", error));
      return c.html(googleFailedPage(), 500);
    }
  });

  app.post(
    "/account/google/allow",
    linkPost((customerId) => door.allow(customerId)),
  );
  app.post(
    "/account/google/remove",
    linkPost((customerId) => door.remove(customerId)),
  );
}
