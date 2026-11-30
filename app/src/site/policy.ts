// The two classes of page the website has, and the headers and checks each path of either class
// gets. A path is registered with its class before its routes are added, so that the headers are
// set before any handler runs and an error answer the app makes for that path carries them too.
//
// Public pages (home, pricing; later the calculator and the policy pages) hold nothing of anyone's.
// They may load one script file of the site's own, and its stylesheets, pictures and fonts, and
// nothing else: no inline script or style, and the script cannot send anything anywhere.
// Private pages (everything that answers a form or sits behind a token or a session) load no
// script at all, and are never kept by a browser or anything in between.

import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

export const PUBLIC_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

export const PRIVATE_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export type PageKind = "public" | "private";

/** A form here is a few short fields. Anything larger is turned away before it is read. */
export const MAX_FORM_BYTES = 8 * 1024;

/** The whole answer to a form that is larger than that. Fixed words. */
export const FORM_TOO_LARGE = "That form is too large.";

export interface PagePolicy {
  /** Where the pages are served, which a form's Origin is compared with. */
  baseUrl: string;
  /** The page answered, with 403, to a form posted from another site. Fixed words. */
  refused: () => string;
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
 * to it from another site, and turns away a posted form over MAX_FORM_BYTES. Call it before the
 * path's own routes are added.
 */
export function registerPagePath(
  app: Hono,
  path: string,
  kind: PageKind,
  policy: PagePolicy,
): void {
  app.use(path, async (c, next) => {
    c.header("Content-Security-Policy", kind === "public" ? PUBLIC_CSP : PRIVATE_CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    if (kind === "private") {
      // A form, an answer to one, or a page behind a link or a session. None of it should be
      // kept by a browser or anything in between.
      c.header("Cache-Control", "no-store");
    }
    if (c.req.method === "POST" && !fromThisSite(c, policy.baseUrl)) {
      return c.html(policy.refused(), 403);
    }
    await next();
  });
  app.post(
    path,
    bodyLimit({
      maxSize: MAX_FORM_BYTES,
      // An answer made here goes out through this request's own context, so it carries the
      // headers set above. The limit's own answer is a bare response without them.
      onError: (c) => c.text(FORM_TOO_LARGE, 413),
    }),
  );
}
