// The website and the buyer's account, rule by rule as docs/account.md numbers them.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import decodeQR from "qr/decode.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountDetailsPage,
  accountPage,
  accountPrivacyPage,
  BILLING_OFF,
} from "../src/account/account-page.js";
import { signUpDonePage } from "../src/account/pages.js";
import { maskPhone, normaliseUsPhone } from "../src/account/phone.js";
import { qrSvg, signUpQrContent } from "../src/account/qr.js";
import {
  LINK_LIFE_MINUTES,
  LINKS_PER_DAY,
  LINKS_PER_HOUR,
  MANAGE_PLAN_TEXT,
  SIGNIN_TEXT,
  SIGNUPS_IN_ALL,
  SIGNUPS_PER_ADDRESS,
} from "../src/account/service.js";
import { claimSignUp, newSignUpCode, SIGNUP_CODE_SHAPE } from "../src/account/signups.js";
import { idempotencyKey, sha256Hex } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  customerCards,
  customerIdentities,
  customers,
  events,
  messages,
  signinLinks,
  signups,
  webSessions,
} from "../src/db/schema.js";
import { ClaimLost, systemRun } from "../src/db/scope.js";
import { registerAccount, UNREAD_ADDRESS_LINE } from "../src/http/account.js";
import { GOOGLE_OFF } from "../src/http/google.js";
import { Vault } from "../src/secrets/vault.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  refusal,
  replyOnce,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const COOKIE = "__Host-ambaron_session";

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

let usPhones = 0;
/**
 * A number the sign-in form accepts. The harness's own numbers start with 555, which is
 * no US area code, so the form would refuse them.
 */
function newUsPhone(): string {
  usPhones += 1;
  return `+1201555${String(usPhones).padStart(4, "0")}`;
}

/** A harness whose model answers every text once, and a customer made by the buyer's first text. */
async function withCustomer(): Promise<{ h: Harness; phone: string; customerId: string }> {
  const h = harness(database, { script: replyOnce("Hi!") });
  const phone = newUsPhone();
  await h.text(phone, "hello");
  return { h, phone, customerId: (await h.scopeFor(phone)).customerId };
}

/** Asks for a link through the form and waits for the work behind the answer. */
async function askForLink(h: Harness, typed: string): Promise<Response> {
  const response = await h.ambaron.http.request("/signin", form({ phone: typed }));
  await h.ambaron.account.settled();
  return response;
}

/** The tokens of the sign-in links texted to one number, oldest first. */
function linkTokens(h: Harness, phone: string): string[] {
  return h.messaging
    .bodies(phone)
    .flatMap((body) => [
      ...body.matchAll(/https:\/\/ambaron\.test\/sign-in-link\/([A-Za-z0-9_-]+)/g),
    ])
    .map((match) => String(match[1]));
}

/** Signs a customer in and returns the cookie header the buyer's browser would send. */
async function signIn(h: Harness, phone: string): Promise<string> {
  await askForLink(h, phone);
  const token = linkTokens(h, phone).at(-1);
  const tapped = await h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" });
  expect(tapped.status).toBe(303);
  const set = tapped.headers.get("set-cookie") ?? "";
  const value = new RegExp(`${COOKIE}=([^;]+)`).exec(set)?.[1];
  expect(value).toBeDefined();
  return `${COOKIE}=${value}`;
}

/** The account's three views, each a page of its own: Plan, Account and Privacy. */
const PLAN_VIEW = "/account";
const DETAILS_VIEW = "/account/details";
const PRIVACY_VIEW = "/account/privacy";

/** A view of the account, as the signed-in browser sees it. Plan unless the test names another. */
async function accountHtml(h: Harness, cookie: string, path = PLAN_VIEW): Promise<string> {
  const response = await h.ambaron.http.request(path, { headers: { cookie } });
  expect(response.status, path).toBe(200);
  return response.text();
}

/** The nav of a page drawn for a signed-in buyer: Account, never Log in or Get started. */
const SIGNED_IN_NAV = '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>';

/**
 * "Nothing was changed", sent back to the view the refused form is on: its one button goes to
 * exactly `back`, and the page has the signed-in nav.
 */
async function expectRefusedBackTo(response: Response, back: string, label: string) {
  expect(response.status, label).toBe(403);
  expect(response.headers.get("content-security-policy"), label).toBe(PRIVATE_CSP);
  const html = await response.text();
  expect(html, label).toContain("Nothing was changed");
  const links = [...html.matchAll(/href="([^"]*)">Go back and try again</g)].map((m) => m[1]);
  expect(links, label).toEqual([back]);
  expect(html, label).toContain(SIGNED_IN_NAV);
  expect(html, label).not.toMatch(/>Log in<|>Get started</);
  expect(html, label).not.toContain("elsewhere");
}

/** The items of the account's list as a page draws them: [address, marked as the open one]. */
function listItems(html: string): [string, boolean][] {
  const nav = /<nav class="kt-account__nav" aria-label="Your account">([\s\S]*?)<\/nav>/.exec(
    html,
  )?.[1];
  expect(nav).toBeDefined();
  return [...String(nav).matchAll(/<a href="([^"]*)"( aria-current="page")?>/g)].map((m) => [
    String(m[1]),
    m[2] !== undefined,
  ]);
}

function formTokenIn(html: string): string {
  const token = /name="form" value="([0-9a-f]{64})"/.exec(html)?.[1];
  if (!token) {
    throw new Error("the page carries no form token");
  }
  return token;
}

async function switchIsOn(h: Harness, customerId: string): Promise<boolean> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ offAt: customers.improvementOffAt })
      .from(customers)
      .where(eq(customers.id, customerId)),
  );
  return row?.offAt === null;
}

/** Every stored place the contract names, as one string, for "is nowhere in it" checks. */
async function storedText(h: Harness): Promise<string> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.execute(sql`
      select (select coalesce(json_agg(m), '[]')::text from messages m)
          || (select coalesce(json_agg(s), '[]')::text from run_steps s)
          || (select coalesce(json_agg(e), '[]')::text from events e)
          || (select coalesce(json_agg(a.error), '[]')::text from actions a)
          || (select coalesce(json_agg(r.outcome), '[]')::text from runs r) as everything
    `),
  );
  const list = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as {
    everything: string;
  }[];
  return String(list[0]?.everything);
}

/**
 * Reads the QR code drawn on a page the way a camera would: paints the code's <svg> path
 * onto a bitmap, eight pixels to a module, and hands that to the decoder of the `qr`
 * package. Fails when the page has no code, or more than one. The page's other drawings (the
 * nav's menu, the drawn phone) are not codes.
 */
function readQr(html: string): string {
  const svgs = html.match(/<svg class="qr"[\s\S]*?<\/svg>/g) ?? [];
  expect(svgs).toHaveLength(1);
  const svg = String(svgs[0]);
  const side = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)?.[1]);
  expect(side).toBeGreaterThan(0);
  const scale = 8;
  const width = side * scale;
  const data = new Uint8Array(width * width * 3).fill(255);
  const d = /<path fill="#000" d="([^"]*)"/.exec(svg)?.[1] ?? "";
  // The path is nothing but one-module-high bars, and the drawing must stay that simple.
  expect(d).toMatch(/^(M\d+,\d+h\d+v1h-\d+z)+$/);
  for (const bar of d.matchAll(/M(\d+),(\d+)h(\d+)v1h-(\d+)z/g)) {
    const [x, y, run, back] = bar.slice(1).map(Number) as [number, number, number, number];
    expect(back).toBe(run);
    for (let py = y * scale; py < (y + 1) * scale; py += 1) {
      data.fill(0, (py * width + x * scale) * 3, (py * width + (x + run) * scale) * 3);
    }
  }
  return decodeQR({ width, height: width, data });
}

describe("the typed phone number", () => {
  it("reads a US number written the usual ways as the one stored form", () => {
    for (const typed of [
      "2015550142",
      "201 555 0142",
      "201-555-0142",
      "201.555.0142",
      "(201) 555-0142",
      "(201)555-0142",
      "1 201 555 0142",
      "+1 201 555 0142",
      "+12015550142",
      "1-201-555-0142",
      "  +1 (201) 555-0142  ",
    ]) {
      expect(normaliseUsPhone(typed), typed).toBe("+12015550142");
    }
    // A toll-free number and another area code are US numbers too.
    expect(normaliseUsPhone("(800) 555-0142")).toBe("+18005550142");
    expect(normaliseUsPhone("+1 212 555 0142")).toBe("+12125550142");
  });

  it("refuses a +1 number outside the United States, and one no US line can have", () => {
    // Canada, the Bahamas, Jamaica, Puerto Rico and Guam share +1 with the United States.
    for (const typed of [
      "+1 416 555 0123",
      "(416) 555-0123",
      "+1 242 555 0123",
      "+1 876 555 0123",
      "+1 787 555 0123",
      "+1 671 555 0123",
      "+1 664 900 8010",
      // An area code or an exchange cannot start with 0 or 1, and 555 is no area code.
      "101 555 0142",
      "201 155 0142",
      "555 100 0001",
    ]) {
      expect(normaliseUsPhone(typed), typed).toBeUndefined();
    }
  });

  it("refuses everything else", () => {
    for (const typed of [
      "",
      "201555014",
      "20155501422",
      "+44 20 7946 0958",
      "+2 201 555 0142",
      "201 555 0142 ext 2",
      "call 201 555 0142",
      "201 5550 142",
      "(201 555 0142",
      "201) 555 0142",
      "201--555-0142",
      "201 555\n0142",
      "\uff12015550142",
      "tel:2015550142",
      `${"2".repeat(41)}`,
      undefined,
      2015550142,
    ]) {
      expect(normaliseUsPhone(typed), String(typed)).toBeUndefined();
    }
  });

  it("hides all but the last four digits", () => {
    expect(maskPhone("+15551000001")).toBe("+*******0001");
  });
});

describe("the pages' headers (rules 11 and 12)", () => {
  // The start page is now the site's public home page, with headers of its own
  // (test/site-pages.test.ts). Every page here is a private page.
  it("sends the fixed headers and no-store on every page", async () => {
    const h = harness(database);
    for (const path of ["/signup", "/signin", `/sign-in-link/${"x".repeat(43)}`, "/account"]) {
      const response = await h.ambaron.http.request(path);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
    }
    expect(PRIVATE_CSP).toBe(
      "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    // Other routes are left as they were.
    expect((await h.ambaron.http.request("/health")).headers.get("content-security-policy")).toBe(
      null,
    );
  });

  it("sends them on an error answer too, in fixed words", async () => {
    const h = harness(database);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const token = "t".repeat(43);
    vi.spyOn(h.ambaron.account, "linkIsLive").mockRejectedValue(
      new Error(`could not look up /sign-in-link/${token} for +15551000001`),
    );
    const response = await h.ambaron.http.request(`/sign-in-link/${token}`);
    expect(response.status).toBe(500);
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const said = (await response.text()) + JSON.stringify(logged.mock.calls);
    expect(said).not.toContain(token);
    expect(said).not.toContain("5551000001");
  });

  // The files the pages load are the site's own stylesheets and the drawn phone's one photo,
  // served by the app: no script, no inline style and nothing from another site.
  it("has no script, no inline style and no outside file on any page", async () => {
    const h = harness(database);
    for (const path of ["/signup", "/signin"]) {
      const html = await (await h.ambaron.http.request(path)).text();
      expect(html, path).not.toMatch(/<script|<style|\sstyle=|@import|url\(|https?:|\/\//i);
      const links = [...html.matchAll(/<link [^>]*>/g)].map((m) => m[0]);
      for (const link of links) {
        expect(link, path).toMatch(
          /^<link rel="stylesheet" href="\/assets\/[a-z]+\.[0-9a-f]{10}\.css">$/,
        );
      }
      const sheet = links
        .map((link) => /href="(\/assets\/signin\.[0-9a-f]{10}\.css)"/.exec(link)?.[1])
        .find((found) => found !== undefined);
      expect(sheet, path).toBeDefined();
      const css = await (await h.ambaron.http.request(String(sheet))).text();
      expect(css).toContain(".kt-signin__panel");
      for (const src of html.matchAll(/\ssrc="([^"]*)"/g)) {
        // the three example cars of the pages' pictures, and nothing else
        expect(src[1], path).toMatch(/^\/assets\/p-1[123]\.[0-9a-f]{10}\.jpg$/);
      }
    }
  });

  it("escapes every value written into a page", () => {
    const nasty = `<script>alert("x")</script>'&`;
    const done = signUpDonePage({
      text: nasty,
      line: { number: nasty, href: `sms:${nasty}`, scan: signUpQrContent(nasty, nasty) },
    });
    // The QR code holds the same values, and none of them is written into its markup.
    expect(readQr(done)).toBe(`SMSTO:${nasty}:${nasty}`);
    expect(done).not.toContain("<script>");
    expect(done).not.toContain('alert("x")');
    expect(done).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;");
    // What the account's three views write of the buyer's: the number and the email (at the
    // panel's foot on every view, and in the Account view's rows), the form token, and the
    // connected Google account's address and id. No view writes a search or a car.
    const escaped = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;";
    const view = {
      maskedPhone: nasty,
      email: nasty,
      google: { state: "off" } as const,
      signedInByGoogle: false,
      improvementOn: true,
      formToken: nasty,
      plan: {
        plan: "free" as const,
        stored: "free" as const,
        grantEndsAt: undefined,
        credit: { kind: "none" } as const,
        prices: {
          owner_small: { quarter: 29, year: 89 },
          owner_household: { quarter: 49, year: 149 },
        },
        carsUsed: 0,
        carsMax: 5,
        carsCovered: 0,
        carsFrom: 1,
        texting: true,
        searchesMax: 1,
        searchesRunning: 1,
        checksPerDay: 1,
        textsUsed: 3,
        textsAllowed: 30,
      },
      searchesKept: 1,
      timezone: "America/New_York",
      now: new Date("2026-11-13T15:00:00Z"),
      billing: BILLING_OFF,
    };
    const connected = {
      ...view,
      google: { state: "connected", id: nasty, email: nasty, authoritative: false } as const,
      signedInByGoogle: true,
    };
    const pages = {
      plan: accountPage(view),
      details: accountDetailsPage(view),
      privacy: accountPrivacyPage(view),
      "details, Google connected": accountDetailsPage(connected),
    };
    for (const [label, html] of Object.entries(pages)) {
      expect(html, label).not.toContain("<script>");
      expect(html, label).not.toContain('alert("x")');
      expect(html, label).not.toContain(`value="${nasty}"`);
      // The panel's foot names who is signed in on every view, escaped.
      expect(html, label).toContain(escaped);
    }
    expect(pages.details).toContain(`${escaped}</span><span class="tagc">Not verified</span>`);
    expect(pages.details).toContain(`<input type="hidden" name="form" value="${escaped}">`);
    expect(pages.privacy).toContain(`<input type="hidden" name="form" value="${escaped}">`);
    const google = pages["details, Google connected"];
    expect(google).toContain(`<input type="hidden" name="account" value="${escaped}">`);
    expect(google).toContain(
      `Signed in with Google as <span class="kt-account__email">${escaped}</span>`,
    );
  });
});

describe("signing up (rules 13, 14, 16 and 18)", () => {
  it("asks for an email address and nothing else, and answers with the code and the text", async () => {
    const h = harness(database);
    const formPage = await (await h.ambaron.http.request("/signup")).text();
    expect(formPage.match(/<input /g)).toHaveLength(1);
    expect(formPage).toContain('<input type="email" id="email" name="email"');
    expect(formPage).not.toContain('name="name"');

    const response = await h.ambaron.http.request(
      "/signup",
      form({ email: "  Maya.Lin@Example.COM " }),
    );
    expect(response.status).toBe(200);
    // Rule 16: signing up signs no browser in.
    expect(response.headers.get("set-cookie")).toBe(null);
    const html = await response.text();
    const code = new RegExp(`My sign-up code is (${SIGNUP_CODE_SHAPE.source})`).exec(html)?.[1];
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    expect(html).toContain(`Hi Ambaron! My sign-up code is ${code}`);
    expect(html).toContain("One step left");
    // The page does not write the address back.
    expect(html.toLowerCase()).not.toContain("maya.lin@example.com");
    // The harness has no texting line, and the page says so instead of showing a number.
    expect(html).toContain("Texting is not connected on this server");
    expect(html).not.toContain("sms:");
    // With no number to text there is nothing for a QR code to hold, so none is drawn.
    expect(html).not.toMatch(/<svg class="qr"|SMSTO/i);

    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(signups).where(eq(signups.email, "Maya.Lin@example.com")),
    );
    const row = rows.at(-1);
    // Only a hash of the code is stored, and the sign-up lasts a day.
    expect(JSON.stringify(rows)).not.toContain(String(code));
    expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.usedAt).toBe(null);
    expect(row && row.expiresAt.getTime() - row.createdAt.getTime()).toBe(24 * 60 * 60_000);
  });

  // The home page is the design's now (src/site/home.ts): its email field is there twice, in the
  // opening and in the closing, and each is the one field of a form that posts to the sign-up.
  it("starts from the home page's email field, which posts to the sign-up", async () => {
    const h = harness(database);
    const start = await (await h.ambaron.http.request("/")).text();
    expect(start).toContain("The AI advocate for car buyers.");
    const forms = [...start.matchAll(/<form [^>]*>[\s\S]*?<\/form>/g)].map((m) => m[0]);
    expect(forms).toHaveLength(2);
    for (const one of forms) {
      expect(one).toMatch(
        /^<form class="kt-signup" id="[a-z0-9-]+" method="post" action="\/signup">/,
      );
      const inputs = [...one.matchAll(/<input [^>]*>/g)].map((m) => m[0]);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatch(/ name="email" type="email" maxlength="254" /);
      expect(inputs[0]).toContain(" required ");
    }
    expect(start).toContain('<a class="kt-nav__login" href="/signin">Log in</a>');
    // What that field sends is a sign-up like any other.
    const response = await h.ambaron.http.request("/signup", form({ email: "start@example.com" }));
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(
      new RegExp(`My sign-up code is ${SIGNUP_CODE_SHAPE.source}`),
    );
  });

  it("makes codes that cannot be misread, in the one shape", () => {
    for (let i = 0; i < 300; i += 1) {
      expect(newSignUpCode()).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    }
    expect(new Set(Array.from({ length: 300 }, newSignUpCode)).size).toBe(300);
  });

  it("shows the button in the form each phone takes, with the number and text beside it", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "https://ambaron.test",
      lineNumber: "+15550100000",
    });
    const iphone = await (await app.request("/signup", form({ email: "maya@example.com" }))).text();
    const code = new RegExp(SIGNUP_CODE_SHAPE.source).exec(iphone)?.[0];
    expect(iphone).toContain(
      `href="sms:+15550100000&amp;body=Hi%20Ambaron!%20My%20sign-up%20code%20is%20${code}"`,
    );
    expect(iphone).toContain("<dt>To</dt><dd>+15550100000</dd>");
    expect(iphone).toContain(`<dt>Message</dt><dd>Hi Ambaron! My sign-up code is ${code}</dd>`);

    const android = await (
      await app.request(
        "/signup",
        form(
          { email: "maya@example.com" },
          { "user-agent": "Mozilla/5.0 (Linux; Android 16; Pixel 10)" },
        ),
      )
    ).text();
    expect(android).toMatch(/href="sms:\+15550100000\?body=Hi%20Ambaron!%20My%20sign-up%20code/);
  });

  it("draws a QR code that reads back as the number and the prepared text, and nothing else", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "https://ambaron.test",
      lineNumber: "+15550100000",
    });
    const response = await app.request("/signup", form({ email: "maya@example.com" }));
    const html = await response.text();
    const code = new RegExp(SIGNUP_CODE_SHAPE.source).exec(html)?.[0];
    expect(code).toBeDefined();
    expect(readQr(html)).toBe(`SMSTO:+15550100000:Hi Ambaron! My sign-up code is ${code}`);

    // Drawn in the page itself: the headers allow no image, no data address and no script.
    expect(html).not.toMatch(/<img|<script|<canvas|<object|<embed|<iframe|data:|src=|url\(/i);
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(PRIVATE_CSP).toBe(
      "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");

    // Dark on white whatever the page's colours, with the blank border a scanner needs,
    // and a text alternative that does not give the code away.
    const svg = String(/<svg class="qr"[\s\S]*?<\/svg>/.exec(html)?.[0]);
    expect(svg).toContain('fill="#fff"');
    expect(svg).toContain('fill="#000"');
    expect(svg).toContain('role="img"');
    expect(svg).toContain('aria-label="QR code that opens a text to Ambaron on your phone"');
    expect(svg).not.toContain(String(code));
    expect(svg).not.toContain("+15550100000");
    const side = Number(/viewBox="0 0 (\d+)/.exec(svg)?.[1]);
    const cells = [...svg.matchAll(/M(\d+),(\d+)h(\d+)/g)].flatMap((bar) => [
      Number(bar[1]),
      Number(bar[2]),
      Number(bar[1]) + Number(bar[3]),
      Number(bar[2]) + 1,
    ]);
    expect(Math.min(...cells)).toBe(4);
    expect(Math.max(...cells)).toBe(side - 4);
    // Large enough to scan from a laptop: no module is drawn under five pixels wide.
    expect(Number(/ width="(\d+)"/.exec(svg)?.[1]) / side).toBeGreaterThanOrEqual(5);
  });

  it("puts the QR code first on a wide screen and the button first on a phone", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "https://ambaron.test",
      lineNumber: "+15550100000",
    });
    const order = async (agent: string) => {
      const html = await (
        await app.request("/signup", form({ email: "maya@example.com" }, { "user-agent": agent }))
      ).text();
      // Whatever the order, all three ways to send the text are there, and the consent line once.
      expect(html.match(/<svg class="qr"/g)).toHaveLength(1);
      expect(html).toContain("<dd>+15550100000</dd>");
      expect(html.match(/class="kt-signin__consent"/g)).toHaveLength(1);
      return [
        html.indexOf('<svg class="qr"'),
        html.indexOf("kt-signin__sms"),
        html.indexOf("<dt>To</dt>"),
        html.indexOf("kt-signin__consent"),
      ];
    };
    const laptop = await order("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15");
    expect(laptop[0]).toBeLessThan(Number(laptop[1]));
    expect(laptop[1]).toBeLessThan(Number(laptop[2]));
    // The consent line is under the ways to send the text.
    expect(laptop[2]).toBeLessThan(Number(laptop[3]));
    for (const agent of [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (Linux; Android 16; Pixel 10) Chrome/140.0 Mobile Safari/537.36",
    ]) {
      const phone = await order(agent);
      expect(phone[1], agent).toBeLessThan(Number(phone[2]));
      expect(phone[2], agent).toBeLessThan(Number(phone[0]));
      // On a phone it follows the two ways a phone uses, before the code meant for a computer.
      expect(phone[2], agent).toBeLessThan(Number(phone[3]));
      expect(phone[3], agent).toBeLessThan(Number(phone[0]));
    }
  });

  it("carries the texting consent line on One step left, for every visitor, and on no other page", async () => {
    const h = harness(database);
    const line =
      "By texting Ambaron you agree to get texts about your car search, your account and your plan. Message frequency varies. Message and data rates may apply. Reply STOP to stop alerts, HELP for help. " +
      '<a class="kt-link" href="/terms">Terms</a> and <a class="kt-link" href="/privacy">Privacy</a>.';
    // With no texting line, and with one, on a laptop and on a phone.
    const standIn = await (
      await h.ambaron.http.request("/signup", form({ email: "c@example.com" }))
    ).text();
    expect(standIn).toContain(line);
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "https://ambaron.test",
      lineNumber: "+15550100000",
    });
    for (const agent of ["Mozilla/5.0 (Macintosh)", "Mozilla/5.0 (iPhone) Mobile"]) {
      const html = await (
        await app.request("/signup", form({ email: "c@example.com" }, { "user-agent": agent }))
      ).text();
      expect(html, agent).toContain(line);
    }
    for (const path of ["/", "/pricing", "/signup", "/signin"]) {
      const html = await (await h.ambaron.http.request(path)).text();
      expect(html, path).not.toContain("By texting Ambaron");
    }
  });

  it("draws the same code for the same words, and a longer text still reads back", () => {
    const content = signUpQrContent("+15550100000", "Hi Ambaron! My sign-up code is K7QM-2XHD");
    expect(qrSvg(content)).toBe(qrSvg(content));
    const accented = String.fromCharCode(233);
    const long = signUpQrContent("+15550100000", `caf${accented} & <b>"x"</b>: ${"z".repeat(200)}`);
    expect(readQr(qrSvg(long))).toBe(long);
  });

  it("keeps the email address as typed but for its domain, and keeps markup out of the page", async () => {
    const h = harness(database);
    const response = await h.ambaron.http.request(
      "/signup",
      form({ email: "\t O'Brien+cars@Mail.Example.ORG \n" }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("O'Brien");
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ email: signups.email })
        .from(signups)
        .where(sql`${signups.email} like 'O''Brien%'`),
    );
    // The part before the "@" keeps its case: a mail server may tell them apart.
    expect(row?.email).toBe("O'Brien+cars@mail.example.org");
  });

  it("asks again when what was typed is not an email address, and stores nothing", async () => {
    const h = harness(database);
    const before = await systemRun(h.ambaron.db, (tx) => tx.$count(signups));
    const longest = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}.com`;
    expect(longest).toHaveLength(254);
    for (const fields of [
      { email: "   " },
      { email: "maya" },
      { email: "maya@example" },
      { email: "maya@@example.com" },
      { email: "maya@home@example.com" },
      { email: "@example.com" },
      { email: "maya@" },
      { email: "maya lin@example.com" },
      { email: "maya@exa mple.com" },
      { email: "maya\u0000@example.com" },
      { email: "maya\u0007@example.com" },
      { email: "maya@example.com\u0085x" },
      { email: "maya\u00a0@example.com" },
      { email: "m\u00e1ya@example.com" },
      { email: '<script>alert("x")</script>@example.com' },
      { email: '"maya"@example.com' },
      { email: `${longest}x` },
      { name: "Maya" },
      { other: "x" },
    ]) {
      const response = await h.ambaron.http.request("/signup", form(fields as never));
      expect(response.status, JSON.stringify(fields)).toBe(400);
      const html = await response.text();
      expect(html).toContain('name="email"');
      expect(html).toContain("Please type your email address");
      expect(html).not.toContain("<script>alert");
    }
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(signups))).toBe(before);
    // The longest address there can be is taken.
    expect((await h.ambaron.http.request("/signup", form({ email: longest }))).status).toBe(200);
  });

  it("takes a second sign-up with the same email address, and answers it the same", async () => {
    const h = harness(database);
    const page = async (email: string) => {
      const response = await h.ambaron.http.request("/signup", form({ email }));
      const html = await response.text();
      return {
        status: response.status,
        // The page with its code taken out, so that two answers can be compared whole.
        html: html.replace(new RegExp(SIGNUP_CODE_SHAPE.source, "g"), "CODE"),
        code: new RegExp(SIGNUP_CODE_SHAPE.source).exec(html)?.[0],
      };
    };
    const first = await page("same@example.com");
    const again = await page("same@example.com");
    const otherCase = await page("same@EXAMPLE.com");
    const fresh = await page("never-seen@example.com");
    for (const answer of [first, again, otherCase, fresh]) {
      expect(answer.status).toBe(200);
      expect(answer.html).toBe(fresh.html);
    }
    expect(new Set([first.code, again.code, otherCase.code]).size).toBe(3);
    const held = await systemRun(h.ambaron.db, (tx) =>
      tx.$count(signups, eq(signups.email, "same@example.com")),
    );
    expect(held).toBe(3);
  });

  it("keeps the address of a sign-up only as a hash that needs the vault key to make", async () => {
    const h = harness(database);
    const address = "203.0.113.77";
    expect((await h.ambaron.account.signUp("maya@example.com", address)).ok).toBe(true);
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ addressHash: signups.addressHash }).from(signups),
    );
    const kept = rows.map((row) => row.addressHash);
    expect(kept).toContain(h.ambaron.vault.keyedHash("ambaron sign-up address", address));
    // Trying every address against a plain hash finds nothing, and neither does a hash
    // keyed with the vault key itself or made under another key.
    for (const guess of [
      sha256Hex(address),
      sha256Hex(`ambaron sign-up address\u001f${address}`),
      Vault.ephemeral().keyedHash("ambaron sign-up address", address),
    ]) {
      expect(kept).not.toContain(guess);
    }
    expect(h.ambaron.vault.keyedHash("another purpose", address)).not.toBe(
      h.ambaron.vault.keyedHash("ambaron sign-up address", address),
    );
    expect(JSON.stringify(rows)).not.toContain(address);
  });

  it("limits sign-ups from one address, counted in the database", async () => {
    const h = harness(database);
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "https://ambaron.test",
      clientAddressHeader: "x-forwarded-for",
    });
    // The last address in the header is the one the nearest proxy wrote.
    const from = (address: string) =>
      form({ email: "maya@example.com" }, { "x-forwarded-for": address });
    for (let i = 0; i < SIGNUPS_PER_ADDRESS; i += 1) {
      expect((await app.request("/signup", from(`10.9.9.${i}, 203.0.113.7`))).status).toBe(200);
    }
    const over = await app.request("/signup", from("198.51.100.1, 203.0.113.7"));
    expect(over.status).toBe(429);
    expect(await over.text()).toContain("Try again later");
    expect((await app.request("/signup", from("203.0.113.7, 203.0.113.8"))).status).toBe(200);
    // A day later the address may sign up again, and the old sign-ups have been swept.
    h.clock.advanceMinutes(24 * 60 + 1);
    expect((await app.request("/signup", from("203.0.113.7"))).status).toBe(200);
    const stale = await systemRun(h.ambaron.db, (tx) =>
      tx.$count(signups, sql`${signups.expiresAt} < ${h.clock.now()}`),
    );
    expect(stale).toBe(0);
  });

  it("limits sign-ups in all", async () => {
    // A database of its own: this fills the table to the limit.
    const own = await freshDatabase();
    try {
      const h = harness(own);
      await systemRun(h.ambaron.db, (tx) =>
        tx.execute(sql`
          insert into signups (code_hash, email, expires_at, created_at)
          select 'filler-' || n, 'filler@example.com', ${h.clock.now()}::timestamptz + interval '1 day', ${h.clock.now()}::timestamptz
          from generate_series(1, ${SIGNUPS_IN_ALL - 1}) n
        `),
      );
      expect(
        (await h.ambaron.http.request("/signup", form({ email: "maya@example.com" }))).status,
      ).toBe(200);
      expect(
        (await h.ambaron.http.request("/signup", form({ email: "maya@example.com" }))).status,
      ).toBe(429);
    } finally {
      await own.close();
    }
  });
});

describe("the visitor's address behind the host's proxy (rule 18)", () => {
  // Addresses from the ranges kept for documentation, which no other test here uses.

  /** The website alone, with the given header named for the visitor's address. */
  function siteWith(h: Harness, header: string | undefined): Hono {
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "https://ambaron.test",
      clientAddressHeader: header,
    });
    return app;
  }

  const signUp = async (app: Hono, headers: Record<string, string>) =>
    (await app.request("/signup", form({ email: "maya@example.com" }, headers))).status;

  /** How many sign-ups are held against one address, as the limit counts them. */
  async function heldFor(h: Harness, address: string): Promise<number> {
    const hash = h.ambaron.vault.keyedHash("ambaron sign-up address", address);
    return systemRun(h.ambaron.db, (tx) => tx.$count(signups, eq(signups.addressHash, hash)));
  }

  /** How many sign-ups are held against no address at all. */
  const heldForNone = (h: Harness) =>
    systemRun(h.ambaron.db, (tx) => tx.$count(signups, sql`${signups.addressHash} is null`));

  /** Every console call, so that a test can say nothing of a value reached the log. */
  function everyLogLine() {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spies = [
      warned,
      ...(["error", "info", "log"] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => {}),
      ),
    ];
    return { warned, all: () => JSON.stringify(spies.map((spy) => spy.mock.calls)) };
  }

  it("takes the last entry of the named header", async () => {
    const h = harness(database);
    const app = siteWith(h, "x-forwarded-for");
    expect(await signUp(app, { "x-forwarded-for": "198.51.100.20, 192.0.2.10" })).toBe(200);
    expect(await heldFor(h, "192.0.2.10")).toBe(1);
    expect(await heldFor(h, "198.51.100.20")).toBe(0);
  });

  it("does not take x-forwarded-for as Render sends it, and holds such sign-ups only to the limit on all", async () => {
    const h = harness(database);
    const log = everyLogLine();
    const app = siteWith(h, "x-forwarded-for");
    const before = await heldForNone(h);
    // What the visitor sent, the visitor's own address, then two hops inside the host.
    const render = "203.0.113.9, 198.51.100.7, 172.71.0.1, 10.0.0.5";
    // More than one address may make, and none is turned away for its address.
    for (let i = 0; i <= SIGNUPS_PER_ADDRESS; i += 1) {
      expect(await signUp(app, { "x-forwarded-for": render })).toBe(200);
    }
    expect(await heldForNone(h)).toBe(before + SIGNUPS_PER_ADDRESS + 1);
    for (const address of ["203.0.113.9", "198.51.100.7", "172.71.0.1", "10.0.0.5"]) {
      expect(await heldFor(h, address), address).toBe(0);
    }
    // One fixed line that names the setting, however many sign-ups.
    expect(log.warned.mock.calls).toEqual([[UNREAD_ADDRESS_LINE]]);
    expect(UNREAD_ADDRESS_LINE).toContain("CLIENT_ADDRESS_HEADER");
    for (const part of ["203.0.113", "198.51.100", "172.71", "10.0.0"]) {
      expect(log.all()).not.toContain(part);
    }
  });

  it("takes true-client-ip as the visitor's address, and limits two visitors apart", async () => {
    const h = harness(database);
    const app = siteWith(h, "true-client-ip");
    for (let i = 0; i < SIGNUPS_PER_ADDRESS; i += 1) {
      expect(await signUp(app, { "true-client-ip": "192.0.2.21" })).toBe(200);
    }
    expect(await signUp(app, { "true-client-ip": "192.0.2.21" })).toBe(429);
    expect(await signUp(app, { "true-client-ip": "192.0.2.22" })).toBe(200);
    expect(await heldFor(h, "192.0.2.21")).toBe(SIGNUPS_PER_ADDRESS);
    expect(await heldFor(h, "192.0.2.22")).toBe(1);
  });

  it("does not let a visitor move to another address by sending their own x-forwarded-for", async () => {
    const h = harness(database);
    const app = siteWith(h, "true-client-ip");
    for (let i = 0; i < SIGNUPS_PER_ADDRESS; i += 1) {
      const headers = { "true-client-ip": "192.0.2.31", "x-forwarded-for": `198.51.100.${i + 40}` };
      expect(await signUp(app, headers)).toBe(200);
    }
    expect(
      await signUp(app, { "true-client-ip": "192.0.2.31", "x-forwarded-for": "198.51.100.99" }),
    ).toBe(429);
    expect(await heldFor(h, "192.0.2.31")).toBe(SIGNUPS_PER_ADDRESS);
    expect(await heldFor(h, "198.51.100.40")).toBe(0);
  });

  it("uses no garbage, no empty value and no address a visitor cannot have, and logs none of them", async () => {
    const h = harness(database);
    const log = everyLogLine();
    const app = siteWith(h, "true-client-ip");
    const unusable = [
      "not an address",
      "",
      "   ",
      "192.0.2.61; drop table signups",
      "192.0.2.61:443",
      "192.0.2.300",
      "0.0.0.0",
      "10.1.2.3",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "172.16.5.5",
      "172.31.255.255",
      "192.168.1.1",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%eth0",
      "::ffff:10.0.0.1",
      "::ffff:7f00:1",
      "::FFFF:192.168.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "ff02::1",
      "::a00:1",
      "64:ff9b::a00:1",
      "x".repeat(500),
    ];
    const before = await heldForNone(h);
    for (const value of unusable) {
      expect(await signUp(app, { "true-client-ip": value }), value).toBe(200);
    }
    // And a request that carries no such header at all.
    expect(await signUp(app, {})).toBe(200);
    expect(await heldForNone(h)).toBe(before + unusable.length + 1);
    expect(await heldFor(h, "192.0.2.61")).toBe(0);
    expect(log.warned.mock.calls).toEqual([[UNREAD_ADDRESS_LINE]]);
    for (const part of ["drop table", "192.0.2.61", "10.1.2.3", "fe80", "eth0", "xxxx"]) {
      expect(log.all(), part).not.toContain(part);
    }
  });

  it("counts an IPv4 address inside IPv6 as the IPv4 address, and an IPv6 address written two ways as one", async () => {
    const h = harness(database);
    const app = siteWith(h, "true-client-ip");
    for (const written of [
      "192.0.2.41",
      "::ffff:192.0.2.41",
      "::FFFF:C000:0229",
      "0:0:0:0:0:ffff:c000:229",
      " 192.0.2.41 ",
    ]) {
      expect(await signUp(app, { "true-client-ip": written }), written).toBe(200);
    }
    expect(await heldFor(h, "192.0.2.41")).toBe(5);
    for (const written of ["2001:DB8::5", "2001:0db8:0:0:0:0:0:5"]) {
      expect(await signUp(app, { "true-client-ip": written }), written).toBe(200);
    }
    expect(await heldFor(h, "2001:db8::5")).toBe(2);
  });

  it("uses the connection's own address when no header is named, written the same one way", async () => {
    const h = harness(database);
    const app = siteWith(h, undefined);
    const from = (remoteAddress: string) =>
      app.request("/signup", form({ email: "maya@example.com" }), {
        incoming: { socket: { remoteAddress } },
      });
    expect((await from("::ffff:192.0.2.51")).status).toBe(200);
    expect((await from("192.0.2.51")).status).toBe(200);
    // Local work comes from the machine itself, and is counted as it comes.
    expect((await from("127.0.0.1")).status).toBe(200);
    expect(await heldFor(h, "192.0.2.51")).toBe(2);
    expect(await heldFor(h, "127.0.0.1")).toBe(1);
  });
});

describe("the email address from a sign-up, which is not an identity (rules 13 and 15)", () => {
  /** A sign-up through the form, returning its code. */
  async function codeFor(h: Harness, email: string): Promise<string> {
    const html = await (await h.ambaron.http.request("/signup", form({ email }))).text();
    return String(new RegExp(SIGNUP_CODE_SHAPE.source).exec(html)?.[0]);
  }

  /** The sign-up page for an address, with its code taken out so two can be compared. */
  async function answerFor(h: Harness, email: string): Promise<{ status: number; html: string }> {
    const response = await h.ambaron.http.request("/signup", form({ email }));
    return {
      status: response.status,
      html: (await response.text()).replace(new RegExp(SIGNUP_CODE_SHAPE.source, "g"), "CODE"),
    };
  }

  it("makes two buyers customers from sign-ups with the same email, and gives neither an email identity", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), signUpRequired: true });
    const shared = "shared.buyer@example.com";
    const [first, second] = [await codeFor(h, shared), await codeFor(h, shared)];
    expect(first).not.toBe(second);
    const [one, two] = [newUsPhone(), newUsPhone()];
    expect((await h.text(one, `Hi Ambaron! My sign-up code is ${first}`)).status).toBe("accepted");
    expect((await h.text(two, `Hi Ambaron! My sign-up code is ${second}`)).status).toBe("accepted");
    const ids = [(await h.scopeFor(one)).customerId, (await h.scopeFor(two)).customerId];
    expect(ids[0]).not.toBe(ids[1]);
    for (const customerId of ids) {
      const [card] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(customerCards).where(eq(customerCards.customerId, customerId)),
      );
      expect(card?.data).toEqual({ email: shared, email_verified: false });
      // Each has the phone number their first text came from, and nothing else.
      const identities = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select({ kind: customerIdentities.kind })
          .from(customerIdentities)
          .where(eq(customerIdentities.customerId, customerId)),
      );
      expect(identities).toEqual([{ kind: "phone" }]);
    }
    const anywhere = await systemRun(h.ambaron.db, (tx) =>
      tx.$count(
        customerIdentities,
        sql`${customerIdentities.kind} <> 'phone' or lower(${customerIdentities.value}) like '%example.com%'`,
      ),
    );
    expect(anywhere).toBe(0);

    // Now that two customers hold it, a third sign-up with it is answered as one with an
    // address nobody has ever typed.
    const known = await answerFor(h, shared);
    const unknown = await answerFor(h, "nobody.yet@example.com");
    expect(known.status).toBe(200);
    expect(known).toEqual(unknown);
  });

  it("logs nothing that was typed into the form", async () => {
    const h = harness(database);
    const said = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    await h.ambaron.http.request("/signup", form({ email: "quiet.buyer@example.com" }));
    await h.ambaron.http.request("/signup", form({ email: "quiet.buyer@example.com" }));
    await h.ambaron.http.request("/signup", form({ email: "not an address quiet" }));
    expect(JSON.stringify(said.map((spy) => spy.mock.calls))).not.toMatch(/quiet/);
  });

  it("is shown on the settings page, escaped and marked as not verified, with no way to change it", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), signUpRequired: true });
    const phone = newUsPhone();
    // An apostrophe is one of the few marks an address may hold that a page must escape.
    const code = await codeFor(h, "O'Brien.Cars@Example.com");
    await h.text(phone, `Hi Ambaron! My sign-up code is ${code}`);
    const cookie = await signIn(h, phone);
    // The Email row is on the Account view.
    const page = await accountHtml(h, cookie, DETAILS_VIEW);
    expect(page).toContain(
      '<p class="kt-account__name">Email</p>\n<span class="kt-account__right"><span class="kt-account__value kt-account__email">O&#39;Brien.Cars@example.com</span><span class="tagc">Not verified</span></span>',
    );
    // The only forms are, on Account, signing out, and on Privacy, the switch: none of them
    // changes the email. Plan has none on Free while the owner plan is not on sale.
    for (const [path, forms] of [
      [PLAN_VIEW, []],
      [DETAILS_VIEW, ["/signout"]],
      [PRIVACY_VIEW, ["/account/improve"]],
    ] as const) {
      const html = await accountHtml(h, cookie, path);
      expect(html, path).not.toContain("O'Brien");
      const actions = [...html.matchAll(/<form [^>]*action="([^"]*)"/g)].map((m) => m[1]);
      expect(html.match(/<form /g) ?? [], path).toHaveLength(actions.length);
      expect(actions, path).toEqual(forms);
      expect(html, path).not.toContain('name="email"');
    }

    // A customer who never signed up on the website has no email on file.
    const { h: other, phone: otherPhone } = await withCustomer();
    const plain = await accountHtml(other, await signIn(other, otherPhone), DETAILS_VIEW);
    expect(plain).toContain(
      '<p class="kt-account__name">Email</p>\n<span class="kt-account__value">(no email on file)</span>',
    );
    expect(plain).not.toContain("Not verified");
  });
});

describe("the function left for the texting side (rule 15's lookup)", () => {
  async function signUpCode(h: Harness, email: string): Promise<string> {
    const html = await (await h.ambaron.http.request("/signup", form({ email }))).text();
    return String(new RegExp(SIGNUP_CODE_SHAPE.source).exec(html)?.[0]);
  }

  it("gives the email address for a live code once, and marks it used", async () => {
    const h = harness(database);
    const code = await signUpCode(h, "maya@example.com");
    const now = h.clock.now();
    // Letters may arrive in either case, with space around them.
    const first = await systemRun(h.ambaron.db, (tx) =>
      claimSignUp(tx, ` ${code.toLowerCase()} `, now),
    );
    expect(first).toEqual({ email: "maya@example.com" });
    expect(await systemRun(h.ambaron.db, (tx) => claimSignUp(tx, code, now))).toBeUndefined();
  });

  it("gives nothing for a wrong, stale or misshapen code, and changes nothing", async () => {
    const h = harness(database);
    const code = await signUpCode(h, "maya@example.com");
    const now = h.clock.now();
    const claim = (written: string, at = now) =>
      systemRun(h.ambaron.db, (tx) => claimSignUp(tx, written, at));
    const other = code.startsWith("A") ? `B${code.slice(1)}` : `A${code.slice(1)}`;
    for (const written of [other, code.replace("-", ""), `${code}X`, `code ${code}`, ""]) {
      expect(await claim(written), written).toBeUndefined();
    }
    expect(await claim(code, new Date(now.getTime() + 24 * 60 * 60_000))).toBeUndefined();
    expect(await claim(code)).toEqual({ email: "maya@example.com" });
  });

  it("works in the caller's transaction, so a step that fails leaves the code unused", async () => {
    const h = harness(database);
    const code = await signUpCode(h, "maya@example.com");
    const now = h.clock.now();
    await expect(
      systemRun(h.ambaron.db, async (tx) => {
        expect(await claimSignUp(tx, code, now)).toEqual({ email: "maya@example.com" });
        throw new Error("the rest of the step failed");
      }),
    ).rejects.toThrow("the rest of the step failed");
    expect(await systemRun(h.ambaron.db, (tx) => claimSignUp(tx, code, now))).toEqual({
      email: "maya@example.com",
    });
  });
});

describe("asking for a sign-in link (rules 1, 2, 3 and 5)", () => {
  it("texts a link to a customer's number, recorded once before it is sent, and stores no token", async () => {
    const { h, phone, customerId } = await withCustomer();
    const response = await askForLink(h, phone.replace("+1", "1 "));
    expect(response.status).toBe(200);

    const texts = h.messaging.bodies(phone);
    const [token] = linkTokens(h, phone);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(texts.at(-1)).toBe(
      `Your Ambaron sign-in link: https://ambaron.test/sign-in-link/${token} It works once and expires in 10 minutes. If you did not ask for it, ignore this text.`,
    );

    const recorded = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "signin.link"))),
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.status).toBe("sent");
    expect(recorded[0]?.runId).toBe(null);
    // The stored action holds the fixed words and the sealed link, never the link.
    expect(recorded[0]?.payload.body).toBe(SIGNIN_TEXT);
    expect(JSON.stringify(recorded)).not.toContain(String(token));
    // It went out with the key it was recorded with.
    expect(h.messaging.sent.at(-1)?.idempotencyKey).toBe(recorded[0]?.idempotencyKey);

    const links = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(signinLinks).where(eq(signinLinks.customerId, customerId)),
    );
    expect(links).toHaveLength(1);
    expect(links[0]?.tokenHash).toBe(sha256Hex(String(token)));
    expect(links[0] && links[0].expiresAt.getTime() - links[0].createdAt.getTime()).toBe(600_000);

    // The buyer's thread shows that a link was sent, with the placeholder where the link went.
    const [kept] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ body: messages.body, direction: messages.direction })
        .from(messages)
        .where(and(eq(messages.customerId, customerId), eq(messages.body, SIGNIN_TEXT))),
    );
    expect(kept).toEqual({ body: SIGNIN_TEXT, direction: "out" });
    expect(SIGNIN_TEXT).toContain("{{secret:signin_link}}");

    // No model run was started by asking, and a later run is never shown the link.
    const runsBefore = h.model.requests.length;
    await h.text(phone, "thanks");
    expect(h.model.requests.length).toBeGreaterThan(runsBefore);
    expect(everythingTheModelSaw(h.model)).not.toContain(String(token));
    const stored = await storedText(h);
    expect(stored).not.toContain(String(token));
    expect(stored).not.toContain("ambaron.test/sign-in-link/");
  });

  it("removes a sign-in link the buyer pastes into the chat before it is stored", async () => {
    const { h, phone } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    await h.text(phone, `is this safe? https://ambaron.test/sign-in-link/${token}`);
    expect(await storedText(h)).not.toContain(String(token));
    expect(everythingTheModelSaw(h.model)).not.toContain(String(token));
    expect(everythingTheModelSaw(h.model)).toContain("/sign-in-link/[link removed]");
  });

  it("answers every request with the same page, and sends nothing to a number that is not a customer's", async () => {
    const { h, phone } = await withCustomer();
    const logs = [
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
    ];
    const stranger = newPhone();
    const sentBefore = h.messaging.attempts;
    const linksBefore = await systemRun(h.ambaron.db, (tx) => tx.$count(signinLinks));

    const buyerAnswer = await askForLink(h, phone);
    const sentForBuyer = h.messaging.attempts;
    const answers = [buyerAnswer];
    for (const typed of [stranger, "not a number", "", "+44 20 7946 0958"]) {
      answers.push(await askForLink(h, typed));
    }
    answers.push(await h.ambaron.http.request("/signin", { method: "POST" }));
    await h.ambaron.account.settled();

    const bodies = await Promise.all(answers.map((answer) => answer.text()));
    expect(new Set(bodies).size).toBe(1);
    expect(new Set(answers.map((answer) => answer.status))).toEqual(new Set([200]));
    expect(bodies[0]).toContain("If that is the number of an Ambaron account");
    expect(bodies[0]).not.toContain(phone.slice(-4));

    // One text, to the buyer. Nothing to the stranger, and no link stored for anyone else.
    expect(sentForBuyer - sentBefore).toBe(1);
    expect(h.messaging.attempts).toBe(sentForBuyer);
    expect(h.messaging.bodies(stranger)).toEqual([]);
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(signinLinks))).toBe(linksBefore + 1);
    // Nothing about any number is logged.
    const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    for (const number of [phone, stranger]) {
      expect(logged).not.toContain(number);
      expect(logged).not.toContain(number.slice(2));
    }
  });

  it("answers before the work is done, so the answer cannot tell the two cases apart by time", async () => {
    const { h, phone } = await withCustomer();
    let release: (() => void) | undefined;
    h.messaging.whileSending = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    // The provider is still holding the text when the page comes back.
    const response = await h.ambaron.http.request("/signin", form({ phone }));
    expect(response.status).toBe(200);
    expect(linkTokens(h, phone)).toEqual([]);
    await vi.waitFor(() => expect(release).toBeDefined());
    release?.();
    await h.ambaron.account.settled();
    expect(linkTokens(h, phone)).toHaveLength(1);
  });

  it("logs fixed words, and nothing of the number, when the work behind the answer fails", async () => {
    const { h, phone } = await withCustomer();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(h.ambaron.outbox, "record").mockRejectedValue(new Error(`insert failed for ${phone}`));
    const response = await askForLink(h, phone);
    expect(response.status).toBe(200);
    expect(logged.mock.calls).toEqual([["account: a request for a sign-in link failed (Error)"]]);
  });

  it("sends at most three links in an hour and ten in a day (rule 5)", async () => {
    const { h, phone, customerId } = await withCustomer();
    for (let i = 0; i < LINKS_PER_HOUR + 2; i += 1) {
      await askForLink(h, phone);
    }
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_HOUR);
    // The limit is counted from stored rows, so a fresh process counts the same.
    const again = harness(database, { script: replyOnce("Hi!") });
    again.clock.advanceMinutes(1);
    await askForLink(again, phone);
    expect(linkTokens(again, phone)).toEqual([]);

    let sent = LINKS_PER_HOUR;
    for (let hour = 0; hour < 6; hour += 1) {
      h.clock.advanceMinutes(61);
      for (let i = 0; i < LINKS_PER_HOUR; i += 1) {
        await askForLink(h, phone);
      }
      sent = Math.min(LINKS_PER_DAY, sent + LINKS_PER_HOUR);
      expect(linkTokens(h, phone)).toHaveLength(sent);
    }
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_DAY);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.$count(signinLinks, eq(signinLinks.customerId, customerId)),
      ),
    ).toBe(LINKS_PER_DAY);
    // A day after the first ones, the buyer can ask again.
    h.clock.advanceMinutes(24 * 60);
    await askForLink(h, phone);
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_DAY + 1);
  });

  it("sends no link when the provider reported the buyer's last text as not delivered", async () => {
    const { h, phone } = await withCustomer();
    const last = h.messaging.sent.at(-1);
    expect(
      await h.ambaron.outbox.markUndelivered("fake-messaging", String(last?.providerRef)),
    ).toBe(true);
    const response = await askForLink(h, phone);
    expect(await response.text()).toContain("If that is the number of an Ambaron account");
    expect(linkTokens(h, phone)).toEqual([]);
    // Once a later text has reached the buyer, a link goes out again.
    h.clock.advanceMinutes(1);
    await h.text(phone, "are you there?");
    await askForLink(h, phone);
    expect(linkTokens(h, phone)).toHaveLength(1);
  });

  it("does not send a link's text late, and raises no other text about it", async () => {
    const { h, phone, customerId } = await withCustomer();
    // As if the process died between writing the text down and sending it.
    const dispatch = vi.spyOn(h.ambaron.outbox, "dispatch").mockResolvedValueOnce({
      status: "skipped",
    });
    await askForLink(h, phone);
    dispatch.mockRestore();
    expect(linkTokens(h, phone)).toEqual([]);
    const textsBefore = h.messaging.attempts;
    h.clock.advanceMinutes(3);
    await h.ambaron.housekeeping();
    expect(h.messaging.attempts).toBe(textsBefore);
    const [action] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ status: actions.status, error: actions.error })
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "signin.link"))),
    );
    expect(action).toEqual({ status: "failed", error: "the sign-in link was too old to send" });
  });

  it("never retries a text whose outcome is unknown, and keeps the link out of the stored error", async () => {
    const { h, phone, customerId } = await withCustomer();
    let leaked = "";
    h.messaging.whileSending = async (message) => {
      leaked = message.body;
      const token = message.body.split("/sign-in-link/")[1]?.split(" ")[0];
      throw new Error(`gateway timeout while sending "${message.body}" (token ${token})`);
    };
    await askForLink(h, phone);
    h.messaging.whileSending = undefined;
    const token = leaked.split("/sign-in-link/")[1]?.split(" ")[0] ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const attempts = h.messaging.attempts;
    h.clock.advanceMinutes(1);
    await h.ambaron.housekeeping();
    expect(h.messaging.attempts).toBe(attempts);
    const [action] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ status: actions.status, error: actions.error })
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "signin.link"))),
    );
    expect(action?.status).toBe("unknown");
    expect(action?.error).not.toContain(token);
    expect(await storedText(h)).not.toContain(token);
    // The next run is not shown it as a text of its own that failed.
    await h.text(phone, "hello again");
    expect(everythingTheModelSaw(h.model)).not.toContain(token);
  });
});

describe("a link to the account page asked for in the chat (rule 3)", () => {
  /** The buyer's thread, as the gate and the tools have it. */
  async function threadOf(h: Harness, phone: string): Promise<string> {
    const scope = await h.scopeFor(phone);
    return scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  }

  const keyFor = () => idempotencyKey("manage-command", randomUUID());

  /** How many links of one way are stored for the buyer. */
  const linksVia = (h: Harness, customerId: string, via: "form" | "chat") =>
    systemRun(h.ambaron.db, (tx) =>
      tx.$count(signinLinks, and(eq(signinLinks.customerId, customerId), eq(signinLinks.via, via))),
    );

  it("leaves the chat's links working when the form has used up its own, and texts the fixed words with the link to the buyer's own number", async () => {
    const { h, phone, customerId } = await withCustomer();
    const conversationId = await threadOf(h, phone);
    const scope = await h.scopeFor(phone);
    // Anyone can type the buyer's number into the form: three in an hour, then the form's fourth
    // is refused.
    for (let i = 0; i < LINKS_PER_HOUR + 1; i += 1) {
      await askForLink(h, phone);
    }
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_HOUR);
    expect(await linksVia(h, customerId, "form")).toBe(LINKS_PER_HOUR);
    // The buyer's own text still gets one.
    const chat = await h.ambaron.account.accountLink({ customerId, conversationId, key: keyFor() });
    if (chat.kind !== "recorded") {
      throw new Error("the chat's link was refused by the form's limit");
    }
    expect(chat.action).toMatchObject({ kind: "signin.link", status: "approved", runId: null });
    // Recorded, not sent: the caller sends it.
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_HOUR);
    await h.ambaron.outbox.dispatch(scope, chat.action.id);
    const token = linkTokens(h, phone).at(-1);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      `You can change your card or cancel your plan on your account page. Sign in here: https://ambaron.test/sign-in-link/${token} The link works once and expires in 10 minutes.`,
    );
    expect(MANAGE_PLAN_TEXT).toBe(
      "You can change your card or cancel your plan on your account page. Sign in here: {{secret:signin_link}} The link works once and expires in 10 minutes.",
    );
    expect(chat.action.payload.body).toBe(MANAGE_PLAN_TEXT);
    expect(JSON.stringify(chat.action)).not.toContain(String(token));
    const [link] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(signinLinks)
        .where(eq(signinLinks.tokenHash, sha256Hex(String(token)))),
    );
    expect(link?.via).toBe("chat");
    expect(link && link.expiresAt.getTime() - link.createdAt.getTime()).toBe(
      LINK_LIFE_MINUTES * 60_000,
    );
    // The chat's own limit: two more, then its fourth in the hour is refused.
    for (let i = 1; i < LINKS_PER_HOUR; i += 1) {
      const more = await h.ambaron.account.accountLink({
        customerId,
        conversationId,
        key: keyFor(),
      });
      expect(more.kind).toBe("recorded");
    }
    expect(
      await h.ambaron.account.accountLink({ customerId, conversationId, key: keyFor() }),
    ).toEqual({ kind: "limit" });
    expect(await linksVia(h, customerId, "chat")).toBe(LINKS_PER_HOUR);
    // And the form's stays refused.
    await askForLink(h, phone);
    expect(await linksVia(h, customerId, "form")).toBe(LINKS_PER_HOUR);
  });

  it("leaves the form's links working when the chat has used up its own", async () => {
    const { h, phone, customerId } = await withCustomer();
    const conversationId = await threadOf(h, phone);
    for (let i = 0; i < LINKS_PER_HOUR; i += 1) {
      const asked = await h.ambaron.account.accountLink({
        customerId,
        conversationId,
        key: keyFor(),
      });
      expect(asked.kind).toBe("recorded");
    }
    expect(
      await h.ambaron.account.accountLink({ customerId, conversationId, key: keyFor() }),
    ).toEqual({ kind: "limit" });
    // The form's three are its own.
    for (let i = 0; i < LINKS_PER_HOUR + 1; i += 1) {
      await askForLink(h, phone);
    }
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_HOUR);
    expect(await linksVia(h, customerId, "form")).toBe(LINKS_PER_HOUR);
    expect(await linksVia(h, customerId, "chat")).toBe(LINKS_PER_HOUR);
    // The day's limit is each way's own too: a day of the chat's asks leaves it at ten.
    let chatMade = LINKS_PER_HOUR;
    for (let hour = 0; hour < 4; hour += 1) {
      h.clock.advanceMinutes(61);
      for (let i = 0; i < LINKS_PER_HOUR; i += 1) {
        const asked = await h.ambaron.account.accountLink({
          customerId,
          conversationId,
          key: keyFor(),
        });
        if (asked.kind === "recorded") chatMade += 1;
      }
    }
    expect(chatMade).toBe(LINKS_PER_DAY);
    expect(await linksVia(h, customerId, "chat")).toBe(LINKS_PER_DAY);
    // While the form, at its hour's start again, makes its next one.
    await askForLink(h, phone);
    expect(await linksVia(h, customerId, "form")).toBe(LINKS_PER_HOUR + 1);
  });

  it("lets the form and the chat pressed together pass neither way's limit: they take turns under the buyer's lock", async () => {
    const { h, phone, customerId } = await withCustomer();
    const conversationId = await threadOf(h, phone);
    // Each way one short of the hour's limit.
    for (let i = 0; i < LINKS_PER_HOUR - 1; i += 1) {
      await askForLink(h, phone);
      await h.ambaron.account.accountLink({ customerId, conversationId, key: keyFor() });
    }
    // Two of each way at once.
    h.ambaron.account.requestLink(phone);
    h.ambaron.account.requestLink(phone);
    const asked = await Promise.all([
      h.ambaron.account.accountLink({ customerId, conversationId, key: keyFor() }),
      h.ambaron.account.accountLink({ customerId, conversationId, key: keyFor() }),
    ]);
    await h.ambaron.account.settled();
    expect(asked.map((one) => one.kind).sort()).toEqual(["limit", "recorded"]);
    expect(await linksVia(h, customerId, "form")).toBe(LINKS_PER_HOUR);
    expect(await linksVia(h, customerId, "chat")).toBe(LINKS_PER_HOUR);
  });

  it("makes no link, and uses up no limit, for a worker whose hold on its event was taken over", async () => {
    const { h, phone, customerId } = await withCustomer();
    const conversationId = await threadOf(h, phone);
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: events.id, attempts: events.attempts })
        .from(events)
        .where(eq(events.customerId, customerId))
        .limit(1),
    );
    if (!event) {
      throw new Error("the buyer has no event");
    }
    // The event is no longer this worker's: its attempt was taken on by another.
    const claim = { eventId: event.id, attempt: event.attempts + 1, now: () => h.clock.now() };
    await expect(
      h.ambaron.account.accountLink({ customerId, conversationId, key: keyFor(), claim }),
    ).rejects.toBeInstanceOf(ClaimLost);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.$count(signinLinks, eq(signinLinks.customerId, customerId)),
      ),
    ).toBe(0);
  });

  it("answers what was recorded under the caller's key and makes no second link, and refuses a key another buyer's action holds", async () => {
    const { h, phone, customerId } = await withCustomer();
    const conversationId = await threadOf(h, phone);
    const key = keyFor();
    const first = await h.ambaron.account.accountLink({ customerId, conversationId, key });
    const again = await h.ambaron.account.accountLink({ customerId, conversationId, key });
    expect(first.kind).toBe("recorded");
    expect(again).toEqual(first);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.$count(signinLinks, eq(signinLinks.customerId, customerId)),
      ),
    ).toBe(1);

    const other = await withCustomer();
    await expect(
      h.ambaron.account.accountLink({
        customerId: other.customerId,
        conversationId: await threadOf(other.h, other.phone),
        key,
      }),
    ).rejects.toThrow("an action with this key belongs to another customer");
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.$count(signinLinks, eq(signinLinks.customerId, other.customerId)),
      ),
    ).toBe(0);
  });

  it("does not hold the link back for a text the provider reported as not delivered: the buyer has just texted", async () => {
    const { h, phone, customerId } = await withCustomer();
    const last = h.messaging.sent.at(-1);
    expect(
      await h.ambaron.outbox.markUndelivered("fake-messaging", String(last?.providerRef)),
    ).toBe(true);
    const asked = await h.ambaron.account.accountLink({
      customerId,
      conversationId: await threadOf(h, phone),
      key: keyFor(),
    });
    expect(asked.kind).toBe("recorded");
  });

  it("leaves the run role with no right on the sign-in links once one was made this way", async () => {
    const { h, phone, customerId } = await withCustomer();
    await h.ambaron.account.accountLink({
      customerId,
      conversationId: await threadOf(h, phone),
      key: keyFor(),
    });
    const scope = await h.scopeFor(phone);
    expect(await refusal(scope.run((tx) => tx.select().from(signinLinks)))).toContain(
      "permission denied",
    );
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.execute(
        sql`select has_table_privilege('ambaron_app', 'public.signin_links', 'SELECT') as held`,
      ),
    );
    const list = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as {
      held: boolean;
    }[];
    expect(list[0]?.held).toBe(false);
  });
});

describe("the link (rule 4)", () => {
  it("signs nobody in when it is opened, however often, and signs the buyer in on the tap", async () => {
    const { h, phone, customerId } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    const sessionsBefore = await systemRun(h.ambaron.db, (tx) => tx.$count(webSessions));
    for (let i = 0; i < 3; i += 1) {
      const opened = await h.ambaron.http.request(`/sign-in-link/${token}`);
      expect(opened.status).toBe(200);
      expect(opened.headers.get("set-cookie")).toBe(null);
      const html = await opened.text();
      // One form, which posts to the link's own address, with one button and nothing else.
      expect(html).toContain(
        '<form method="post"><button class="btn btn--lg btn--block" type="submit">Sign in</button></form>',
      );
      expect(html.match(/<form\b/g)).toHaveLength(1);
    }
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(webSessions))).toBe(sessionsBefore);
    const [unused] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ usedAt: signinLinks.usedAt })
        .from(signinLinks)
        .where(eq(signinLinks.customerId, customerId)),
    );
    expect(unused?.usedAt).toBe(null);

    const tapped = await h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" });
    expect(tapped.status).toBe(303);
    expect(tapped.headers.get("location")).toBe("/account");
    expect(tapped.headers.get("cache-control")).toBe("no-store");
    // Rule 6: the cookie's flags. The base address is https here, so it is Secure.
    const cookie = tapped.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^__Host-ambaron_session=[A-Za-z0-9_-]{43}; /);
    for (const flag of ["HttpOnly", "SameSite=Lax", "Path=/", "Secure", "Max-Age=2592000"]) {
      expect(cookie.split("; "), flag).toContain(flag);
    }
    expect(cookie).not.toMatch(/Domain=/i);
    // Only a hash of the session's secret is stored.
    const secret = /=([A-Za-z0-9_-]{43});/.exec(cookie)?.[1] ?? "";
    const sessions = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(webSessions).where(eq(webSessions.customerId, customerId)),
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.secretHash).toBe(sha256Hex(secret));
    expect(JSON.stringify(sessions)).not.toContain(secret);
  });

  it("gives a used, an expired and an unknown link the same page", async () => {
    const { h, phone } = await withCustomer();
    await askForLink(h, phone);
    const [used] = linkTokens(h, phone);
    expect((await h.ambaron.http.request(`/sign-in-link/${used}`, { method: "POST" })).status).toBe(
      303,
    );

    h.clock.advanceMinutes(61);
    await askForLink(h, phone);
    const expired = linkTokens(h, phone).at(-1);
    h.clock.advanceMinutes(10);

    const sessionsBefore = await systemRun(h.ambaron.db, (tx) => tx.$count(webSessions));
    const pages = new Set<string>();
    for (const token of [used, expired, "u".repeat(43), "short", "x".repeat(300), "%3Cb%3E"]) {
      for (const method of ["GET", "POST"]) {
        const response = await h.ambaron.http.request(`/sign-in-link/${token}`, { method });
        expect(response.status, `${method} ${token}`).toBe(404);
        expect(response.headers.get("set-cookie")).toBe(null);
        pages.add(await response.text());
      }
    }
    expect(pages.size).toBe(1);
    expect([...pages][0]).toContain("This link does not work");
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(webSessions))).toBe(sessionsBefore);
  });

  it("works one minute before its ten are up", async () => {
    const { h, phone } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    h.clock.advanceMinutes(9);
    expect((await h.ambaron.http.request(`/sign-in-link/${token}`)).status).toBe(200);
    expect(
      (await h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" })).status,
    ).toBe(303);
  });

  it("lets only one of two taps at once start a session", async () => {
    const { h, phone, customerId } = await withCustomer();
    await askForLink(h, phone);
    const [token] = linkTokens(h, phone);
    const taps = await Promise.all(
      [1, 2, 3].map(() => h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" })),
    );
    expect(taps.map((tap) => tap.status).sort()).toEqual([303, 404, 404]);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.$count(webSessions, eq(webSessions.customerId, customerId)),
      ),
    ).toBe(1);
  });
});

describe("sessions (rule 6)", () => {
  it("sends the buyer to sign in without one, and shows their settings with one", async () => {
    const { h, phone } = await withCustomer();
    const without: Record<string, string>[] = [
      {},
      { cookie: `${COOKIE}=${"n".repeat(43)}` },
      { cookie: `${COOKIE}=x` },
    ];
    for (const path of [PLAN_VIEW, DETAILS_VIEW, PRIVACY_VIEW]) {
      for (const headers of without) {
        const response = await h.ambaron.http.request(path, { headers });
        expect(response.status, path).toBe(303);
        expect(response.headers.get("location"), path).toBe("/signin");
      }
    }
    const cookie = await signIn(h, phone);
    const views: Record<string, string> = {};
    for (const path of [PLAN_VIEW, DETAILS_VIEW, PRIVACY_VIEW]) {
      const response = await h.ambaron.http.request(path, { headers: { cookie } });
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      const html = await response.text();
      // Rule 8: the buyer's number with all but the last four digits hidden, at the panel's foot
      // on every view.
      expect(html, path).toContain(`+*******${phone.slice(-4)}`);
      expect(html, path).not.toContain(phone);
      expect(html, path).not.toContain(phone.slice(2));
      views[path] = html;
    }
    expect(views[PRIVACY_VIEW]).toContain("Your messages are kept either way");
    expect(views[DETAILS_VIEW]).toContain("Sign out");
    expect(views[PLAN_VIEW]).not.toContain("Your messages are kept either way");
    expect(views[PLAN_VIEW]).not.toContain("Sign out");
  });

  it("is not Secure, and has no __Host- name, when the address is plain http", async () => {
    const { h, phone } = await withCustomer();
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "http://localhost:3000",
    });
    await askForLink(h, phone);
    const tapped = await app.request(`/sign-in-link/${linkTokens(h, phone).at(-1)}`, {
      method: "POST",
    });
    const cookie = tapped.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^ambaron_session=/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).not.toContain("Secure");
  });

  it("ends after fourteen days without use", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    h.clock.advanceMinutes(14 * 24 * 60 - 1);
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(200);
    h.clock.advanceMinutes(14 * 24 * 60 + 1);
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(303);
  });

  it("ends after thirty days however much it is used", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    for (let day = 10; day <= 20; day += 10) {
      h.clock.advanceMinutes(10 * 24 * 60);
      expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(200);
    }
    h.clock.advanceMinutes(10 * 24 * 60 - 1);
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(200);
    h.clock.advanceMinutes(2);
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(303);
  });

  it("keeps the buyer's other sessions when the buyer signs in again, and ends only this one on sign-out", async () => {
    const { h, phone, customerId } = await withCustomer();
    const first = await signIn(h, phone);
    const second = await signIn(h, phone);
    expect(second).not.toBe(first);
    // Sign out is on the Account view.
    const token = formTokenIn(await accountHtml(h, first, DETAILS_VIEW));
    const out = await h.ambaron.http.request("/signout", form({ form: token }, { cookie: first }));
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/");
    expect(out.headers.get("set-cookie")).toMatch(/^__Host-ambaron_session=; .*Max-Age=0/);
    expect((await h.ambaron.http.request("/account", { headers: { cookie: first } })).status).toBe(
      303,
    );
    expect((await h.ambaron.http.request("/account", { headers: { cookie: second } })).status).toBe(
      200,
    );
    // Housekeeping removes the ended one and keeps the live one.
    await h.ambaron.housekeeping();
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.$count(webSessions, eq(webSessions.customerId, customerId)),
      ),
    ).toBe(1);
  });
});

describe("a form that is too large (rule 11)", () => {
  it("is refused with the same headers as any page, on every form route", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    for (const path of [
      "/signup",
      "/signin",
      `/sign-in-link/${"x".repeat(43)}`,
      "/account/improve",
      "/signout",
    ]) {
      const response = await h.ambaron.http.request(
        path,
        form(
          { email: "n".repeat(9000), phone: "2".repeat(9000), form: "f".repeat(9000) },
          { cookie },
        ),
      );
      expect(response.status, path).toBe(413);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(await response.text(), path).toBe("That form is too large.");
    }
    // Nothing was done with any of them: the buyer is still signed in.
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(200);
  });
});

describe("forms that change something (rules 7, 8 and 9)", () => {
  it("changes the switch only with the session's form token, and only the buyer's", async () => {
    const { h, phone, customerId } = await withCustomer();
    const other = newUsPhone();
    await h.text(other, "hello");
    const otherId = (await h.scopeFor(other)).customerId;
    const cookie = await signIn(h, phone);
    const otherCookie = await signIn(h, other);
    // The switch is on the Privacy view.
    const page = await accountHtml(h, cookie, PRIVACY_VIEW);
    const token = formTokenIn(page);
    // The switch is drawn on, and pressing it turns it off.
    expect(page).toContain('<span class="sr">Turn off</span>');
    expect(formTokenIn(await accountHtml(h, otherCookie, PRIVACY_VIEW))).not.toBe(token);

    const post = (fields: Record<string, string>, headers: Record<string, string>) =>
      h.ambaron.http.request("/account/improve", form(fields, headers));

    // No token, a wrong one, another session's, and no session at all: nothing changes.
    const otherToken = formTokenIn(await accountHtml(h, otherCookie, PRIVACY_VIEW));
    for (const [fields, headers, status] of [
      [{ use: "off" }, { cookie }, 403],
      [{ use: "off", form: "0".repeat(64) }, { cookie }, 403],
      [{ use: "off", form: otherToken }, { cookie }, 403],
      [{ use: "sideways", form: token }, { cookie }, 403],
      [{ use: "off", form: token }, {}, 303],
      [{ use: "off", form: token }, { cookie: `${COOKIE}=${"n".repeat(43)}` }, 303],
    ] as const) {
      const response = await post(fields, headers);
      expect(response.status, JSON.stringify(fields)).toBe(status);
      expect(await switchIsOn(h, customerId)).toBe(true);
    }

    // With the token it changes for the buyer. A customer id in the form is not read.
    const done = await post(
      { use: "off", form: token, customerId: otherId, customer_id: otherId },
      {
        cookie,
      },
    );
    expect(done.status).toBe(303);
    // Back to the view the switch is on, which shows it as it is now.
    expect(done.headers.get("location")).toBe(PRIVACY_VIEW);
    expect(await switchIsOn(h, customerId)).toBe(false);
    expect(await switchIsOn(h, otherId)).toBe(true);
    expect(await accountHtml(h, cookie, PRIVACY_VIEW)).toContain('<span class="sr">Turn on</span>');
    expect(await accountHtml(h, otherCookie, PRIVACY_VIEW)).toContain(
      '<span class="sr">Turn off</span>',
    );

    expect((await post({ use: "on", form: token }, { cookie })).status).toBe(303);
    expect(await switchIsOn(h, customerId)).toBe(true);
  });

  it("stops the record of the buyer's runs while the switch is off", async () => {
    const { h, phone, customerId } = await withCustomer();
    const cookie = await signIn(h, phone);
    const token = formTokenIn(await accountHtml(h, cookie, PRIVACY_VIEW));
    const steps = () =>
      systemRun(h.ambaron.db, (tx) =>
        tx.execute(sql`select count(*)::int as n from run_steps where customer_id = ${customerId}`),
      ).then((rows) =>
        Number(
          ((Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as { n: number }[])[0]
            ?.n,
        ),
      );
    const before = await steps();
    expect(before).toBeGreaterThan(0);
    await h.ambaron.http.request("/account/improve", form({ use: "off", form: token }, { cookie }));
    await h.text(phone, "one more");
    expect(await steps()).toBe(before);
  });

  it("refuses a form posted from another site, with or without the token", async () => {
    const { h, phone, customerId } = await withCustomer();
    const cookie = await signIn(h, phone);
    const token = formTokenIn(await accountHtml(h, cookie, PRIVACY_VIEW));
    const foreign: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://evil.example" },
      { origin: "not an origin" },
    ];
    for (const headers of foreign) {
      const response = await h.ambaron.http.request(
        "/account/improve",
        form({ use: "off", form: token }, { cookie, ...headers }),
      );
      // Back to the Privacy view, where the switch is, as a signed-in buyer's page.
      await expectRefusedBackTo(response, PRIVACY_VIEW, JSON.stringify(headers));
      expect(await switchIsOn(h, customerId)).toBe(true);
    }
    // A link cannot be used up, or a browser signed in, from another site either.
    await askForLink(h, phone);
    const link = linkTokens(h, phone).at(-1);
    const crossSite = await h.ambaron.http.request(`/sign-in-link/${link}`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("set-cookie")).toBe(null);
    // The browser's own forms get through: same-origin, or the "null" Origin a browser
    // writes under Referrer-Policy: no-referrer.
    const own: Record<string, string>[] = [
      { "sec-fetch-site": "same-origin", origin: "null" },
      { origin: "null" },
      { origin: "https://ambaron.test" },
    ];
    for (const headers of own) {
      const response = await h.ambaron.http.request(
        "/account/improve",
        form({ use: "on", form: token }, { cookie, ...headers }),
      );
      expect(response.status, JSON.stringify(headers)).toBe(303);
    }
  });

  it("does not sign the buyer out without the form token", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    const response = await h.ambaron.http.request("/signout", form({}, { cookie }));
    // Back to the Account view, where Sign out is.
    await expectRefusedBackTo(response, DETAILS_VIEW, "no token");
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(200);
  });

  it("turns away a form that is too large before reading it", async () => {
    const h = harness(database);
    const response = await h.ambaron.http.request("/signup", form({ email: "m".repeat(20_000) }));
    expect(response.status).toBe(413);
  });

  it("sends a refused switch back to the Privacy view and a refused Sign out back to the Account view, signed in, and never to an address the request named", async () => {
    const { h, phone, customerId } = await withCustomer();
    const cookie = await signIn(h, phone);
    const token = formTokenIn(await accountHtml(h, cookie, PRIVACY_VIEW));
    const elsewhere = { back: "https://elsewhere.example/y", next: "/elsewhere" };
    const crossSite = { "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" };
    for (const [label, path, fields, headers, back] of [
      ["switch, no token", "/account/improve", { use: "off" }, {}, PRIVACY_VIEW],
      [
        "switch, wrong token",
        "/account/improve",
        { use: "off", form: "0".repeat(64) },
        {},
        PRIVACY_VIEW,
      ],
      ["switch, bad use", "/account/improve", { use: "sideways", form: token }, {}, PRIVACY_VIEW],
      [
        "switch, from another site",
        "/account/improve",
        { use: "off", form: token },
        crossSite,
        PRIVACY_VIEW,
      ],
      ["Sign out, wrong token", "/signout", { form: "0".repeat(64) }, {}, DETAILS_VIEW],
      ["Sign out, from another site", "/signout", { form: token }, crossSite, DETAILS_VIEW],
    ] as const) {
      const response = await h.ambaron.http.request(
        `${path}?back=https://elsewhere.example/x`,
        form({ ...fields, ...elsewhere }, { cookie, ...headers }),
      );
      await expectRefusedBackTo(response, back, label);
    }
    // Nothing changed: the switch is on and the browser is still signed in.
    expect(await switchIsOn(h, customerId)).toBe(true);
    expect((await h.ambaron.http.request(PLAN_VIEW, { headers: { cookie } })).status).toBe(200);
  });
});

describe('the account\'s three views (docs/account.md, "The account page")', () => {
  const VIEWS = [
    { path: PLAN_VIEW, title: "Your plan | Ambaron", heading: "Plan" },
    { path: DETAILS_VIEW, title: "Your account | Ambaron", heading: "Account" },
    { path: PRIVACY_VIEW, title: "Privacy settings | Ambaron", heading: "Privacy" },
  ] as const;

  it("serves each view behind a session as a private page with no script, its own item marked and no other", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    for (const { path, title, heading } of VIEWS) {
      const response = await h.ambaron.http.request(path, { headers: { cookie } });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      const html = await response.text();
      expect(html, path).toContain(`<title>${title}</title>`);
      expect(html, path).toContain(
        `<h1 class="kt-account__title" id="account-title">${heading}</h1>`,
      );
      expect(html, path).not.toMatch(/<script/i);
      expect(html, path).toContain(SIGNED_IN_NAV);
      // The list has the four views in its order (Cars, docs/vehicles.md, has a test file of its
      // own), and only the open one is marked.
      expect(listItems(html), path).toEqual(
        [PLAN_VIEW, "/account/cars", DETAILS_VIEW, PRIVACY_VIEW].map((one): [string, boolean] => [
          one,
          one === path,
        ]),
      );
      expect(html.match(/<nav class="kt-account__nav"/g), path).toHaveLength(1);
    }
  });

  it("sends a browser with no buyer's session to sign in from the Account and Privacy views, with the private class's headers", async () => {
    const h = harness(database);
    for (const path of [DETAILS_VIEW, PRIVACY_VIEW]) {
      for (const cookie of [undefined, `${COOKIE}=${"n".repeat(43)}`]) {
        const response = await h.ambaron.http.request(path, {
          headers: cookie === undefined ? {} : { cookie },
        });
        expect(response.status, path).toBe(303);
        expect(response.headers.get("location"), path).toBe("/signin");
        expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
        expect(response.headers.get("cache-control"), path).toBe("no-store");
        expect(response.headers.get("x-content-type-options"), path).toBe("nosniff");
        expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
      }
    }
  });

  it("answers a HEAD of each view as its GET, with the same headers and no body", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    for (const { path } of VIEWS) {
      const response = await h.ambaron.http.request(path, { method: "HEAD", headers: { cookie } });
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(await response.text(), path).toBe("");
    }
    const signedOut = await h.ambaron.http.request(DETAILS_VIEW, { method: "HEAD" });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe("/signin");
  });

  it("shows each buyer only their own number and form token on every view", async () => {
    const { h, phone } = await withCustomer();
    const other = newUsPhone();
    await h.text(other, "hello");
    const cookies = [await signIn(h, phone), await signIn(h, other)];
    const tokens = [
      formTokenIn(await accountHtml(h, cookies[0] as string, DETAILS_VIEW)),
      formTokenIn(await accountHtml(h, cookies[1] as string, DETAILS_VIEW)),
    ];
    expect(tokens[0]).not.toBe(tokens[1]);
    for (const { path } of VIEWS) {
      for (const [mine, theirs, cookie, token, otherToken] of [
        [phone, other, cookies[0], tokens[0], tokens[1]],
        [other, phone, cookies[1], tokens[1], tokens[0]],
      ] as const) {
        const html = await accountHtml(h, cookie as string, path);
        expect(html, path).toContain(`+*******${mine.slice(-4)}`);
        expect(html, path).not.toContain(`+*******${theirs.slice(-4)}`);
        expect(html, path).not.toContain(otherToken as string);
        if (path !== PLAN_VIEW) {
          expect(html, path).toContain(`name="form" value="${token}"`);
        }
      }
    }
  });

  it("reads only what each view shows: Plan the stored billing, Account the Google account, Privacy neither", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    // The app's own account service and billing, with Google sign-in on, so the Account view
    // would read the Google account: a door that is on and starts nothing.
    const app = new Hono();
    registerAccount(app, {
      account: h.ambaron.account,
      plans: h.ambaron.billing,
      baseUrl: "https://ambaron.test",
      google: { ...GOOGLE_OFF, enabled: true },
    });
    const billing = vi.spyOn(h.ambaron.billing, "planBilling");
    const google = vi.spyOn(h.ambaron.account, "googleAccountOf");
    for (const [path, billingCalls, googleCalls] of [
      [PLAN_VIEW, 1, 0],
      [DETAILS_VIEW, 0, 1],
      [PRIVACY_VIEW, 0, 0],
    ] as const) {
      billing.mockClear();
      google.mockClear();
      const response = await app.request(path, { headers: { cookie } });
      expect(response.status, path).toBe(200);
      expect(billing, path).toHaveBeenCalledTimes(billingCalls);
      expect(google, path).toHaveBeenCalledTimes(googleCalls);
    }
    // With Google sign-in off, as in the harness's app, the Account view asks nothing of Google.
    google.mockClear();
    billing.mockClear();
    expect((await h.ambaron.http.request(DETAILS_VIEW, { headers: { cookie } })).status).toBe(200);
    expect(google).not.toHaveBeenCalled();
    expect(billing).not.toHaveBeenCalled();
  });

  it("ends the Account view with Your data, whose link is to a page the app serves behind the session", async () => {
    const { h, phone } = await withCustomer();
    const cookie = await signIn(h, phone);
    const details = await accountHtml(h, cookie, DETAILS_VIEW);
    expect(details).toContain('<section class="kt-account__sec" id="delete"');
    expect(details).toContain('href="/account/delete">Delete my data</a>');
    const page = await h.ambaron.http.request("/account/delete", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const without = await h.ambaron.http.request("/account/delete");
    expect(without.status).toBe(303);
    expect(without.headers.get("location")).toBe("/signin");
    // The fresh sign-in is a form's path only.
    const signIn404 = await h.ambaron.http.request("/account/delete/sign-in", {
      headers: { cookie },
    });
    expect(signIn404.status).toBe(404);
  });
});

describe("the tables behind the website (rule 10)", () => {
  const TABLES = ["signups", "signin_links", "web_sessions"];

  async function ask(
    h: Harness,
    query: ReturnType<typeof sql>,
  ): Promise<Record<string, unknown>[]> {
    const rows = await systemRun(h.ambaron.db, (tx) => tx.execute(query));
    return (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as Record<
      string,
      unknown
    >[];
  }

  it("gives the run role no right of any kind on any of them", async () => {
    const h = harness(database);
    for (const table of TABLES) {
      for (const right of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        const [row] = await ask(
          h,
          sql`select has_table_privilege('ambaron_app', ${`public.${table}`}, ${right}) as held`,
        );
        expect(row?.held, `${right} on ${table}`).toBe(false);
      }
      // Nor on any one column, which a table-level question would not show.
      const columns = await ask(
        h,
        sql`
          select column_name::text as name
          from information_schema.columns
          where table_schema = 'public' and table_name = ${table}
            and (has_column_privilege('ambaron_app', ${`public.${table}`}, column_name::text, 'SELECT')
              or has_column_privilege('ambaron_app', ${`public.${table}`}, column_name::text, 'INSERT')
              or has_column_privilege('ambaron_app', ${`public.${table}`}, column_name::text, 'UPDATE')
              or has_column_privilege('ambaron_app', ${`public.${table}`}, column_name::text, 'REFERENCES'))
        `,
      );
      expect(columns, table).toEqual([]);
      const [secured] = await ask(
        h,
        sql`select relrowsecurity as on from pg_class where oid = ${`public.${table}`}::regclass`,
      );
      expect(secured?.on, table).toBe(true);
    }
    const policies = await ask(
      h,
      sql`
        select tablename::text as table, policyname::text as name, cmd::text as cmd, roles::text as roles
        from pg_policies
        where schemaname = 'public' and tablename in ('signups', 'signin_links', 'web_sessions')
        order by tablename
      `,
    );
    expect(policies).toEqual([
      { table: "signin_links", name: "customer_scope", cmd: "ALL", roles: "{ambaron_app}" },
      { table: "web_sessions", name: "customer_scope", cmd: "ALL", roles: "{ambaron_app}" },
    ]);
  });

  it("refuses a run that tries to read or write one", async () => {
    const { h, phone, customerId } = await withCustomer();
    await signIn(h, phone);
    const scope = await h.scopeFor(phone);
    const now = h.clock.now();
    const tries: [
      string,
      (tx: Parameters<Parameters<typeof scope.run>[0]>[0]) => Promise<unknown>,
    ][] = [
      ["read signups", (tx) => tx.select().from(signups)],
      ["read signin_links", (tx) => tx.select().from(signinLinks)],
      ["read web_sessions", (tx) => tx.select().from(webSessions)],
      [
        "add a link",
        (tx) =>
          tx
            .insert(signinLinks)
            .values({ customerId, tokenHash: "h", expiresAt: now, createdAt: now }),
      ],
      [
        "add a session",
        (tx) =>
          tx.insert(webSessions).values({
            customerId,
            secretHash: "h",
            expiresAt: now,
            lastUsedAt: now,
            createdAt: now,
          }),
      ],
      ["revive a link", (tx) => tx.update(signinLinks).set({ usedAt: null })],
      ["stretch a session", (tx) => tx.update(webSessions).set({ expiresAt: now })],
      ["take a sign-up", (tx) => claimSignUp(tx, "ABCD-EFGH", now)],
      ["delete sessions", (tx) => tx.delete(webSessions)],
    ];
    for (const [what, attempt] of tries) {
      expect(await refusal(scope.run(attempt)), what).toContain("permission denied");
    }
    // Nor can a run change the switch: the run role has no right to write that column.
    expect(
      await refusal(scope.run((tx) => tx.update(customers).set({ improvementOffAt: now }))),
    ).toContain("permission denied");
  });

  it("does not put a name on the buyer's card or change anything else by signing in", async () => {
    const { h, phone, customerId } = await withCustomer();
    const card = () =>
      systemRun(h.ambaron.db, (tx) =>
        tx.select().from(customerCards).where(eq(customerCards.customerId, customerId)),
      );
    const before = JSON.stringify(await card());
    await signIn(h, phone);
    expect(JSON.stringify(await card())).toBe(before);
  });
});
