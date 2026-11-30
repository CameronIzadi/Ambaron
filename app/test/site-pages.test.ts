// The website's two classes of page (src/site/policy.ts) as the app serves them: the headers of
// each, what a public page may load and link to, what a private page may not hold, the words the
// home and pricing pages must and must not carry, and what the one script may not do.

import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { SITE_FOLDER } from "../src/site/assets.js";
import { PRIVATE_CSP, PUBLIC_CSP, registerPagePath } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  h = harness(database);
});
afterAll(async () => {
  await database.close();
});

/** The public pages. A later page of this class is added here. */
const PUBLIC_PATHS = ["/", "/pricing"];

/**
 * Pages a public page links to that a later piece of work builds: the two policy pages, linked from
 * the footer. Whoever builds one takes it out of this list, and the link test then asks it to answer.
 */
const COMING_PATHS = ["/terms", "/privacy"];

/** Every private page that answers a GET, and the class's pages that only answer a form. */
const PRIVATE_GETS = ["/signup", "/signin", `/sign-in-link/${"x".repeat(43)}`, "/account"];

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
  it("are the two fixed policies", () => {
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
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
    }
  });

  it("go on an error answer too, for a path of either class", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const kind of ["public", "private"] as const) {
      const app = new Hono();
      app.onError((_error, c) => c.json({ error: "internal error" }, 500));
      registerPagePath(app, "/broken", kind, {
        baseUrl: "https://ambaron.test",
        refused: () => "",
      });
      app.get("/broken", () => {
        throw new Error("the page could not be made");
      });
      const response = await app.request("/broken");
      expect(response.status, kind).toBe(500);
      expect(response.headers.get("content-security-policy"), kind).toBe(
        kind === "public" ? PUBLIC_CSP : PRIVATE_CSP,
      );
      expect(response.headers.get("x-content-type-options"), kind).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), kind).toBe("no-referrer");
      expect(response.headers.get("cache-control"), kind).toBe(
        kind === "public" ? null : "no-store",
      );
    }
    logged.mockRestore();
  });

  it("leave the app's other routes as they were", async () => {
    const response = await h.ambaron.http.request("/health");
    expect(response.headers.get("content-security-policy")).toBe(null);
  });
});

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
        if (anchor !== undefined) {
          const html2 = pages.get(where) ?? (await page(where)).html;
          expect(ids(html2).has(anchor), `${path}: ${address}`).toBe(true);
        }
      }
    }
  });

  it("works with script off: the menu is a details element, the fields are forms that post", async () => {
    for (const path of PUBLIC_PATHS) {
      const { html } = await page(path);
      expect(html, path).toMatch(
        /<details class="kt-nav__more">\s*<summary class="kt-nav__menu">[\s\S]*?<\/summary>\s*<div class="kt-nav__sheet"/,
      );
      expect(html, path).not.toMatch(/\shidden[\s>]/);
      expect(html, path).not.toContain('method="dialog"');
      for (const one of html.match(/<form [^>]*>/g) ?? []) {
        expect(one, path).toMatch(/ method="post" action="\/signup">$/);
      }
    }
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
    ]) {
      expect(html, word).not.toContain(word);
    }
    // The made-up figure is gone from the figures; the worked example keeps its own.
    expect(html).not.toMatch(/kt-proof__val[^>]*>\$1,153/);
  });

  it("says what the design says, with its links made real", async () => {
    const { html } = await page("/");
    expect(html).toContain(
      "The right car, a fair price in writing, and paperwork checked line by line.",
    );
    expect(html).toContain('href="/signin">Log in</a>');
    expect(html).toContain('<a class="btn btn--sm" href="#start">Get started</a>');
    expect(html).toContain('href="/pricing">Pricing</a>');
    expect(html).toContain("illustrative examples");
  });
});

describe("the pricing page", () => {
  it("states the three prices and that the pass is not on sale", async () => {
    const { html } = await page("/pricing");
    expect(html).toContain('<span class="kt-pricing__fig">$0</span>');
    expect(html).toContain('<span class="kt-pricing__fig">$20</span>');
    expect(html).toContain('<span class="kt-pricing__fig">$199</span>');
    expect(html).toContain("Not on sale yet.");
    expect(html).toContain("90 days");
    expect(html).toContain("Florida");
    expect(html).not.toContain("proxy number");
    expect(html).not.toMatch(/refund|trusted by|ambaron\.com/i);
  });

  it("marks Pricing as the current page, and sends every button to the page's email field", async () => {
    const { html } = await page("/pricing");
    expect(html).toContain('<a href="/pricing" aria-current="page">Pricing</a>');
    expect(html).toContain('<a class="btn btn--sm" href="#close">Get started</a>');
    for (const button of html.match(/<a class="btn [^"]*" href="[^"]*">/g) ?? []) {
      expect(button).toMatch(/href="#close">$/);
    }
  });
});

describe("the one script", () => {
  const script = readFileSync(`${SITE_FOLDER}js/site.js`, "utf8");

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
