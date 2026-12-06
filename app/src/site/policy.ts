// The three classes of page the website has, and the headers and checks each path of each class
// gets. A path is registered with its class before its routes are added, so that the headers are
// set before any handler runs and an error answer the app makes for that path carries them too.
//
// Public pages (home, pricing, the calculator's GET, the policy pages) hold nothing of anyone's.
// They may load one script file of the site's own, and its stylesheets, pictures and fonts, and
// nothing else: no inline script or style, and the script cannot send anything anywhere.
// Private pages (everything that answers a form or sits behind a token or a session) load no
// script at all, and are never kept by a browser or anything in between.
// The card page (GET /account/card) is private in every way but one: it loads Stripe.js from
// Stripe and one script file of ours, so the buyer can type a card into Stripe's own fields.

import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

export const PUBLIC_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

export const PRIVATE_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/**
 * The card page's header (`/account/card`, the one page of the third class): the private class
 * plus exactly what Stripe's security guide lists for Stripe.js (docs.stripe.com/security/guide,
 * read 2026-12-01), and our own script file. Left out of Stripe's list: the Google Maps hosts,
 * which are for its Address Element, and Link's hosts, since the set-up takes cards only.
 * `hooks.stripe.com` is the frame a bank's 3-D Secure step is shown in. `connect-src` names only
 * Stripe's API, which Stripe.js calls from its own frames; our script makes no request.
 */
export const CARD_CSP =
  "default-src 'none'; script-src 'self' https://js.stripe.com https://*.js.stripe.com; frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com; connect-src https://api.stripe.com; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/**
 * Stripe.js, loaded from Stripe itself and never copied into the site, as Stripe requires
 * (docs.stripe.com/js/including). The versioned address Stripe's pages gave on 2026-12-01
 * (docs.stripe.com/sdks/stripejs-versioning); its version fixes the API version its own requests use.
 */
export const STRIPE_JS = "https://js.stripe.com/endive/stripe.js";

/**
 * "public" and "private" as above. "card" is the one page behind a session that loads a script:
 * the card page, which shows Stripe's own card fields. It is private in every other way, and its
 * path is given the private class's headers: only the route's own successful answer, the page,
 * sets CARD_CSP.
 */
export type PageKind = "public" | "private" | "card";

/** A form here is a few short fields. Anything larger is turned away before it is read. */
export const MAX_FORM_BYTES = 8 * 1024;

/** The whole answer to a form that is larger than that. Fixed words. */
export const FORM_TOO_LARGE = "That form is too large.";

/**
 * The answers that keep the headers they have: the host's health check and the providers'
 * webhooks, whose callers are machines and whose answers are their own contracts; and the
 * approval page under /a/, which sets its own headers on every answer (APPROVAL_PAGE_HEADERS in
 * src/http/app.ts): the private class's policy, never kept, no referrer, no script, and the older
 * header that forbids a frame as well. A buyer's approval of the plan of first emails
 * to dealers is behind such a link (docs/pass.md), as well as the stand-in payment tool's.
 */
function keepsItsOwnHeaders(path: string): boolean {
  return (
    path === "/health" ||
    path.startsWith("/webhooks/") ||
    path === "/api/inngest" ||
    path.startsWith("/a/")
  );
}

/**
 * The value of the Strict-Transport-Security header, or undefined when none is to be sent: only
 * when the site's own address (PUBLIC_BASE_URL) is https. RFC 6797 section 7.2 says the header
 * must not be sent over plain http; the host (Render) ends TLS in front of the server and turns a
 * plain http request into a redirect to https itself, so the base address is the one honest word
 * on whether the site is served securely. Render adds no such header of its own and passes ours
 * through (read 2026-12-01; docs/site.md).
 *
 * No includeSubDomains: the mail provider's click-tracking subdomain is plain http by default, and
 * the session cookie's __Host- prefix already keeps another subdomain from setting it. No preload:
 * hstspreload.org says not to send it by default, and taking a domain off the list takes months.
 */
export function strictTransportHeader(baseUrl: string, maxAgeSeconds: number): string | undefined {
  return /^https:\/\//i.test(baseUrl) ? `max-age=${maxAgeSeconds}` : undefined;
}

/** What every answer of the app carries whatever its class. */
export interface EveryAnswer {
  /**
   * Strict-Transport-Security's value (strictTransportHeader), set on every answer the app gives,
   * the health check, the webhooks and the approval page included: a machine ignores it, and no
   * answer of an https site should be without it. Undefined, none is sent.
   */
  strictTransport?: string | undefined;
}

/**
 * The one place that gives every other answer of the app the private class's headers, whatever
 * made it: a page, a 404 for a path nobody registered (a trailing slash among them), a method a
 * route does not take, a HEAD, or an error, Hono's own HTTPException included, whose answer is a
 * raw response that carries none of the headers a route had set. Registered first, so it runs
 * around everything, error and not-found answers included. A header the route already set is kept:
 * a public page keeps the public class's headers and is not made no-store, a file keeps its long
 * caching, and the development pages keep their own policy. Strict-Transport-Security, when given,
 * goes on every answer, those that keep their own headers too.
 */
export function registerEveryAnswersHeaders(app: Hono, every: EveryAnswer = {}): void {
  app.use("*", async (c, next) => {
    await next();
    let headers = c.res.headers;
    const put = (name: string, value: string) => {
      try {
        headers.set(name, value);
      } catch {
        // A raw response can hold headers that may not be changed: it is copied, then written.
        c.res = new Response(c.res.body, c.res);
        headers = c.res.headers;
        headers.set(name, value);
      }
    };
    if (every.strictTransport !== undefined) {
      put("Strict-Transport-Security", every.strictTransport);
    }
    if (keepsItsOwnHeaders(c.req.path)) {
      return;
    }
    const set = (name: string, value: string) => {
      if (!headers.has(name)) {
        put(name, value);
      }
    };
    set("X-Content-Type-Options", "nosniff");
    set("Referrer-Policy", "no-referrer");
    set("Content-Security-Policy", PRIVATE_CSP);
    if (headers.get("Content-Security-Policy") !== PUBLIC_CSP) {
      set("Cache-Control", "no-store");
    }
  });
}

export interface PagePolicy {
  /** Where the pages are served, which a form's Origin is compared with. */
  baseUrl: string;
  /** The page answered, with 403, to a form posted from another site. Fixed words. */
  refused: () => string;
  /**
   * True only for a path whose POST must be taken from any site, because a token in the address
   * is its whole authority and a mail program posts to it from its own servers: the dealership's
   * stop link, whose one-click POST (RFC 8058) carries no cookie and no Origin of ours. Every
   * other path refuses a POST from another site.
   */
  postsFromAnySite?: true | undefined;
  /**
   * The largest posted body the path takes, when it is not MAX_FORM_BYTES: only the free check's
   * form, which carries the pictures of a document (docs/check.md).
   */
  maxFormBytes?: number | undefined;
}

/**
 * Whether a POST came from one of these pages and not from another site. The browser's
 * own word for it is Sec-Fetch-Site, which a page cannot set or change. Origin is read
 * only when that header is missing, as on an older browser, and a missing or "null"
 * Origin is let through: these pages send Referrer-Policy: no-referrer, and under it a
 * browser writes "null" as the Origin of a form it posts to its own site.
 */
export function fromThisSite(c: Context, baseUrl: string): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined) {
    return site === "same-origin" || site === "none";
  }
  const origin = c.req.header("origin");
  if (origin === undefined || origin === "null") {
    return true;
  }
  try {
    return origin === new URL(baseUrl).origin || new URL(origin).host === c.req.header("host");
  } catch {
    return false;
  }
}

/**
 * Gives a path (a Hono pattern, such as "/account/*") the headers of its class, refuses a POST
 * to it from another site (unless the policy says postsFromAnySite), and turns away a posted form
 * over MAX_FORM_BYTES. Call it before the
 * path's own routes are added.
 */
export function registerPagePath(
  app: Hono,
  path: string,
  kind: PageKind,
  policy: PagePolicy,
): void {
  app.use(path, async (c, next) => {
    // A card path starts with the private class's header like any private path. CARD_CSP is set by
    // the card page's own route on the one answer that carries the page (src/http/account.ts), so
    // nothing else asked of the path (a redirect, a panel, an error, a thrown session read, a POST,
    // a HEAD, an encoded spelling of the path) ever goes out with it.
    c.header("Content-Security-Policy", kind === "public" ? PUBLIC_CSP : PRIVATE_CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    if (kind !== "public") {
      // A form, an answer to one, or a page behind a link or a session. None of it should be
      // kept by a browser or anything in between.
      c.header("Cache-Control", "no-store");
    }
    if (c.req.method === "POST" && !policy.postsFromAnySite && !fromThisSite(c, policy.baseUrl)) {
      return c.html(policy.refused(), 403);
    }
    await next();
  });
  app.post(
    path,
    bodyLimit({
      maxSize: policy.maxFormBytes ?? MAX_FORM_BYTES,
      // An answer made here goes out through this request's own context, so it carries the
      // headers set above. The limit's own answer is a bare response without them.
      onError: (c) => c.text(FORM_TOO_LARGE, 413),
    }),
  );
}
