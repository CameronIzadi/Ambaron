// The website's two classes of page (src/site/policy.ts) as the app serves them: the headers of
// each, what a public page may load and link to, what a private page may not hold, the words the
// home and pricing pages must and must not carry, and what the one script may not do.

import { readdirSync, readFileSync } from "node:fs";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  GoogleAccountView,
  GoogleConnectAnswer,
  GoogleDoor,
  GoogleReturn,
} from "../src/account/google-types.js";
import type { PlanManagement } from "../src/billing/plan-management.js";
import type { Database } from "../src/db/client.js";
import { registerAccount } from "../src/http/account.js";
import { registerDeskRoutes } from "../src/http/desk.js";
import { registerSite } from "../src/http/site.js";
import { SITE_FOLDER, siteAssets, siteFolderTouched } from "../src/site/assets.js";
import {
  CARD_CSP,
  PRIVATE_CSP,
  PUBLIC_CSP,
  registerEveryAnswersHeaders,
  STRIPE_JS,
} from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, setCard } from "./helpers.js";
import { CRV, once, says, searchScript } from "./search-helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  // The free check on, read by the stand-in, so its public pages are among the site's.
  h = harness(database, { settings: { CHECK: "stand-in" } });
});
afterAll(async () => {
  await database.close();
});

/** The public pages. A later page of this class is added here. */
const PUBLIC_PATHS = ["/", "/pricing", "/calculator", "/terms", "/privacy"];
// The free check's form and its two examples (docs/check.md), which hold nothing of anyone's.
PUBLIC_PATHS.push("/check", "/check/example/quote", "/check/example/repair");

/**
 * Pages a public page links to that a later piece of work builds: the two policy pages, linked from
 * the footer. Whoever builds one takes it out of this list, and the link test then asks it to answer.
 */
const COMING_PATHS: string[] = [];

/** Every private page that answers a GET, and the class's pages that only answer a form. */
const PRIVATE_GETS = ["/signup", "/signin", `/sign-in-link/${"x".repeat(43)}`, "/account"];
// The account's two other views, Account and Privacy: each a page of its own, as /account is.
PRIVATE_GETS.push("/account/details", "/account/privacy");
PRIVATE_GETS.push(`/dealer-invite/${"x".repeat(43)}`, `/dealer-confirm/${"x".repeat(43)}`);
PRIVATE_GETS.push(`/join/${"x".repeat(43)}`);
// A dealer's stop link (docs/dealers.md, "The stop link"): the same button for every token.
PRIVATE_GETS.push(`/dealer-stop/${"x".repeat(43)}`);
// The Buying Pass's waitlist from the website (docs/pass-waitlist.md).
PRIVATE_GETS.push("/waitlist", "/waitlist/leave");
// The plan's two GETs. Without a session the card page is an ordinary private answer (a redirect
// to sign in): only the card page itself, behind a session, carries the card class's header.
PRIVATE_GETS.push("/account/plan/done", "/account/card");
// "Delete my data": without a session, a redirect to sign in, with the private class's headers.
PRIVATE_GETS.push("/account/delete");
// The Cars view (docs/vehicles.md, "The page") and its model step: without a session, a redirect to
// sign in, with the private class's headers.
PRIVATE_GETS.push("/account/vehicles", "/account/vehicles/add");
// Step 4: owner alerts: the page of one renewal date (a redirect to sign in without a session),
// and a vehicle email's stop link (the same buttons for every token; one it does not know is the
// dead link's page).
PRIVATE_GETS.push("/account/vehicles/renewal", `/vehicle-mail-stop/${"x".repeat(43)}`);
// End of step 4: owner alerts.
// The free check's result and share page (docs/check.md): a check that is not there is the site's
// not-found page, with the private class's headers.
PRIVATE_GETS.push("/check/r/00000000-0000-4000-8000-000000000000", `/c/${"x".repeat(43)}`);

/**
 * Every path that answers a form, each with the class its answer leaves with: all private, the
 * calculator's answer among them (its GET is public). Each is posted here with an empty form.
 */
const PRIVATE_POSTS = [
  "/signup",
  "/signin",
  `/sign-in-link/${"x".repeat(43)}`,
  "/account/improve",
  "/signout",
  "/pilot/state",
  `/join/${"x".repeat(43)}`,
  `/dealer-invite/${"x".repeat(43)}`,
  `/dealer-confirm/${"x".repeat(43)}`,
  // Its POST takes a form from any site (a mail program's one-click), so it is not among the
  // refusals below: a token it does not know is the dead link's 404.
  `/dealer-stop/${"x".repeat(43)}`,
  "/calculator",
  "/account/plan/cancel",
  "/account/plan/cancel-now",
  "/account/plan/resume",
  "/account/plan/checkout",
  "/account/plan/free-quarter",
  "/account/card/done",
  // Google sign-in's one form of the account page, Disconnect: with Google off (as here), the
  // ordinary 404. Connect Google is a link to the start route, a GET.
  "/account/google/disconnect",
  // "Delete my data", under the Account view: the form with the word, and the fresh sign-in.
  "/account/delete",
  "/account/delete/sign-in",
  "/waitlist",
  "/waitlist/leave",
  // The Cars view's forms: look a VIN up, keep its car, keep a typed car, remove one.
  "/account/vehicles/vin",
  "/account/vehicles/vin/confirm",
  "/account/vehicles/add",
  "/account/vehicles/remove",
  // Step 4: owner alerts: a renewal date set and cleared, the ZIP code, vehicle emails back on,
  // and a vehicle email's stop link, whose POST takes a form from any site (a mail program's
  // one-click), so a token it does not know is the dead link's 404.
  "/account/vehicles/renewal",
  "/account/vehicles/renewal/clear",
  "/account/vehicles/zip",
  "/account/vehicles/emails",
  `/vehicle-mail-stop/${"x".repeat(43)}`,
  // End of step 4: owner alerts.
  // Step 4: owner agent: the choice of the vehicles a plan covers.
  "/account/vehicles/coverage",
];

/** What each form on a fixed path answers an empty form with no session with; any other, 404. */
const NO_SESSION_STATUS: Record<string, number> = {
  "/signup": 400,
  "/signin": 200,
  "/account/improve": 303,
  "/signout": 303,
  "/pilot/state": 400,
  "/calculator": 400,
  "/account/plan/cancel": 303,
  "/account/plan/cancel-now": 303,
  "/account/plan/resume": 303,
  "/account/plan/checkout": 303,
  "/account/plan/free-quarter": 303,
  "/account/card/done": 303,
  "/account/delete": 303,
  "/account/delete/sign-in": 303,
  "/account/vehicles/vin": 303,
  "/account/vehicles/vin/confirm": 303,
  "/account/vehicles/add": 303,
  "/account/vehicles/remove": 303,
  // Step 4: owner alerts.
  "/account/vehicles/renewal": 303,
  "/account/vehicles/renewal/clear": 303,
  "/account/vehicles/zip": 303,
  "/account/vehicles/emails": 303,
  // End of step 4: owner alerts.
  // Step 4: owner agent.
  "/account/vehicles/coverage": 303,
  "/waitlist": 400,
  "/waitlist/leave": 400,
};
/** Where the ones that answer 303 send the browser: the sign-in form, or home after a sign-out. */
const NO_SESSION_GOES: Record<string, string> = {
  "/account/improve": "/signin",
  "/signout": "/",
  "/account/plan/cancel": "/signin",
  "/account/plan/cancel-now": "/signin",
  "/account/plan/resume": "/signin",
  "/account/plan/checkout": "/signin",
  "/account/plan/free-quarter": "/signin",
  "/account/card/done": "/signin",
  "/account/delete": "/signin",
  "/account/delete/sign-in": "/signin",
  "/account/vehicles/vin": "/signin",
  "/account/vehicles/vin/confirm": "/signin",
  "/account/vehicles/add": "/signin",
  "/account/vehicles/remove": "/signin",
  // Step 4: owner alerts.
  "/account/vehicles/renewal": "/signin",
  "/account/vehicles/renewal/clear": "/signin",
  "/account/vehicles/zip": "/signin",
  "/account/vehicles/emails": "/signin",
  // End of step 4: owner alerts.
  // Step 4: owner agent.
  "/account/vehicles/coverage": "/signin",
};

function form(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

async function page(path: string, init?: RequestInit): Promise<{ status: number; html: string }> {
  const response = await h.ambaron.http.request(path, init);
  return { status: response.status, html: await response.text() };
}

/** Every address a page names in an href or a src, as written. */
function addresses(html: string): string[] {
  return [...html.matchAll(/\s(?:href|src|action)="([^"]*)"/g)].map((m) => String(m[1]));
}

function ids(html: string): Set<string> {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => String(m[1])));
}

describe("the headers of each class of page", () => {
  it("are the three fixed policies", () => {
    // The card page's: the private class's, plus exactly Stripe's list for Stripe.js with cards
    // only, and our own script.
    expect(CARD_CSP).toBe(
      "default-src 'none'; script-src 'self' https://js.stripe.com https://*.js.stripe.com; frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com; connect-src https://api.stripe.com; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(STRIPE_JS).toBe("https://js.stripe.com/endive/stripe.js");
    expect(PUBLIC_CSP).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
    );
    expect(PRIVATE_CSP).toBe(
      "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
  });

  it("go on every public page, which a browser may keep", async () => {
    for (const path of PUBLIC_PATHS) {
      const response = await h.ambaron.http.request(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toBe(PUBLIC_CSP);
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe(null);
    }
  });

  it("go on every private page, which nothing may keep", async () => {
    for (const path of PRIVATE_GETS) {
      const response = await h.ambaron.http.request(path);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      expect(response.headers.get("content-security-policy"), path).not.toContain("script-src");
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
    }
  });

  it("go on an error answer too, an ordinary error's and an HTTPException's, through the real app", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // The sign-up form's dependency fails, once with an ordinary error and once with Hono's own
    // exception, whose answer is a raw response that carries none of the headers set before it.
    const signUp = vi
      .spyOn(h.ambaron.account, "signUp")
      .mockRejectedValueOnce(new Error("the database is gone"))
      .mockRejectedValueOnce(new HTTPException(503, { message: "busy" }));
    const failed = await h.ambaron.http.request("/signup", form({ email: "a@example.com" }));
    expect(failed.status).toBe(500);
    expectPrivate(failed, "an error");
    const raw = await h.ambaron.http.request("/signup", form({ email: "a@example.com" }));
    expect(raw.status).toBe(503);
    expectPrivate(raw, "an HTTPException");
    expect(signUp).toHaveBeenCalledTimes(2);
    signUp.mockRestore();
    // On the card page's path too: a session read that throws is answered with the private
    // class's header, never the card class's, which only the card page itself carries. The route
    // reads who the cookie names (Account.visitor), a buyer or a Google account with no phone yet.
    const session = vi
      .spyOn(h.ambaron.account, "visitor")
      .mockRejectedValueOnce(new Error("the session store is gone"));
    const card = await h.ambaron.http.request("/account/card", {
      headers: { cookie: `ambaron_session=${"s".repeat(43)}` },
    });
    expect(card.status).toBe(500);
    expectPrivate(card, "a thrown session read on the card page's path");
    expect(session).toHaveBeenCalledTimes(1);
    session.mockRestore();
    logged.mockRestore();
  });

  it("go on a 404 for any path nobody registered, a trailing slash among them", async () => {
    for (const path of [
      "/no-such-page",
      "/calculator/",
      "/pilot/state/",
      "/pricing/",
      "/signup/",
      "/account/",
      "/account/details/",
      "/account/privacy/",
      "/assets/",
      // Google sign-in is off here, so its routes are nobody's.
      "/auth/google/start?for=signin",
      "/auth/google/start?for=connect",
      "/auth/google/callback?code=c&state=s",
    ]) {
      for (const method of ["GET", "POST"]) {
        const response = await h.ambaron.http.request(path, { method });
        expect(response.status, `${method} ${path}`).toBe(404);
        expectPrivate(response, `${method} ${path}`);
      }
    }
  });

  it("answer a browser's request for an address that is not a page with the site's own page, and anyone else in plain words", async () => {
    const browser = { headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" } };
    for (const path of ["/no-such-page", "/pricing/", "/account/nothing", "/a/"]) {
      const response = await h.ambaron.http.request(path, browser);
      expect(response.status, path).toBe(404);
      expectPrivate(response, path);
      const html = await response.text();
      expect(html, path).toContain("<title>Page not found | Ambaron</title>");
      expect(html, path).toContain("This page does not exist.");
      expect(html, path).toContain('<a class="btn" href="/">Go to the home page</a>');
      // Fixed words: nothing of the request is written back, and nothing runs.
      expect(html, path).not.toContain(path.slice(1));
      expect(html, path).not.toMatch(/<script|<style|\sstyle="/);
    }
    // A HEAD is the same answer with no body.
    const head = await h.ambaron.http.request("/no-such-page", { ...browser, method: "HEAD" });
    expect(head.status).toBe(404);
    expectPrivate(head, "HEAD");
    expect(await head.text()).toBe("");
    // A form posted to nobody, and a caller that names no HTML, get the plain words they always got.
    const posted = await h.ambaron.http.request("/no-such-page", { ...browser, method: "POST" });
    expect(posted.status).toBe(404);
    expect(await posted.text()).toBe("404 Not Found");
    for (const accept of [undefined, "application/json", "*/*"]) {
      const response = await h.ambaron.http.request(
        "/no-such-page",
        accept === undefined ? {} : { headers: { accept } },
      );
      expect(response.status, String(accept)).toBe(404);
      expect(await response.text(), String(accept)).toBe("404 Not Found");
    }
    // A machine's path keeps its plain answer whatever it says it accepts.
    for (const path of ["/webhooks/linq", "/webhooks/nothing", "/api/nothing"]) {
      const response = await h.ambaron.http.request(path, browser);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).toBe("404 Not Found");
    }
  });

  it("answer a browser whose page failed with the site's own page, and anyone else as before", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const signUp = vi
      .spyOn(h.ambaron.account, "signUp")
      .mockRejectedValue(new Error("the database is gone, with a@example.com in its words"));
    const asked = form({ email: "a@example.com" });
    const browser = await h.ambaron.http.request("/signup", {
      ...asked,
      headers: { ...(asked.headers as Record<string, string>), accept: "text/html" },
    });
    expect(browser.status).toBe(500);
    expectPrivate(browser, "a browser's failed form");
    const html = await browser.text();
    expect(html).toContain("<title>Something went wrong | Ambaron</title>");
    expect(html).toContain("Something went wrong.");
    expect(html).toContain("Please try again in a moment.");
    // Nothing of the error or of what was typed.
    expect(html).not.toContain("database");
    expect(html).not.toContain("a@example.com");
    expect(html).not.toMatch(/<script|<style|\sstyle="/);
    const other = await h.ambaron.http.request("/signup", asked);
    expect(other.status).toBe(500);
    expect(await other.json()).toEqual({ error: "internal error" });
    signUp.mockRestore();
    logged.mockRestore();
  });

  it("answer a failure on a public page's path with the private class's headers, and keep machines' answers plain", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // The calculator's GET is a public page, built for each request from the clock.
    const clock = vi.spyOn(h.clock, "now").mockImplementation(() => {
      throw new Error("the clock is gone");
    });
    for (const method of ["GET", "HEAD"]) {
      const response = await h.ambaron.http.request("/calculator", {
        method,
        headers: { accept: "text/html" },
      });
      expect(response.status, method).toBe(500);
      // Not the public class's: no script may run on it, and nothing keeps it.
      expectPrivate(response, `${method} /calculator, failed`);
      expect(await response.text(), method).toContain(
        method === "GET" ? "Something went wrong." : "",
      );
    }
    // A caller that weighs HTML at zero has refused it, and gets the plain answers.
    const refusesHtml = { headers: { accept: "application/json, text/html;q=0" } };
    const failed = await h.ambaron.http.request("/calculator", refusesHtml);
    expect(failed.status).toBe(500);
    expectPrivate(failed, "a JSON caller's failure");
    expect(await failed.json()).toEqual({ error: "internal error" });
    clock.mockRestore();
    const missing = await h.ambaron.http.request("/no-such-page", refusesHtml);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("404 Not Found");
    // A POST that is not a form is a machine's, whatever it says it accepts.
    const signUp = vi.spyOn(h.ambaron.account, "signUp").mockRejectedValue(new Error("gone"));
    const posted = await h.ambaron.http.request("/signup", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/html" },
      body: "{}",
    });
    expect(posted.status).toBe(500);
    expect(await posted.json()).toEqual({ error: "internal error" });
    signUp.mockRestore();
    logged.mockRestore();
  });

  it("go on a HEAD, of a public page with the public class's and of a private one with the private's", async () => {
    for (const path of PUBLIC_PATHS) {
      const response = await h.ambaron.http.request(path, { method: "HEAD" });
      expect(response.status, path).toBe(200);
      expectPublic(response, `HEAD ${path}`);
    }
    for (const path of PRIVATE_GETS) {
      expectPrivate(await h.ambaron.http.request(path, { method: "HEAD" }), `HEAD ${path}`);
    }
  });

  it("go on a method a route does not take", async () => {
    // A public page's path keeps the public class's headers on its 404; a private one's, the private.
    for (const path of ["/", "/pricing", "/terms", "/privacy"]) {
      const response = await h.ambaron.http.request(path, form({}));
      expect(response.status, `POST ${path}`).toBe(404);
      expectPublic(response, `POST ${path}`);
    }
    const patched = await h.ambaron.http.request("/calculator", { method: "PATCH" });
    expect(patched.status).toBe(404);
    expectPublic(patched, "PATCH /calculator");
    for (const [method, path] of [
      ["PUT", "/signup"],
      ["DELETE", "/account"],
      ["POST", "/account"],
      ["DELETE", "/account/details"],
      ["POST", "/account/details"],
      ["PUT", "/account/privacy"],
      ["POST", "/account/privacy"],
      ["PUT", "/pilot/state"],
    ] as const) {
      const response = await h.ambaron.http.request(path, { method });
      expect(response.status, `${method} ${path}`).toBe(404);
      expectPrivate(response, `${method} ${path}`);
    }
  });

  it("leave the health check and the webhooks as they were", async () => {
    const health = await h.ambaron.http.request("/health");
    expect(health.headers.get("content-security-policy")).toBe(null);
    expect(health.headers.get("referrer-policy")).toBe(null);
    expect(health.headers.get("cache-control")).toBe("no-store");
    // No texting provider is connected here, so nothing answers the webhook's path: its 404 is
    // still a machine's answer and gets nothing of the pages'.
    const webhook = await h.ambaron.http.request("/webhooks/linq", { method: "POST" });
    expect(webhook.status).toBe(404);
    for (const name of [
      "content-security-policy",
      "referrer-policy",
      "x-content-type-options",
      "cache-control",
    ]) {
      expect(webhook.headers.get(name), name).toBe(null);
    }
  });
});

/** The private class's four headers on an answer. */
function expectPrivate(response: Response, label: string): void {
  expect(response.headers.get("content-security-policy"), label).toBe(PRIVATE_CSP);
  expect(response.headers.get("x-content-type-options"), label).toBe("nosniff");
  expect(response.headers.get("referrer-policy"), label).toBe("no-referrer");
  expect(response.headers.get("cache-control"), label).toBe("no-store");
}

/** The public class's headers on an answer: a browser may keep it. */
function expectPublic(response: Response, label: string): void {
  expect(response.headers.get("content-security-policy"), label).toBe(PUBLIC_CSP);
  expect(response.headers.get("x-content-type-options"), label).toBe("nosniff");
  expect(response.headers.get("referrer-policy"), label).toBe("no-referrer");
  expect(response.headers.get("cache-control"), label).toBe(null);
}

describe("a public page as served", () => {
  it("loads exactly one script, from a file, and holds no inline script or style", async () => {
    for (const path of PUBLIC_PATHS) {
      const { html } = await page(path);
      const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
      expect(scripts, path).toHaveLength(1);
      expect(scripts[0], path).toMatch(/^<script src="\/assets\/site\.[0-9a-f]{10}\.js" defer>$/);
      expect(html, path).toContain(`${scripts[0]}</script>`);
      expect(html, path).not.toMatch(/<style/i);
      expect(html, path).not.toMatch(/\sstyle=/i);
      expect(html, path).not.toMatch(/\son[a-z]+=/i);
      expect(html, path).not.toMatch(/javascript:/i);
      expect(html, path).not.toMatch(/noindex/);
    }
  });

  it("names nothing on another host, and nothing but this site, an anchor, sms: or mailto:", async () => {
    for (const path of PUBLIC_PATHS) {
      const { html } = await page(path);
      expect(html, path).not.toMatch(/(?:https?:)?\/\/[a-z0-9]/i);
      for (const address of addresses(html)) {
        expect(address, `${path}: ${address}`).toMatch(/^(?:\/(?!\/)|#|sms:|mailto:)/);
      }
    }
  });

  it("names only files the app serves, each with its type", async () => {
    const types: Record<string, string> = {
      css: "text/css; charset=utf-8",
      js: "text/javascript; charset=utf-8",
      jpg: "image/jpeg",
      svg: "image/svg+xml",
      woff2: "font/woff2",
    };
    const seen = new Set<string>();
    for (const path of PUBLIC_PATHS) {
      const { html } = await page(path);
      for (const address of addresses(html).filter((a) => a.startsWith("/assets/"))) {
        seen.add(address);
      }
    }
    // And what the stylesheets name in turn: the fonts and the grain.
    for (const address of [...seen].filter((a) => a.endsWith(".css"))) {
      const css = await (await h.ambaron.http.request(address)).text();
      expect(css, address).not.toMatch(/url\((?!"\/assets\/)/);
      for (const m of css.matchAll(/url\("([^"]+)"\)/g)) {
        seen.add(String(m[1]));
      }
    }
    expect([...seen].some((a) => a.endsWith(".woff2"))).toBe(true);
    for (const address of seen) {
      const response = await h.ambaron.http.request(address);
      expect(response.status, address).toBe(200);
      const extension = String(address.split(".").at(-1));
      expect(response.headers.get("content-type"), address).toBe(types[extension]);
      expect(response.headers.get("cache-control"), address).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(response.headers.get("x-content-type-options"), address).toBe("nosniff");
    }
  });

  it("links only to pages that answer, or that are known and coming, and to anchors that exist", async () => {
    const pages = new Map<string, string>();
    for (const path of PUBLIC_PATHS) {
      pages.set(path, (await page(path)).html);
    }
    for (const [path, html] of pages) {
      for (const address of addresses(html)) {
        if (address.startsWith("/assets/") || /^(?:sms|mailto):/.test(address)) {
          continue;
        }
        const [target = "", anchor] = address.split("#");
        const where = target === "" ? path : target;
        if (COMING_PATHS.includes(where)) {
          continue;
        }
        if (!pages.has(where)) {
          const status = (await h.ambaron.http.request(where)).status;
          // /account sends a visitor with no session to sign in.
          expect([200, 303], `${path}: ${address}`).toContain(status);
        }
        // A form's anchor names a place on its answer, not on the page it is sent from: the
        // calculator's #result is checked on its answer, below.
        if (anchor !== undefined && !html.includes(`action="${address}"`)) {
          const html2 = pages.get(where) ?? (await page(where)).html;
          expect(ids(html2).has(anchor), `${path}: ${address}`).toBe(true);
        }
      }
    }
    const answer = await page("/calculator", form({ price: "30000", zip: "33101" }));
    expect(ids(answer.html).has("result")).toBe(true);
  });

  it("works with script off: the menu is a details element, the fields are forms that post", async () => {
    for (const path of PUBLIC_PATHS) {
      const { html } = await page(path);
      expect(html, path).toMatch(
        /<details class="kt-nav__more">\s*<summary class="kt-nav__menu">[\s\S]*?<\/summary>\s*<div class="kt-nav__sheet"/,
      );
      expect(html, path).not.toMatch(/\shidden[\s>]/);
      expect(html, path).not.toContain('method="dialog"');
      // Every form posts to /signup, but the calculator's own, which posts to itself, at its answer,
      // the pricing page's way to the calculator, which posts the same two fields to it, and the
      // free check's form, which posts its pictures to itself.
      const forms = html.match(/<form [^>]*>/g) ?? [];
      const own = forms.filter(
        (one) =>
          / method="post" action="\/calculator#result">$/.test(one) ||
          / method="post" action="\/check" enctype="multipart\/form-data">$/.test(one),
      );
      expect(own, path).toHaveLength(
        path === "/calculator" || path === "/pricing" || path === "/check" ? 1 : 0,
      );
      for (const one of forms.filter((f) => !own.includes(f))) {
        expect(one, path).toMatch(/ method="post" action="\/signup">$/);
      }
    }
  });

  it("gives the pricing page's way to the calculator the calculator's own fields and limits", async () => {
    // A shorter limit than the calculator's would cut a pasted price before it is read.
    const fields = (html: string) =>
      (html.match(/<input [^>]*name="(?:price|zip)"[^>]*>/g) ?? []).map((one) => ({
        name: one.match(/ name="([^"]*)"/)?.[1],
        maxlength: one.match(/ maxlength="([^"]*)"/)?.[1],
        inputmode: one.match(/ inputmode="([^"]*)"/)?.[1],
      }));
    const calculator = fields((await page("/calculator")).html);
    expect(calculator.map((one) => one.name)).toEqual(["price", "zip"]);
    expect(fields((await page("/pricing")).html)).toEqual(calculator);
  });
});

describe("a private page as served", () => {
  it("holds no script and no inline style", async () => {
    const done = await page("/signup", form({ email: "site-test@example.com" }));
    expect(done.html).toContain("One step left");
    const refused = await page("/signin", {
      ...form({ phone: "2015550142" }),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(refused.status).toBe(403);
    const pages = [
      ...(await Promise.all(PRIVATE_GETS.map((path) => page(path)))).map((p) => p.html),
      done.html,
      refused.html,
      (await page("/signin", form({ phone: "2015550142" }))).html,
    ];
    for (const html of pages) {
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<style/i);
      expect(html).not.toMatch(/\sstyle=/i);
    }
  });

  it("answers every form with the private class's headers, and no script or inline style", async () => {
    for (const path of PRIVATE_POSTS) {
      const response = await h.ambaron.http.request(path, form({}));
      expect(response.status, path).toBeLessThan(500);
      // A path whose handler went missing would answer 404 with these same headers. The forms on
      // fixed paths each have an answer of their own for an empty form with no session; a path
      // with a token answers 404 for one it does not know, and Disconnect for Google being off.
      expect(response.status, path).toBe(NO_SESSION_STATUS[path] ?? 404);
      expect(response.headers.get("location"), path).toBe(NO_SESSION_GOES[path] ?? null);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      expect(response.headers.get("content-security-policy"), path).not.toContain("script-src");
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      const html = await response.text();
      expect(html, path).not.toMatch(/<script/i);
      expect(html, path).not.toMatch(/<style|\sstyle=/i);
    }
  });
});

// "Nothing was changed" (refusedPage) goes back to the page the refused form was on, which the route
// names itself; nothing in the request chooses it. A form of the account goes back to the view it is
// on: the switch to Privacy, Sign out and Disconnect to Account, and the plan's forms to Plan.
describe("a form refused as from another site", () => {
  const ACCOUNT_VIEWS = ["/account", "/account/vehicles", "/account/details", "/account/privacy"];
  const BACK: Record<string, string> = {
    "/signup": "/signup",
    "/signin": "/signin",
    [`/sign-in-link/${"x".repeat(43)}`]: "/signin",
    "/account/improve": "/account/privacy",
    "/signout": "/account/details",
    "/account/plan/cancel": "/account",
    "/account/plan/cancel-now": "/account",
    "/account/plan/resume": "/account",
    "/account/plan/checkout": "/account",
    "/account/plan/free-quarter": "/account",
    "/account/card/done": "/account",
    "/account/google/disconnect": "/account/details",
    "/account/delete": "/account/details",
    "/account/delete/sign-in": "/account/details",
    "/account/vehicles/vin": "/account/vehicles",
    "/account/vehicles/vin/confirm": "/account/vehicles",
    "/account/vehicles/add": "/account/vehicles",
    "/account/vehicles/remove": "/account/vehicles",
    "/pilot/state": "/",
    [`/join/${"x".repeat(43)}`]: "/",
    "/calculator": "/calculator",
    "/waitlist": "/waitlist",
    "/waitlist/leave": "/waitlist/leave",
  };

  it("offers the way back to its own page, and to no address the request names", async () => {
    for (const [path, back] of Object.entries(BACK)) {
      const response = await h.ambaron.http.request(`${path}?back=https://elsewhere.example/x`, {
        ...form({ back: "https://elsewhere.example/y" }),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "cross-site",
          origin: "https://elsewhere.example",
          referer: "https://elsewhere.example/z",
        },
      });
      expect(response.status, path).toBe(403);
      const html = await response.text();
      expect(html, path).toContain("Nothing was changed");
      const links = [...html.matchAll(/href="([^"]*)">Go back and try again</g)].map((m) => m[1]);
      expect(links, path).toEqual([back]);
      expect(html, path).not.toContain("elsewhere");
      // Sent back to a view of the account, the page is a signed-in buyer's, and its nav says so;
      // every other refusal keeps the signed-out nav.
      if (ACCOUNT_VIEWS.includes(back)) {
        expect(html, path).toContain(
          '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>',
        );
        expect(html, path).not.toMatch(/>Log in<|>Get started</);
      } else {
        expect(html, path).toContain(">Log in</a>");
        expect(html, path).not.toContain(">Account</a>");
      }
    }
  });
});

// Signing in by email's paths (src/http/email.ts), registered only while BUYER_MAIL is on: with it
// off (the harness above) each answers 404. Each is a private page, held here as the lists above
// hold the rest, on an app with the stand-in mail.
describe("signing in by email's pages", () => {
  const mailGets = ["/signin", "/signin/phone", "/signin/code"];
  /** Each form's answer to an empty form with no session or cookie, and where a 303 goes. */
  const mailPosts: Record<string, [status: number, goes: string | null]> = {
    "/signup": [400, null],
    "/signin": [400, null],
    "/signin/phone": [200, null],
    "/signin/code": [410, null],
    "/signin/code/again": [410, null],
    "/account/email/verify": [303, "/signin"],
  };
  /** Where each one's refusal of a form from another site goes back to. */
  const mailBack: Record<string, string> = {
    "/signin": "/signin",
    "/signin/phone": "/signin",
    "/signin/code": "/signin",
    "/signin/code/again": "/signin",
    "/account/email/verify": "/account/details",
  };
  const mailOn = () => harness(database, { settings: { BUYER_MAIL: "stand-in" } });

  it("are not served with mail off", async () => {
    for (const path of ["/signin/phone", "/signin/code"]) {
      expect((await page(path)).status, path).toBe(404);
    }
    for (const path of ["/signin/phone", "/signin/code", "/signin/code/again"]) {
      expect((await page(path, form({}))).status, path).toBe(404);
    }
  });

  it("answer every GET and form with the private class's headers, and no script or inline style", async () => {
    const on = mailOn();
    const answers: [string, Response][] = [];
    for (const path of mailGets) {
      answers.push([`GET ${path}`, await on.ambaron.http.request(path)]);
    }
    for (const [path, [status, goes]] of Object.entries(mailPosts)) {
      const response = await on.ambaron.http.request(path, form({}));
      expect(response.status, path).toBe(status);
      expect(response.headers.get("location"), path).toBe(goes);
      answers.push([`POST ${path}`, response]);
    }
    for (const [label, response] of answers) {
      expectPrivate(response, label);
      const html = await response.text();
      expect(html, label).not.toMatch(/<script/i);
      expect(html, label).not.toMatch(/<style|\sstyle=/i);
    }
  });

  it("refuse a form from another site, back to the page it is on", async () => {
    const on = mailOn();
    for (const [path, back] of Object.entries(mailBack)) {
      const response = await on.ambaron.http.request(path, {
        ...form({}),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "cross-site",
        },
      });
      expect(response.status, path).toBe(403);
      const html = await response.text();
      const links = [...html.matchAll(/href="([^"]*)">Go back and try again</g)].map((m) => m[1]);
      expect(links, path).toEqual([back]);
    }
  });
});

// The footer calls what a page shows illustrative examples only on a page that shows made-up
// listings, quotes or deal sheets; the copyright line is on every page.
describe("the footer's line about examples", () => {
  const COPYRIGHT = `${String.fromCharCode(0xa9)} 2026 Ambaron.`;
  const EXAMPLES =
    '<span class="kt-foot__examples">All vehicle listings, messages, quotes, and deal sheets shown on this page are illustrative examples.</span>';

  function legal(html: string): string {
    return /<p class="kt-foot__legal">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
  }

  it("is on the public pages with examples (the home page's thread and deal sheet, the free check's made-up documents), and on no other public page", async () => {
    const withExamples = ["/", "/check", "/check/example/quote", "/check/example/repair"];
    for (const path of PUBLIC_PATHS) {
      const { html } = await page(path);
      expect(legal(html), path).toBe(
        withExamples.includes(path) ? `${COPYRIGHT} ${EXAMPLES}` : COPYRIGHT,
      );
    }
  });

  it("is on the private pages whose picture shows examples, and on no other private page", async () => {
    const withExample = [
      (await page("/signup")).html,
      (await page("/signin")).html,
      (await page("/signin", form({ phone: "2015550142" }))).html,
    ];
    for (const html of withExample) {
      expect(legal(html)).toBe(`${COPYRIGHT} ${EXAMPLES}`);
    }
    // The line goes where the picture goes: both are hidden below 960px, where a phone shows
    // the column alone, and shown from 960px.
    const css = await (
      await h.ambaron.http.request(
        /href="(\/assets\/signin\.[^"]+)"/.exec(withExample[0] ?? "")?.[1] ?? "",
      )
    ).text();
    expect(css).toMatch(
      /\.kt-signin__side \.ip,\s*\.kt-signin__side \.pc \{\s*display: none;\s*\}[\s\S]*?\.kt-foot__examples \{\s*display: none;\s*\}/,
    );
    expect(css).toMatch(
      /@media \(min-width: 960px\) \{[\s\S]*?\.kt-foot__examples \{\s*display: inline;\s*\}[\s\S]*?\.kt-signin__side \.pc \{\s*display: block;\s*\}/,
    );
    const without = [
      // One step left, the calculator's answer, the dead link pages of signing in, the sign-up cap
      // and a dealer, and the refusal.
      (await page("/signup", form({ email: "footer-test@example.com" }))).html,
      (await page("/calculator", form({ price: "30000", zip: "33101" }))).html,
      (await page(`/sign-in-link/${"x".repeat(43)}`)).html,
      (await page(`/join/${"x".repeat(43)}`)).html,
      (await page(`/dealer-invite/${"x".repeat(43)}`)).html,
      (await page("/pilot/state", form({}))).html,
    ];
    expect(without[0]).toContain("One step left");
    expect(without[1]).toContain('id="result"');
    for (const html of without) {
      expect(legal(html)).toBe(COPYRIGHT);
    }
  });

  it("sits under pictures whose example is the home page's own: the same search, car and figures", async () => {
    const home = (await page("/")).html.replaceAll(String.fromCharCode(0xb7), "&#183;");
    const signUp = (await page("/signup")).html;
    const signIn = (await page("/signin")).html;
    // The home page's thread, which the pictures take their example from.
    for (const line of [
      "2022 or newer compact SUV under $28,000, not white, near 33130",
      "$25,480 &#183; 31,204 mi",
      "About $900 under similar cars",
    ]) {
      expect(home, line).toContain(line);
    }
    for (const html of [signUp, signIn]) {
      for (const piece of [
        "2022 or newer compact SUVs",
        "Under $28,000",
        "Not white",
        "2022 Honda CR-V EX",
        "$25,480",
        "31,204 mi",
        "$900 under similar cars",
      ]) {
        expect(html, piece).toContain(piece);
      }
    }
    // Each picture's own cars, read from the picture and not from the whole page: the sign-up
    // picture is about one car, and the saved search on the sign-in picture lists three
    // different ones.
    const carsOf = (html: string, picture: string) => {
      const from = html.indexOf(`<div class="pc pc--${picture}"`);
      expect(from, picture).toBeGreaterThan(-1);
      const drawing = html.slice(from, html.indexOf("</section>", from));
      return [...drawing.matchAll(/\/assets\/(p-1[123])\./g)].map((m) => m[1]);
    };
    expect(carsOf(signUp, "watch")).toEqual(["p-11"]);
    expect(carsOf(signIn, "back")).toEqual(["p-11", "p-12", "p-13"]);
    // A phone draws no picture, and a lazy image that is not displayed is never fetched: so every
    // photograph of a picture is lazy, or a phone downloads them all for nothing.
    for (const html of [signUp, signIn]) {
      const photos = html.match(/<img [^>]*\/assets\/p-1[123]\.[^>]*>/g) ?? [];
      expect(photos.length).toBeGreaterThan(0);
      for (const tag of photos) {
        expect(tag).toMatch(/\sloading="lazy"/);
      }
    }
    for (const html of [signUp, signIn]) {
      expect(html).not.toMatch(/every listing|\b9 ?m(?:in)? ago\b/i);
    }
  });

  it("names nothing the site no longer shows", async () => {
    for (const path of [...PUBLIC_PATHS, ...PRIVATE_GETS]) {
      expect((await page(path)).html, path).not.toMatch(/ownership figures/i);
    }
  });
});

describe("the home page's words", () => {
  it("holds none of what must not go live", async () => {
    const { html } = await page("/");
    for (const word of [
      "mcp.ambaron.app",
      "ambaron.com",
      "average saved",
      'method="dialog"',
      "With Plus, at $20 a month",
      "Ambaron Plus",
    ]) {
      expect(html, word).not.toContain(word);
    }
    // The made-up figure is gone from the figures; the worked example keeps its own.
    expect(html).not.toMatch(/kt-proof__val[^>]*>\$1,153/);
  });

  it("says what the design says, with its links made real", async () => {
    const { html } = await page("/");
    // The wording study's own line (prototypes/build-16/source/COPY.md, section 3).
    expect(html).toContain(
      "The right car, a fair price in writing, and paperwork checked line by line. Without the haggling.",
    );
    expect(html).toContain('href="/signin">Log in</a>');
    expect(html).toContain('<a class="btn btn--sm" href="/signup">Get started</a>');
    expect(html).toContain('href="/pricing">Pricing</a>');
    expect(html).toContain("illustrative examples");
  });
});

describe("the pricing page", () => {
  it("states the plans' prices and the pass as a product, with no not-on-sale line", async () => {
    const { html } = await page("/pricing");
    expect(html).toContain('<span class="kt-pricing__fig">$0</span>');
    // The month leads on both paid cards alike, with what is billed under it (the lead's decision of
    // 7 December, from the study of five companies' pricing pages).
    expect(html).toContain(
      '<span class="kt-pricing__fig">$30</span> <span class="kt-pricing__unit">/ 3 months</span></span> <span class="kt-pricing__per" data-period="year"><span class="kt-pricing__fig">$90</span> <span class="kt-pricing__unit">/ year</span>',
    );
    expect(html).toContain(
      '<span class="kt-pricing__fig">$50</span> <span class="kt-pricing__unit">/ 3 months</span></span> <span class="kt-pricing__per" data-period="year"><span class="kt-pricing__fig">$150</span> <span class="kt-pricing__unit">/ year</span>',
    );
    expect(html).toContain('<span class="kt-pricing__fig">$100</span>');
    expect(html).toContain(
      '<span class="kt-pricing__fig">$20</span> <span class="kt-pricing__unit">/vehicle/month</span> <span class="kt-pricing__alt">5-vehicle minimum</span>',
    );
    // The $20-a-month Plus of November is retired, and the placeholder names of 6 December are gone.
    expect(html).not.toMatch(/\$20 a month|\$199\b|Garage|Individual/);
    // The owner, 2 December 2026: the pricing page too is written for the product as designed.
    expect(html).not.toMatch(
      /not on sale|opens first|as planned|is planned for|would then|It would be/i,
    );
    expect(html).toContain('<h2 class="kt-pricing__plan-name" id="pass-label">Buying Pass</h2>');
    expect(html).toContain("90 days");
    expect(html).toContain("Florida");
    expect(html).not.toContain("proxy number");
    expect(html).not.toMatch(/refund|trusted by|ambaron\.com/i);
  });

  it("links the answer on where to use Ambaron to the Buying Pass's waitlist, and no other page links to it", async () => {
    const { html } = await page("/pricing");
    expect(html).toContain(
      'The Buying Pass is open to buyers in Florida, with Florida dealers, and more states follow. <a href="/waitlist">Hear when yours opens</a>.</p>',
    );
    expect(html.match(/href="\/waitlist"/g)).toHaveLength(1);
    // The home page carries no link to it.
    expect((await page("/")).html).not.toContain("/waitlist");
  });

  it("marks Pricing as the current page, and sends every button to the sign-up page", async () => {
    const { html } = await page("/pricing");
    expect(html).toContain(
      '<a class="kt-nav__top" href="/pricing" aria-current="page">Pricing</a>',
    );
    expect(html).toContain('<a class="btn btn--sm" href="/signup">Get started</a>');
    // The bar's, Free's, the Buying Pass's and the closing's: the owner plan's cards draw none while
    // it is not on sale (OWNER_SALES, off here), and say nothing of why.
    const buttons = html.match(/<a class="btn [^"]*" href="[^"]*">/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    for (const button of buttons) {
      expect(button).toMatch(/href="\/signup">$/);
    }
  });
});

// The owner's decisions of 29 and 30 November: dealers are reached by email only, and the pass's
// financing comparison, contract review and pickup or delivery are put off until after launch. The
// pricing page says exactly what a payment buys, so it names none of them. The home page is written
// for the product as it is designed, in the wording study's own lines (the owner, 2 December 2026:
// "You dont know what can be added or done not just tomorrow but later in the line so being 100% on
// what we currently have is not helpful"), so it is held only to what is about facts and money: no
// result promised here, and no partner, figure or customer in the tests below.
describe("what the public pages may not say the product does", () => {
  const PUT_OFF: Record<string, RegExp> = {
    "a financing comparison": /financ|loan offer|lender|refinanc|\bAPR\b/i,
    "contract review": /contract|paperwork|e-signature|before you sign/i,
    "pickup or delivery": /deliver|\bpick ?up\b|\bpickup\b/i,
    "texting or chatting with dealers": /\btexting\b[^.<]*\bdealer|\btext &amp; email\b|\bchat\b/i,
    "a ChatGPT app or an MCP server": /ChatGPT|\bMCP\b/,
  };
  const PROMISED = /\bquotes coming\b/i;

  it("names none of the put-off things on the pricing page, and no dealer channel but email", async () => {
    const { html } = await page("/pricing");
    for (const [what, pattern] of Object.entries(PUT_OFF)) {
      expect(html, what).not.toMatch(pattern);
    }
  });

  it("promises no result on either page", async () => {
    for (const path of ["/", "/pricing"]) {
      expect((await page(path)).html, path).not.toMatch(PROMISED);
    }
  });

  it("gives the home page the study's channels: Text, Email and Chat", async () => {
    const { html } = await page("/");
    const words = [...html.matchAll(/<h3 class="kt-reach__word" id="[^"]*">([^<]*)<\/h3>/g)];
    expect(words.map((m) => String(m[1]))).toEqual(["Text", "Email", "Chat"]);
  });

  it("has no partner strip and none of the figures without a source", async () => {
    const { html } = await page("/");
    expect(html).not.toMatch(/Partner|kt-hero__logos|kt-hero__cells/);
    expect(html).not.toMatch(/~14 hrs|\$601|kt-proof__stat/);
  });
});

// The second copy pass of 30 November: the home page shows only what launches.
describe("the home page shows only what launches", () => {
  it("has a nav of exactly Product, Channels and Pricing, in the bar and in the phone menu", async () => {
    for (const path of ["/", "/pricing"]) {
      const { html } = await page(path);
      const bar = /<nav class="kt-nav__links"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
      const sheet = /<div class="kt-nav__sheet"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
      const words = (part: string) =>
        [...part.matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map((m) => String(m[1]));
      // The bar's three words: Product opens the panel and is no link; the other two are links.
      const tops = [...bar.matchAll(/class="kt-nav__top"[^>]*>([^<]*)</g)].map((m) => String(m[1]));
      expect(tops, path).toEqual(["Product", "Channels", "Pricing"]);
      // The panel's links go only to places the footer's columns already go to, and to the
      // section of the home page on what each car comes with.
      const panel = [...bar.matchAll(/<a class="kt-nav__go" href="([^"]*)"[^>]*><b>([^<]*)<\/b>/g)];
      const here = (address: string) => (path === "/" ? address.replace(/^\/(?=#)/, "") : address);
      expect(
        panel.map((m) => [m[2], m[1]]),
        path,
      ).toEqual([
        ["How it works", here("/#what")],
        ["The whole picture", here("/#cards")],
        ["Buying Pass", here("/#sheet")],
        ["Channels", here("/#reach")],
        ["Plans", "/pricing"],
        ["Out-the-door calculator", "/calculator"],
      ]);
      expect(words(sheet).slice(0, 3), path).toEqual(["Product", "Channels", "Pricing"]);
      // The phone menu ends with Log in and, held at the bottom of the screen, the main button.
      expect(words(sheet).slice(3), path).toEqual(["Log in", "Get started"]);
    }
  });

  it("links nowhere to the ownership section, which is gone", async () => {
    for (const path of ["/", "/pricing"]) {
      const { html } = await page(path);
      expect(html, path).not.toMatch(/#after\b|id="after"|>Ownership</);
    }
  });

  it("holds none of the lines this pass replaced", async () => {
    for (const path of ["/", "/pricing"]) {
      const { html } = await page(path);
      for (const gone of [
        /\b9 ?m(?:in)? ago\b/,
        /buyer's-agent or auto-broker license/,
        /The whole purchase, handled in one thread/,
        /every listing/i,
        /marketplaces/i,
        /exactly what was said/,
        /verified/i,
      ]) {
        expect(html, `${path}: ${gone}`).not.toMatch(gone);
      }
    }
    const { html } = await page("/");
    expect(html).toContain("Listed today,");
    // The second step's sentence, in the wording study's shape (two quality words on the thing,
    // what it does, then "so" and what it gives).
    expect(html).toContain("Always-on, intelligent search across dealer listings");
  });

  // The sections that showed a quote being accepted (by a tap on a texted link) are parked while
  // the home page shows the watch; what must still hold is that nothing asks for a typed YES.
  it("never shows a quote accepted by a typed YES", async () => {
    const { html } = await page("/");
    expect(html).not.toMatch(/Reply YES|>\s*YES\s*</);
  });

  it("serves nothing from the parked parts, and reads none of them", async () => {
    const files = [...siteAssets().keys()];
    expect(files.filter((file) => file.startsWith("parked/"))).toEqual([]);
    const home = (await page("/")).html;
    for (const marker of ["kt-after__", "kt-how__checklist", "kt-hero__cells"]) {
      expect(home, marker).not.toContain(marker);
    }
    const parked = readdirSync(`${SITE_FOLDER}parked`, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    expect(parked).toContain("README.md");
    for (const name of parked) {
      const stem = name.replace(/\.[a-z0-9]+$/, "");
      expect(
        [...siteAssets().values()].some((a) => a.name.startsWith(`${stem}.`)),
        name,
      ).toBe(false);
    }
    // And what was read, not only what is served: every folder listed and every file read under
    // site/ goes through one reader, which keeps the list. By now the app has been built and every
    // page of each class asked for, so the list is the whole of what a start and its pages touch.
    for (const path of [...PUBLIC_PATHS, ...PRIVATE_GETS]) {
      await page(path);
    }
    const touched = siteFolderTouched();
    expect(touched).toContain("parts/home/10-hero.html");
    expect(touched).toContain("parts/shared/foot.html");
    expect(touched).toContain("css/base.css");
    expect(touched).toContain("fonts/");
    for (const path of touched) {
      expect(path, path).toMatch(/^(?:css|js|img|fonts|parts)\//);
    }
    // The reader is the only way in: no other source file names the site's folder.
    const sources = readdirSync(`${SITE_FOLDER}../src`, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => `${entry.parentPath}/${entry.name}`.replaceAll("\\", "/"));
    const naming = sources.filter((file) => readFileSync(file, "utf8").includes("SITE_FOLDER"));
    expect(naming.map((file) => file.slice(file.indexOf("/src/") + 1))).toEqual([
      "src/site/assets.ts",
    ]);
  });
});

describe("the one script", () => {
  const script = readFileSync(`${SITE_FOLDER}js/site.js`, "utf8");

  it("is what keeps the nav at the top: without it the bar scrolls away and never lies over the text", async () => {
    // Only the script gives the bar its ground as the page scrolls, so the bar is sticky only
    // once the script has marked it. A private page has no script; a public one may run without.
    const nav = new TextDecoder().decode(siteAssets().get("css/nav.css")?.body);
    const base = /\.kt-nav \{([^}]*)\}/.exec(nav)?.[1] ?? "";
    expect(base).toContain("position: relative;");
    expect(base).not.toMatch(/sticky|(?:^|\s)top:/);
    expect(nav).toMatch(
      /\.kt-nav\.is-live \{\s*position: sticky;\s*top: env\(safe-area-inset-top, 0px\);\s*\}/,
    );
    expect(nav.match(/sticky/g)).toHaveLength(1);
    expect(script).toContain('nav.classList.add("is-live");');
  });

  it("keeps the account's floating tabs under the bar, so the open menu covers them", () => {
    // The menu is a fixed sheet inside the bar, so it is stacked at the bar's level. The account's
    // tabs come later in the page: at the same level they lay over the open menu, and on a phone
    // held sideways they covered its "Account" row.
    const level = (sheet: string, rule: RegExp) => {
      const css = new TextDecoder().decode(siteAssets().get(sheet)?.body);
      return Number(/z-index: (\d+);/.exec(rule.exec(css)?.[1] ?? "")?.[1]);
    };
    const bar = level("css/nav.css", /\.kt-nav \{([^}]*)\}/);
    const tabs = level("css/account.css", /\.kt-account__nav \{\s*position: fixed;([^}]*)\}/);
    expect(bar).toBeGreaterThan(0);
    expect(tabs).toBeGreaterThan(0);
    expect(tabs).toBeLessThan(bar);
  });

  it("cannot send anything anywhere or run code it was not shipped with", () => {
    expect(script).not.toMatch(
      /\bfetch\b|XMLHttpRequest|sendBeacon|WebSocket|EventSource|\bimport\s*\(|\beval\b|new\s+Function/,
    );
  });

  it("never reads a form's field, and never writes a style attribute", () => {
    expect(script).not.toMatch(/email/i);
    expect(script).not.toContain(".value");
    expect(script).not.toMatch(/setAttribute\(\s*["']style|innerHTML|outerHTML|insertAdjacentHTML/);
  });
});

// The third class (src/site/policy.ts): the card page, the one page behind a session that loads a
// script. Built here from the app's own account service with a hand-made PlanManagement, since a
// card set-up needs the payment provider.
describe("the card page", () => {
  const SETUP = "seti_1SitePages_7";
  const SECRET = `${SETUP}_secret_k`;
  const KEY = "pk_test_site";
  const plans: PlanManagement = {
    planBilling: async () => ({
      connected: true,
      hasProviderCustomer: true,
      status: "active",
      endsAtPeriodEnd: false,
      periodEndsAt: new Date("2026-12-28T15:00:00Z"),
      term: "quarter",
      cardForm: true,
      checking: false,
    }),
    cancelAtPeriodEnd: async () => "refused",
    cancelNow: async () => "refused",
    resume: async () => "not_confirmed",
    refresh: async () => true,
    planCheckout: async () => ({ kind: "failed" }),
    redeemCredit: async () => ({ kind: "none" }),
    cardSetup: async () => ({
      kind: "ready",
      setupId: SETUP,
      clientSecret: SECRET,
      publishableKey: KEY,
    }),
    applyCard: async () => "not_finished",
  };

  /** A buyer with a search and an email, signed in: their cookie and what the page must not show. */
  async function signedIn() {
    const buyers = harness(database, {
      script: searchScript({ "find me a cr-v": once("save_search", CRV) }),
    });
    const phone = "+12025559911";
    await says(buyers, phone, "hi");
    await says(buyers, phone, "find me a cr-v");
    await setCard(await buyers.scopeFor(phone), { email: "card-page@example.com" });
    await buyers.ambaron.http.request("/signin", form({ phone }));
    await buyers.ambaron.account.settled();
    const link = buyers.messaging
      .bodies(phone)
      .flatMap((body) => [...body.matchAll(/\/sign-in-link\/([A-Za-z0-9_-]+)/g)])
      .map((m) => String(m[1]))
      .at(-1);
    const tapped = await buyers.ambaron.http.request(`/sign-in-link/${link}`, { method: "POST" });
    const cookie = String(tapped.headers.get("set-cookie")?.split(";")[0]);
    const app = new Hono();
    registerEveryAnswersHeaders(app);
    registerSite(app, { baseUrl: "https://ambaron.test" });
    registerAccount(app, {
      account: buyers.ambaron.account,
      baseUrl: "https://ambaron.test",
      plans,
    });
    return { app, cookie, phone };
  }

  it("is the only page behind a session with a script: two, deferred, Stripe's then ours", async () => {
    const { app, cookie, phone } = await signedIn();
    // The account's three views, for a buyer with a search: private pages with no script, and
    // none of them shows a search or a car (those belong to the page where the agent is used).
    const views: Record<string, string> = {};
    for (const path of ["/account", "/account/details", "/account/privacy"]) {
      const view = await app.request(path, { headers: { cookie } });
      expect(view.status, path).toBe(200);
      expect(view.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      const html = await view.text();
      expect(html, path).not.toMatch(/<script/i);
      expect(html, path).not.toMatch(/Honda|CR-V|33101/);
      views[path] = html;
    }
    // The plan says in one line how a search is changed, since the buyer has one.
    expect(views["/account"]).toContain("To change, pause, or stop a search, open your searches.");
    // The Plan view of a buyer on Free draws no form while the owner plan is not on sale: the
    // session's form token is read from the Privacy view's switch.
    const token = String(
      /name="form" value="([0-9a-f]{64})"/.exec(String(views["/account/privacy"]))?.[1],
    );
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // Every answer of the plan's forms, signed in, is a private page with no script.
    for (const [path, fields] of [
      ["/account/plan/cancel", {}],
      ["/account/plan/resume", {}],
      ["/account/plan/checkout", { plan: "owner_small", term: "quarter" }],
      ["/account/plan/free-quarter", {}],
      ["/account/card/done", { setup: SETUP }],
    ] as const) {
      const response = await app.request(path, {
        ...form({ form: token, ...fields }),
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      });
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      expect(await response.text(), path).not.toMatch(/<script/i);
    }

    const card = await app.request("/account/card", { headers: { cookie } });
    expect(card.status).toBe(200);
    expect(card.headers.get("content-security-policy")).toBe(CARD_CSP);
    expect(card.headers.get("cache-control")).toBe("no-store");
    expect(card.headers.get("x-content-type-options")).toBe("nosniff");
    expect(card.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await card.text();
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    expect(scripts.map((m) => m[0].replace(/>[\s\S]*$/, ">"))).toEqual([
      `<script src="${STRIPE_JS}" defer>`,
      expect.stringMatching(/^<script src="\/assets\/card\.[0-9a-f]{10}\.js" defer>$/),
    ]);
    // Neither is inline.
    expect(scripts.map((m) => m[1])).toEqual(["", ""]);
    expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=|javascript:/i);
    // Our script is a file the app serves as a script.
    const ours = String(/src="(\/assets\/card\.[0-9a-f]{10}\.js)"/.exec(html)?.[1]);
    const served = await app.request(ours);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("text/javascript; charset=utf-8");

    // Nothing of the buyer's: no phone digits, no email, no search, no plan line.
    expect(html).not.toContain(phone.slice(-4));
    expect(html).not.toMatch(
      /card-page@example\.com|Honda|CR-V|33101|saved search|Ambaron Free|Ambaron Plus|Garage/,
    );
    // The only values written into it are the session's form token and the set-up's id, secret
    // and the publishable key.
    // (The site's nav carries the design's data-look; the page's own part is its <main>.)
    const main = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
    const values = [...main.matchAll(/\s(?:value|data-[a-z]+)="([^"]*)"/g)].map((m) => m[1]);
    expect(values.sort()).toEqual([KEY, SECRET, SETUP, token].sort());

    // A POST to its path is not the card page: it keeps the private class's header.
    const posted = await app.request("/account/card", {
      ...form({ form: token }),
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    });
    expect(posted.status).toBe(404);
    expect(posted.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
  });
});

// Google sign-in's pages (docs/account.md, "Signing in with Google"), with Google on: built here
// from the app's own account service with a hand-made door, since the flow needs Google. Every one
// is a private page with no script, and no page names a Google host of its own: the one way to
// Google is the start route's redirect, whose address is a header and the door's (here a made-up
// host), for the two forms' "Continue with Google" and the account page's "Connect Google" alike.
describe("the Google sign-in pages", () => {
  const GOOGLE_HOSTS = /google\.com|googleapis|gstatic|googleusercontent|googletagmanager/i;
  const proof = { sub: "1098765", email: "maya@gmail.com", authoritative: true };
  const plans: PlanManagement = {
    planBilling: async () => ({
      connected: false,
      hasProviderCustomer: false,
      status: "none",
      endsAtPeriodEnd: false,
      periodEndsAt: undefined,
      term: null,
      cardForm: false,
      checking: false,
    }),
    cancelAtPeriodEnd: async () => "off",
    cancelNow: async () => "off",
    resume: async () => "off",
    refresh: async () => true,
    planCheckout: async () => ({ kind: "off" }),
    redeemCredit: async () => ({ kind: "none" }),
    cardSetup: async () => ({ kind: "off" }),
    applyCard: async () => "off",
  };

  /**
   * A door whose next answers the test sets. Signing in goes through the account's own service,
   * so a sign-in's session is a real one; the flow itself, which needs Google, is the test's.
   */
  function door(next: { returns?: GoogleReturn; connect?: GoogleConnectAnswer }): GoogleDoor {
    return {
      enabled: true,
      start: async () => ({ redirectTo: "https://accounts.example/auth?s=1", cookie: "sealed" }),
      finish: async () => next.returns ?? { kind: "failed", cookie: "clear" },
      signIn: (proved) => h.ambaron.account.googleSignIn(proved),
      connect: async () => next.connect ?? "connected",
      disconnect: async () => true,
    };
  }

  function app(google: GoogleDoor): Hono {
    const site = new Hono();
    registerEveryAnswersHeaders(site);
    registerSite(site, { baseUrl: "https://ambaron.test" });
    registerAccount(site, {
      account: h.ambaron.account,
      baseUrl: "https://ambaron.test",
      plans,
      google,
      // Every buyer here may text, so a Google account with no phone is offered "One step left".
      mayTextFor: async () => true,
    });
    return site;
  }

  it("are private pages with no script, and none names a Google host", async () => {
    const phone = "+12025559922";
    await says(h, phone, "hi");
    await h.ambaron.http.request("/signin", form({ phone }));
    await h.ambaron.account.settled();
    const link = h.messaging
      .bodies(phone)
      .flatMap((body) => [...body.matchAll(/\/sign-in-link\/([A-Za-z0-9_-]+)/g)])
      .map((m) => String(m[1]))
      .at(-1);
    const tapped = await h.ambaron.http.request(`/sign-in-link/${link}`, { method: "POST" });
    const cookie = String(tapped.headers.get("set-cookie")?.split(";")[0]);
    const cookieName = cookie.split("=")[0];
    const customerId = (await h.scopeFor(phone)).customerId;
    const sessionId = String((await h.ambaron.account.session(cookie.split("=")[1]))?.id);
    const accountOf = vi.spyOn(h.ambaron.account, "googleAccountOf");
    // A Google account that has not texted yet, signed in by the account's own service: its
    // session opens "One step left" at /account/phone.
    const fresh = await h.ambaron.account.googleSignIn({
      sub: "2098765",
      email: "lin.maya@gmail.com",
      authoritative: true,
    });
    expect(fresh.kind).toBe("session");
    const googleCookie = `${cookieName}=${fresh.kind === "session" ? fresh.secret : ""}`;

    const answers: {
      label: string;
      google: GoogleDoor;
      path: string;
      status: number;
      cookie?: string;
      /** What the account's Google account is read as for this answer alone. */
      googleAccount?: GoogleAccountView;
    }[] = [
      { label: "sign-in form", google: door({}), path: "/signin", status: 200 },
      { label: "sign-up form", google: door({}), path: "/signup", status: 200 },
      { label: "start", google: door({}), path: "/auth/google/start?for=signin", status: 303 },
      {
        label: "start of a connect",
        google: door({}),
        path: "/auth/google/start?for=connect",
        status: 303,
      },
      { label: "failed", google: door({}), path: "/auth/google/callback?code=c", status: 400 },
      {
        label: "taken",
        google: door({
          returns: { kind: "proved", intent: "connect", connect: { customerId, sessionId }, proof },
          connect: "taken",
        }),
        path: "/auth/google/callback?code=c",
        status: 409,
      },
      {
        label: "one step left",
        google: door({}),
        path: "/account/phone",
        status: 200,
        cookie: googleCookie,
      },
    ];
    const id = "3f2a9c1e-7b4d-4e8f-a6c5-1d0b9e8f7a62";
    for (const state of [
      { state: "none" },
      { state: "connected", id, email: "maya@gmail.com", authoritative: true },
    ] as const) {
      // The Sign-in card, with Connect Google or Disconnect, is on the Account view.
      answers.push({
        label: `account, ${state.state}`,
        google: door({}),
        path: "/account/details",
        status: 200,
        googleAccount: state,
      });
    }
    for (const answer of answers) {
      // Set just before the one request it is for: the start of a connect reads it too.
      if (answer.googleAccount !== undefined) {
        accountOf.mockResolvedValueOnce(answer.googleAccount);
      }
      const response = await app(answer.google).request(answer.path, {
        headers: { cookie: answer.cookie ?? cookie },
      });
      expect(response.status, answer.label).toBe(answer.status);
      expect(response.headers.get("content-security-policy"), answer.label).toBe(PRIVATE_CSP);
      expect(response.headers.get("cache-control"), answer.label).toBe("no-store");
      expect(response.headers.get("referrer-policy"), answer.label).toBe("no-referrer");
      const html = await response.text();
      expect(html, answer.label).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
      expect(html, answer.label).not.toMatch(GOOGLE_HOSTS);
      if (answer.status === 303) {
        // The one way to Google: the start route's redirect to the door's address exactly.
        expect(response.headers.get("location"), answer.label).toBe(
          "https://accounts.example/auth?s=1",
        );
      }
      if (answer.label === "account, none") {
        expect(html).toContain('href="/auth/google/start?for=connect"');
      }
      if (answer.label === "account, connected") {
        expect(html).toContain('action="/account/google/disconnect"');
      }
      if (answer.label === "one step left") {
        expect(html).toContain("One step left.");
        expect(html).toContain("Signed in with Google as");
        // No address of another site but the messages app's.
        expect(
          addresses(html).filter(
            (a) => !a.startsWith("/") && !a.startsWith("#") && !a.startsWith("sms:"),
          ),
          answer.label,
        ).toEqual([]);
      }
    }

    // Disconnect, the row's one form, answers with a redirect back to the row on the Account view,
    // under the private header. The token is the Account view's, which carries it whatever the plan.
    const page = await (
      await app(door({})).request("/account/details", { headers: { cookie } })
    ).text();
    const token = String(/name="form" value="([0-9a-f]{64})"/.exec(page)?.[1]);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const response = await app(door({})).request("/account/google/disconnect", {
      ...form({ form: token, account: id }),
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account/details#signin");
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    accountOf.mockRestore();
  });

  it("leaves every page the app serves without a Google host, with Google off", async () => {
    for (const path of [...PUBLIC_PATHS, ...PRIVATE_GETS]) {
      const html = await (await h.ambaron.http.request(path)).text();
      expect(html, path).not.toMatch(GOOGLE_HOSTS);
    }
  });
});

// The Desk link's pages (docs/desk.md) are private pages, served only while DESK_LINK is on. The
// app's wiring is the lead's, so they are served here as the app will serve them: the site's
// headers on every answer and the Desk's routes on stub functions. When the app registers them,
// `/desk/<token>` joins PRIVATE_GETS and PRIVATE_POSTS above.
describe("the Desk link's pages", () => {
  const TOKEN = `00000000-0000-4000-8000-000000000000.${"a".repeat(32)}`;
  const PATH = `/desk/${TOKEN}`;
  const FILLED = {
    price: "28,500",
    fee_label_1: "Doc fee",
    fee_amount_1: "999",
    tax: "1,770",
    gov_fees: "425.10",
    total: "31,694.10",
    vin: "1HGCV1F30PA000123",
  };
  function deskApp(open: boolean) {
    const app = new Hono();
    registerEveryAnswersHeaders(app);
    registerDeskRoutes(app, {
      baseUrl: "https://ambaron.test",
      readDesk: async () =>
        open
          ? {
              status: "open",
              dealershipName: "Coral Springs Honda",
              car: {
                year: 2023,
                make: "Honda",
                model: "CR-V",
                trim: "EX-L",
                vin: "1HGCV1F30PA000123",
                stockNumber: "H1234",
              },
              zip: "33101",
              current: null,
            }
          : { status: "closed" },
      submitDesk: async () => ({ status: "stored" }),
    });
    return app;
  }

  it("answers every page and form with the private class's headers, and no script or style", async () => {
    const app = deskApp(true);
    const answers: [string, Response][] = [
      ["GET", await app.request(PATH)],
      ["review", await app.request(PATH, form({ ...FILLED, step: "review" }))],
      ["refusal", await app.request(PATH, form({ step: "review" }))],
      ["edit", await app.request(PATH, form({ ...FILLED, step: "edit" }))],
      ["send", await app.request(PATH, form({ ...FILLED, step: "send" }))],
      ["closed", await deskApp(false).request(PATH)],
      ["no token", await app.request("/desk/")],
    ];
    for (const [label, response] of answers) {
      expectPrivate(response, label);
      expect(response.headers.get("x-robots-tag"), label).toBe("noindex");
      const html = await response.text();
      expect(html, label).not.toMatch(/<script/i);
      expect(html, label).not.toMatch(/<style|\sstyle=/i);
      expect(html, label).toContain('<meta name="robots" content="noindex">');
      expect(html, label).not.toContain("a".repeat(32));
    }
    expect(answers.map(([, response]) => response.status)).toEqual([
      200, 200, 400, 200, 200, 404, 404,
    ]);
  });

  it("refuses a form posted from another site", async () => {
    const response = await deskApp(true).request(PATH, {
      ...form({ ...FILLED, step: "send" }),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(response.status).toBe(403);
    expectPrivate(response, "refused");
    expect(await response.text()).toContain("Nothing was changed");
  });
});
