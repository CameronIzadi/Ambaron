// The website's two classes of page (src/site/policy.ts) as the app serves them: the headers of
// each, what a public page may load and link to, what a private page may not hold, the words the
// home and pricing pages must and must not carry, and what the one script may not do.

import { readdirSync, readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { SITE_FOLDER, siteAssets } from "../src/site/assets.js";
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
const PUBLIC_PATHS = ["/", "/pricing", "/calculator", "/terms", "/privacy"];

/**
 * Pages a public page links to that a later piece of work builds: the two policy pages, linked from
 * the footer. Whoever builds one takes it out of this list, and the link test then asks it to answer.
 */
const COMING_PATHS: string[] = [];

/** Every private page that answers a GET, and the class's pages that only answer a form. */
const PRIVATE_GETS = ["/signup", "/signin", `/sign-in-link/${"x".repeat(43)}`, "/account"];
PRIVATE_GETS.push(`/dealer-invite/${"x".repeat(43)}`, `/dealer-confirm/${"x".repeat(43)}`);
PRIVATE_GETS.push(`/join/${"x".repeat(43)}`);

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
  "/waitlist/state",
  `/join/${"x".repeat(43)}`,
  `/dealer-invite/${"x".repeat(43)}`,
  `/dealer-confirm/${"x".repeat(43)}`,
  "/calculator",
];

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
      // Every form posts to /signup, but the calculator's own, which posts to itself, at its answer.
      const forms = html.match(/<form [^>]*>/g) ?? [];
      const own = forms.filter((one) => / method="post" action="\/calculator#result">$/.test(one));
      expect(own, path).toHaveLength(path === "/calculator" ? 1 : 0);
      for (const one of forms.filter((f) => !own.includes(f))) {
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

  it("answers every form with the private class's headers, and no script or inline style", async () => {
    for (const path of PRIVATE_POSTS) {
      const response = await h.ambaron.http.request(path, form({}));
      expect(response.status, path).toBeLessThan(500);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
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
// names itself; nothing in the request chooses it.
describe("a form refused as from another site", () => {
  const BACK: Record<string, string> = {
    "/signup": "/signup",
    "/signin": "/signin",
    [`/sign-in-link/${"x".repeat(43)}`]: "/signin",
    "/account/improve": "/account",
    "/signout": "/account",
    "/waitlist/state": "/",
    [`/join/${"x".repeat(43)}`]: "/",
    "/calculator": "/calculator",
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
    }
  });
});

// The footer calls what a page shows illustrative examples only on a page that shows made-up
// listings, quotes or deal sheets; the copyright line is on every page.
describe("the footer's line about examples", () => {
  const COPYRIGHT = `${String.fromCharCode(0xa9)} 2026 Ambaron.`;
  const EXAMPLES =
    '<span class="kt-foot__examples">All vehicle listings, quotes, and deal sheets shown on this page are illustrative examples.</span>';

  function legal(html: string): string {
    return /<p class="kt-foot__legal">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
  }

  it("is on the public page with the example thread and deal sheet, and on no other public page", async () => {
    for (const path of PUBLIC_PATHS) {
      const { html } = await page(path);
      expect(legal(html), path).toBe(path === "/" ? `${COPYRIGHT} ${EXAMPLES}` : COPYRIGHT);
    }
  });

  it("is on the private pages that draw the example phone, and on no other private page", async () => {
    const withExample = [
      (await page("/signup")).html,
      (await page("/signin")).html,
      (await page("/signin", form({ phone: "2015550142" }))).html,
    ];
    for (const html of withExample) {
      expect(legal(html)).toBe(`${COPYRIGHT} ${EXAMPLES}`);
    }
    // The line goes where the drawn phone goes: both are hidden below 960px, where a phone shows
    // the column alone, and shown from 960px.
    const css = await (
      await h.ambaron.http.request(
        /href="(\/assets\/signin\.[^"]+)"/.exec(withExample[0] ?? "")?.[1] ?? "",
      )
    ).text();
    expect(css).toMatch(
      /\.kt-signin__side \{\s*display: none;\s*\}[\s\S]*?\.kt-foot__examples \{\s*display: none;\s*\}/,
    );
    expect(css).toMatch(
      /\.kt-foot__examples \{\s*display: inline;\s*\}\s*\.kt-signin__side \{\s*align-self: start;\s*display: grid;/,
    );
    const without = [
      // One step left, the calculator's answer, the dead link pages of signing in, the waitlist
      // and a dealer, and the refusal.
      (await page("/signup", form({ email: "footer-test@example.com" }))).html,
      (await page("/calculator", form({ price: "30000", zip: "33101" }))).html,
      (await page(`/sign-in-link/${"x".repeat(43)}`)).html,
      (await page(`/join/${"x".repeat(43)}`)).html,
      (await page(`/dealer-invite/${"x".repeat(43)}`)).html,
      (await page("/waitlist/state", form({}))).html,
    ];
    expect(without[0]).toContain("One step left");
    expect(without[1]).toContain('id="result"');
    for (const html of without) {
      expect(legal(html)).toBe(COPYRIGHT);
    }
  });

  it("sits under a drawn phone that says what the home page's thread says", async () => {
    const home = (await page("/")).html;
    const signUp = (await page("/signup")).html;
    const signIn = (await page("/signin")).html;
    for (const line of [
      "2022 or newer compact SUV, under $28,000 out the door, not white",
      "Got it. Watching dealer listings within 50 miles.",
      "$25,480 &#183; about $900 under market",
      "Listed today. Want written quotes from three dealers?",
    ]) {
      expect(home.replaceAll(String.fromCharCode(0xb7), "&#183;"), line).toContain(line);
      expect(signUp, line).toContain(line);
    }
    expect(signIn).toContain("Listed today. Want written quotes from three dealers?");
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
    ]) {
      expect(html, word).not.toContain(word);
    }
    // The made-up figure is gone from the figures; the worked example keeps its own.
    expect(html).not.toMatch(/kt-proof__val[^>]*>\$1,153/);
  });

  it("says what the design says, with its links made real", async () => {
    const { html } = await page("/");
    expect(html).toContain(
      "The right car, a fair price in writing, and every quote checked line by line.",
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

// The owner's decisions of 29 and 30 November: dealers are reached by email only, and the pass's
// financing comparison, contract review and pickup or delivery are put off until after launch. Each
// pattern would have caught a line the copy pass of 30 November took out, and none matches a true one.
describe("what the public pages may not say the product does", () => {
  const PUT_OFF: Record<string, RegExp> = {
    "a financing comparison": /financ|loan offer|lender|refinanc|\bAPR\b/i,
    "contract review": /contract|paperwork|e-signature|before you sign/i,
    "pickup or delivery": /deliver|\bpick ?up\b|\bpickup\b/i,
    "texting or chatting with dealers": /\btexting\b[^.<]*\bdealer|\btext &amp; email\b|\bchat\b/i,
    "a ChatGPT app or an MCP server": /ChatGPT|\bMCP\b/,
    "a result promised": /\bquotes coming\b/i,
  };

  it("names none of the put-off things, no dealer channel but email, and promises no result", async () => {
    for (const path of ["/", "/pricing"]) {
      const { html } = await page(path);
      for (const [what, pattern] of Object.entries(PUT_OFF)) {
        expect(html, `${path}: ${what}`).not.toMatch(pattern);
      }
    }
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
      expect(words(bar), path).toEqual(["Product", "Channels", "Pricing"]);
      expect(words(sheet).slice(0, 3), path).toEqual(["Product", "Channels", "Pricing"]);
      expect(words(sheet).slice(3), path).toEqual(["Log in"]);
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
    expect(html).toContain("Listed today.");
    expect(html).toContain("dealer listings across the country");
  });

  it("accepts a quote by a tap on a texted link, never by a typed YES", async () => {
    const { html } = await page("/");
    expect(html).not.toMatch(/Reply YES|>\s*YES\s*</);
    expect(html).toContain("To lock it in, tap the link in this text.");
    expect(html).toContain('<span class="kt-how__lockpill">Accept by the texted link</span>');
  });

  it("serves nothing from the parked parts, and reads none of them", async () => {
    const files = [...siteAssets().keys()];
    expect(files.filter((file) => file.startsWith("parked/"))).toEqual([]);
    const home = (await page("/")).html;
    for (const marker of [
      "kt-after__",
      "kt-how__checklist",
      "kt-hero__cells",
      'kt-reach__word">Chat',
    ]) {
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
