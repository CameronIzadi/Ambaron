// The routes behind the links in an email to a customer (docs/alerts.md, "Alerts by email"):
// /go/<token> (a car), /mail-stop/<token> (a search's alert email, or all email) and
// /mail-resume/<token> (a search the idle pause paused). Private pages (src/site/policy.ts): no
// script, no-store, no referrer. The token is in the address and nowhere else: it is handed to the
// functions below and never logged or written into a page; the app's error handler logs the route as
// registered (":token").
//
// A mail scanner opens every link in an email, so no GET changes anything but a car link's record
// of a press, and that only for a GET from what is not a known scanner. The stop link's POST takes a
// post from any site, since a mail program's one-click POST (RFC 8058) comes from its own servers
// with no cookie; its token's mac is its authority. The answer is 200 with a page, never a redirect.
import type { Hono } from "hono";
import { GO_PATH, isScanner, MAIL_RESUME_PATH, MAIL_STOP_PATH } from "../alerts/mail-links.js";
import {
  allMailStoppedPage,
  deadMailLinkPage,
  goneCarPage,
  mailRefusedPage,
  mailStopPage,
  notResumedPage,
  resumedPage,
  resumePage,
  searchMailStoppedPage,
} from "../alerts/mail-pages.js";
import { registerPagePath } from "../site/policy.js";

/** What the pages call, bound to the app's database, vault and clock (src/app.ts). */
export interface MailPagesDeps {
  /**
   * Where a car's link goes: the listing's page, or null for a car no longer listed; undefined
   * for a token that does not check or names no car of that email. With `press`, the customer's
   * press is recorded as a sign of reading their email.
   */
  followCar: (token: string, press: boolean) => Promise<{ pageUrl: string | null } | undefined>;
  /** What a stop link names: a search's alert email, all email, or undefined for a bad token. */
  readStop: (token: string) => { forSearch: boolean } | undefined;
  /** A press of a stop button: one search's alerts, or all email. Undefined for a bad token. */
  stopMail: (token: string, what: "search" | "all") => Promise<"stopped" | undefined>;
  /**
   * The resume link: whether its token checks, and its button, which resumes, is refused in the
   * website's own words, or finds a bad token. Without it every resume link is dead.
   */
  resume?:
    | {
        read: (token: string) => boolean;
        press: (
          token: string,
        ) => Promise<{ status: "resumed" } | { status: "refused"; reason: string } | undefined>;
      }
    | undefined;
}

/** Adds the three links' pages to the app. */
export function registerMailPages(app: Hono, deps: MailPagesDeps & { baseUrl: string }): void {
  const dead = deadMailLinkPage();
  const gone = goneCarPage();
  const policy = { baseUrl: deps.baseUrl, refused: mailRefusedPage };
  registerPagePath(app, `${GO_PATH}*`, "private", policy);
  registerPagePath(app, `${MAIL_STOP_PATH}*`, "private", { ...policy, postsFromAnySite: true });
  registerPagePath(app, `${MAIL_RESUME_PATH}*`, "private", policy);

  // A car's link. HEAD (a scanner checking the link) and a GET from a known scanner are answered
  // the same and record nothing; only a GET from what looks like a person counts as a press.
  app.on(["GET", "HEAD"], `${GO_PATH}:token`, async (c) => {
    const press = c.req.method === "GET" && !isScanner(c.req.header("user-agent"));
    const target = await deps.followCar(c.req.param("token"), press);
    if (target === undefined) {
      return c.html(dead, 404);
    }
    if (target.pageUrl === null) {
      return c.html(gone, 200);
    }
    return c.redirect(target.pageUrl, 302);
  });

  const stopPath = `${MAIL_STOP_PATH}:token`;
  app.get(stopPath, (c) => {
    const named = deps.readStop(c.req.param("token"));
    return named ? c.html(mailStopPage(named.forSearch)) : c.html(dead, 404);
  });
  app.post(stopPath, async (c) => {
    const token = c.req.param("token");
    const named = deps.readStop(token);
    if (!named) {
      return c.html(dead, 404);
    }
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    // The page's second button asks for all email. A mail program's one-click POST carries
    // "List-Unsubscribe=One-Click" and stops what the link names, as the page's first button does.
    const what = body.what === "all" || !named.forSearch ? "all" : "search";
    const outcome = await deps.stopMail(token, what);
    if (outcome !== "stopped") {
      return c.html(dead, 404);
    }
    return c.html(what === "all" ? allMailStoppedPage() : searchMailStoppedPage());
  });

  const resumePath = `${MAIL_RESUME_PATH}:token`;
  const resume = deps.resume;
  app.get(resumePath, (c) =>
    resume?.read(c.req.param("token")) ? c.html(resumePage()) : c.html(dead, 404),
  );
  app.post(resumePath, async (c) => {
    const outcome = await resume?.press(c.req.param("token"));
    if (outcome === undefined) {
      return c.html(dead, 404);
    }
    return outcome.status === "resumed"
      ? c.html(resumedPage())
      : c.html(notResumedPage(outcome.reason), 409);
  });

  for (const path of [`${GO_PATH}*`, `${MAIL_STOP_PATH}*`, `${MAIL_RESUME_PATH}*`]) {
    app.on(["GET", "HEAD", "POST"], path, (c) => c.html(dead, 404));
  }
}
