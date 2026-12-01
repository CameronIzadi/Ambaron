// The account page's plan routes and the card page (docs/account.md, "The pages" and "The account
// page"), through the HTTP app with a hand-made PlanManagement: every route and every outcome with
// its status and its page, the session and the form token on each, what is never written into an
// address or a log line, and the card page's own script, run against a stand-in Stripe.
//
// The buyer is made by texting and signed in through the texted link, as everywhere else; the app
// the routes are asked of is built here from the same account service, so its sessions are real.

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CARD_NEEDS_SCRIPT } from "../src/account/plan-pages.js";
import type {
  CardApplied,
  CardSetup,
  PlanBilling,
  PlanChangeOutcome,
  PlanManagement,
  PlusCheckout,
} from "../src/billing/plan-management.js";
import type { Database } from "../src/db/client.js";
import { registerAccount } from "../src/http/account.js";
import { registerSite } from "../src/http/site.js";
import { SITE_FOLDER } from "../src/site/assets.js";
import {
  CARD_CSP,
  PRIVATE_CSP,
  registerEveryAnswersHeaders,
  STRIPE_JS,
} from "../src/site/policy.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { says, searchScript, setPlan } from "./search-helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  // A price other than the default, so a figure on a page is seen to come from the settings.
  h = harness(database, { script: searchScript({}), settings: { PLUS_PRICE_DOLLARS: "25" } });
});
afterAll(async () => {
  await database.close();
});

const BASE = "https://ambaron.test";
const COOKIE = "__Host-ambaron_session";
const SETUP_ID = "seti_1TestSetup_0042";

/** Every method the routes may call, with what it was called with. */
type Method = keyof PlanManagement;

/**
 * PlanManagement by hand: each method answers what the test set, or throws when the test says so,
 * and every call is kept with the customer id it was given.
 */
class FakePlans implements PlanManagement {
  calls: [Method, ...string[]][] = [];
  throws = new Set<Method>();
  billing: PlanBilling = {
    connected: true,
    hasProviderCustomer: true,
    status: "active",
    endsAtPeriodEnd: false,
    periodEndsAt: new Date("2026-12-28T15:00:00Z"),
    cardForm: true,
  };
  change: PlanChangeOutcome = "done";
  checkout: PlusCheckout = { kind: "page", url: "https://checkout.stripe.com/c/pay/cs_test_1" };
  setup: CardSetup = {
    kind: "ready",
    setupId: SETUP_ID,
    clientSecret: `${SETUP_ID}_secret_abc`,
    publishableKey: "pk_test_123",
  };
  applied: CardApplied = "changed";

  private answer<T>(method: Method, args: string[], value: T): Promise<T> {
    this.calls.push([method, ...args]);
    if (this.throws.has(method)) {
      return Promise.reject(new Error(`provider words for ${method}: card 4242 cus_secret`));
    }
    return Promise.resolve(value);
  }
  planBilling(customerId: string) {
    return this.answer("planBilling", [customerId], this.billing);
  }
  cancelAtPeriodEnd(customerId: string) {
    return this.answer("cancelAtPeriodEnd", [customerId], this.change);
  }
  resume(customerId: string) {
    return this.answer("resume", [customerId], this.change);
  }
  refresh(customerId: string) {
    return this.answer("refresh", [customerId], true);
  }
  plusCheckout(customerId: string) {
    return this.answer("plusCheckout", [customerId], this.checkout);
  }
  cardSetup(customerId: string) {
    return this.answer("cardSetup", [customerId], this.setup);
  }
  applyCard(customerId: string, setupId: string) {
    return this.answer("applyCard", [customerId, setupId], this.applied);
  }
  /** The calls other than the page's own read of the stored plan. */
  changes() {
    return this.calls.filter(([method]) => method !== "planBilling");
  }
}

/** The website as the app builds it, with the hand-made plans in place of billing. */
function site(plans: PlanManagement): Hono {
  const app = new Hono();
  registerEveryAnswersHeaders(app);
  registerSite(app, { baseUrl: BASE });
  registerAccount(app, { account: h.ambaron.account, baseUrl: BASE, plans });
  return app;
}

let phones = 0;
function usPhone(): string {
  phones += 1;
  return `+1202555${String(7000 + phones).padStart(4, "0")}`;
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

/** A buyer who has texted, signed in through the texted link: their cookie, form token and id. */
async function buyer(
  app: Hono,
): Promise<{ cookie: string; token: string; customerId: string; phone: string }> {
  const phone = usPhone();
  await says(h, phone, "hi");
  await h.ambaron.http.request("/signin", form({ phone }));
  await h.ambaron.account.settled();
  const link = h.messaging
    .bodies(phone)
    .flatMap((body) => [
      ...body.matchAll(/https:\/\/ambaron\.test\/sign-in-link\/([A-Za-z0-9_-]+)/g),
    ])
    .map((match) => String(match[1]))
    .at(-1);
  const tapped = await h.ambaron.http.request(`/sign-in-link/${link}`, { method: "POST" });
  const value = new RegExp(`${COOKIE}=([^;]+)`).exec(tapped.headers.get("set-cookie") ?? "")?.[1];
  expect(value).toBeDefined();
  const cookie = `${COOKIE}=${value}`;
  const page = await (await app.request("/account", { headers: { cookie } })).text();
  const token = String(/name="form" value="([0-9a-f]{64})"/.exec(page)?.[1]);
  return { cookie, token, customerId: (await h.scopeFor(phone)).customerId, phone };
}

/** Every POST of the plan's, with the fields it needs besides the token. */
const POSTS: readonly (readonly [path: string, fields: Record<string, string>])[] = [
  ["/account/plan/cancel", {}],
  ["/account/plan/resume", {}],
  ["/account/plus", {}],
  ["/account/card/done", { setup: SETUP_ID }],
];

/** The lead sentence of a panel, as written. */
function lead(html: string): string | undefined {
  return /<p class="kt-signin__lead">([^<]*)<\/p>/.exec(html)?.[1];
}

/** The private class's headers, which every answer here but the card page itself carries. */
function expectPrivate(response: Response, label: string): void {
  expect(response.headers.get("content-security-policy"), label).toBe(PRIVATE_CSP);
  expect(response.headers.get("cache-control"), label).toBe("no-store");
  expect(response.headers.get("referrer-policy"), label).toBe("no-referrer");
}

const BACK = '<a class="btn btn--lg btn--block" href="/account">Back to your account</a>';

describe("without a session", () => {
  it("sends every plan route to sign in, and asks billing nothing", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const without: Record<string, string>[] = [{}, { cookie: `${COOKIE}=${"n".repeat(43)}` }];
    for (const headers of without) {
      for (const [path, fields] of POSTS) {
        const response = await app.request(
          path,
          form({ form: "f".repeat(64), ...fields }, headers),
        );
        expect(response.status, path).toBe(303);
        expect(response.headers.get("location"), path).toBe("/signin");
      }
      for (const path of ["/account/plus/done", "/account/card", "/account"]) {
        const response = await app.request(path, { headers });
        expect(response.status, path).toBe(303);
        expect(response.headers.get("location"), path).toBe("/signin");
        expectPrivate(response, path);
      }
    }
    expect(plans.calls).toEqual([]);
  });
});

describe("the form token and the site a form came from", () => {
  it("refuses every POST without the session's token, or with a wrong one, and changes nothing", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    plans.calls = [];
    for (const [path, fields] of POSTS) {
      for (const token of [undefined, "f".repeat(64), ""]) {
        const response = await app.request(
          path,
          form(token === undefined ? fields : { form: token, ...fields }, { cookie }),
        );
        expect(response.status, `${path} ${token}`).toBe(403);
        expectPrivate(response, path);
        const html = await response.text();
        expect(html).toContain("That request could not be checked, so nothing was changed.");
        expect(html).toContain('href="/account">Go back and try again</a>');
      }
    }
    expect(plans.calls).toEqual([]);
  });

  it("refuses a POST from another site, even with the right token", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    plans.calls = [];
    for (const [path, fields] of POSTS) {
      const response = await app.request(
        path,
        form({ form: token, ...fields }, { cookie, "sec-fetch-site": "cross-site" }),
      );
      expect(response.status, path).toBe(403);
      expect(await response.text()).toContain("Nothing was changed");
    }
    expect(plans.calls).toEqual([]);
  });
});

describe("cancel and resume", () => {
  const OUTCOMES: readonly (readonly [PlanChangeOutcome, number, string | undefined])[] = [
    ["done", 303, undefined],
    ["nothing_to_change", 303, undefined],
    ["off", 303, undefined],
    [
      "refused",
      409,
      "Stripe, the payment provider, did not accept the change. Your plan is as it was.",
    ],
    [
      "not_reached",
      502,
      "Stripe, the payment provider, could not be reached just now, so your plan is as it was. Please try again in a few minutes.",
    ],
    [
      "not_confirmed",
      502,
      "Stripe, the payment provider, has not confirmed the change. Your account page shows your plan as Stripe has it, and it updates by itself once Stripe answers.",
    ],
  ];

  it("answer each outcome with the plan block or its panel, for the session's customer alone", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    for (const [path, method] of [
      ["/account/plan/cancel", "cancelAtPeriodEnd"],
      ["/account/plan/resume", "resume"],
    ] as const) {
      for (const [outcome, status, words] of OUTCOMES) {
        plans.calls = [];
        plans.change = outcome;
        // A field that names another customer or subscription is not read.
        const response = await app.request(
          path,
          form({ form: token, customer: "someone-else", subscription: "sub_other" }, { cookie }),
        );
        expect(response.status, `${path} ${outcome}`).toBe(status);
        expectPrivate(response, `${path} ${outcome}`);
        expect(plans.calls).toEqual([[method, customerId]]);
        if (words === undefined) {
          expect(response.headers.get("location")).toBe("/account#plan");
        } else {
          const html = await response.text();
          expect(response.headers.get("location")).toBe(null);
          expect(lead(html), outcome).toBe(words);
          expect(html).toContain(BACK);
          expect(html).toContain(
            outcome === "not_confirmed" ? "Not confirmed yet</h1>" : "Nothing was changed</h1>",
          );
          expect(html).not.toMatch(/<script/);
        }
      }
    }
  });
});

describe("Get Plus", () => {
  it("answers with Stripe's page as one plain link, escaped, never in a redirect or a log", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    const url = 'https://checkout.stripe.com/c/pay/cs_test_a1?x=1&y="2"<b>';
    plans.checkout = { kind: "page", url };
    plans.calls = [];
    const logged = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
    ];
    const response = await app.request("/account/plus", form({ form: token }, { cookie }));
    expect(response.status).toBe(200);
    expectPrivate(response, "checkout");
    expect(response.headers.get("location")).toBe(null);
    const html = await response.text();
    expect(plans.calls).toEqual([["plusCheckout", customerId]]);
    expect(html).toContain("Ambaron Plus</h1>");
    // The price is the setting's, 25 here.
    expect(lead(html)).toBe(
      "$25 a month. You pay on Stripe's page, and you can cancel on your account page whenever you like.",
    );
    expect(html).toContain(
      '<a class="btn btn--lg btn--block" href="https://checkout.stripe.com/c/pay/cs_test_a1?x=1&amp;y=&quot;2&quot;&lt;b&gt;">Continue to payment</a>',
    );
    expect(html).not.toContain(url);
    expect(html).toContain(
      '<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>',
    );
    expect(html).not.toMatch(/<script|<form/);
    for (const spy of logged) {
      for (const call of spy.mock.calls) {
        expect(String(call.join(" "))).not.toMatch(/cs_test|checkout\.stripe/);
      }
      spy.mockRestore();
    }
  });

  it("sends a buyer whose stored plan is Plus back to the plan block without asking for a checkout", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, phone } = await buyer(app);
    await setPlan(h, await h.scopeFor(phone), "plus");
    plans.calls = [];
    const response = await app.request("/account/plus", form({ form: token }, { cookie }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account#plan");
    expect(plans.changes()).toEqual([]);
  });

  it("answers already Plus and payments off with the plan block, and a failure with its panel", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    for (const checkout of [{ kind: "already_plus" }, { kind: "off" }] as const) {
      plans.checkout = checkout;
      const response = await app.request("/account/plus", form({ form: token }, { cookie }));
      expect(response.status, checkout.kind).toBe(303);
      expect(response.headers.get("location")).toBe("/account#plan");
    }
    plans.checkout = { kind: "failed" };
    const failed = await app.request("/account/plus", form({ form: token }, { cookie }));
    expect(failed.status).toBe(502);
    expect(lead(await failed.text())).toBe(
      "The payment page could not be made just now. Please try again in a few minutes.",
    );
  });

  it("asks the provider again when Stripe sends the buyer back, and goes to the plan block whatever it answers", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, customerId } = await buyer(app);
    plans.calls = [];
    const back = await app.request("/account/plus/done?session_id=cs_test_1", {
      headers: { cookie },
    });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/account#plan");
    expect(plans.calls).toEqual([["refresh", customerId]]);
    plans.throws.add("refresh");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await app.request("/account/plus/done", { headers: { cookie } });
    expect(failed.status).toBe(303);
    expect(failed.headers.get("location")).toBe("/account#plan");
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
      "account: GET /account/plus/done failed (Error)",
    ]);
    logged.mockRestore();
  });
});

describe("the card page", () => {
  it("is the one page behind a session with the card class's header and Stripe's fields", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    plans.calls = [];
    const response = await app.request("/account/card", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(CARD_CSP);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(plans.calls).toEqual([["cardSetup", customerId]]);
    const html = await response.text();
    expect(html).toContain('<h1 class="h2" id="card-title">Change your card</h1>');
    expect(html).toContain(
      "The card fields below are Stripe's. Your card number goes to Stripe and never to Ambaron.",
    );
    expect(html).toContain(
      `<div class="kt-account__fields" id="card-fields" data-key="pk_test_123" data-secret="${SETUP_ID}_secret_abc">\n<p class="kt-account__desc" id="card-needs-script">${CARD_NEEDS_SCRIPT}</p>\n</div>`,
    );
    expect(html).toContain('<p class="kt-account__error" id="card-error" role="alert"></p>');
    expect(html).toContain(
      `<form class="kt-account__row" id="card-form" method="post" action="/account/card/done">\n<input type="hidden" name="form" value="${token}">\n<input type="hidden" name="setup" value="${SETUP_ID}">`,
    );
    expect(html).toContain(
      '<button class="btn btn--sm" id="card-save" type="submit">Save card</button>',
    );
    expect(html).toContain('<a class="kt-link" href="/account">Back to your account</a>');
    // Two scripts at the end, both deferred and neither inline: Stripe's, then ours.
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    expect(scripts).toEqual([
      `<script src="${STRIPE_JS}" defer>`,
      expect.stringMatching(/^<script src="\/assets\/card\.[0-9a-f]{10}\.js" defer>$/),
    ]);
    expect(html).toMatch(
      /<\/footer>\n<script src="https:\/\/js\.stripe\.com\/endive\/stripe\.js" defer><\/script>\n<script src="\/assets\/card\.[0-9a-f]{10}\.js" defer><\/script>\n<\/body>/,
    );
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/i);
  });

  it("sends a buyer with no subscription, or with payments off, to the plan block", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    for (const setup of [{ kind: "no_subscription" }, { kind: "off" }] as const) {
      plans.setup = setup;
      const response = await app.request("/account/card", { headers: { cookie } });
      expect(response.status, setup.kind).toBe(303);
      expect(response.headers.get("location")).toBe("/account#plan");
      expectPrivate(response, setup.kind);
    }
  });

  it("answers a set-up that failed or threw with its panel and the private class's header", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    plans.setup = { kind: "failed" };
    const failed = await app.request("/account/card", { headers: { cookie } });
    expect(failed.status).toBe(502);
    expectPrivate(failed, "failed");
    const html = await failed.text();
    expect(lead(html)).toBe(
      "The card form could not be made just now. Please try again in a few minutes.",
    );
    expect(html).not.toMatch(/<script/);
    plans.throws.add("cardSetup");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = await app.request("/account/card", { headers: { cookie } });
    expect(thrown.status).toBe(502);
    expectPrivate(thrown, "thrown");
    const words = await thrown.text();
    expect(lead(words)).toContain("could not be reached just now");
    expect(words).not.toMatch(/provider words|4242|cus_secret|<script/);
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
      "account: GET /account/card failed (Error)",
    ]);
    logged.mockRestore();
  });
});

describe("the card page's form coming back", () => {
  it("answers each outcome with its panel", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    const CASES: readonly (readonly [CardApplied, number, string, string | undefined])[] = [
      ["changed", 200, "Card changed</h1>", "Plus is now charged to the new card."],
      [
        "not_finished",
        409,
        "Nothing was changed</h1>",
        "The card was not confirmed, so Plus is still charged to the card it was.",
      ],
      [
        "refused",
        409,
        "Nothing was changed</h1>",
        "The card was not confirmed, so Plus is still charged to the card it was.",
      ],
      [
        "not_confirmed",
        502,
        "Not confirmed yet</h1>",
        "Ambaron could not confirm the new card with Stripe just now. If Stripe accepted the card, it is applied by itself within a few minutes, and you do not need to enter it again.",
      ],
      ["off", 303, "", undefined],
    ];
    for (const [applied, status, heading, words] of CASES) {
      plans.applied = applied;
      plans.calls = [];
      const response = await app.request(
        "/account/card/done",
        form({ form: token, setup: SETUP_ID, customer: "someone-else" }, { cookie }),
      );
      expect(response.status, applied).toBe(status);
      expectPrivate(response, applied);
      expect(plans.calls).toEqual([["applyCard", customerId, SETUP_ID]]);
      if (words === undefined) {
        expect(response.headers.get("location")).toBe("/account#plan");
      } else {
        const html = await response.text();
        expect(html).toContain(heading);
        expect(lead(html)).toBe(words);
        expect(html).toContain(BACK);
      }
    }
  });

  it("refuses a set-up id of any other shape before billing is asked", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    plans.calls = [];
    for (const setup of [
      undefined,
      "",
      "seti_",
      "pi_123",
      "seti_abc def",
      "seti_abc-def",
      "seti_abc/../x",
      `seti_${"a".repeat(201)}`,
      " seti_abc",
      "SETI_abc",
    ]) {
      const response = await app.request(
        "/account/card/done",
        form(setup === undefined ? { form: token } : { form: token, setup }, { cookie }),
      );
      expect(response.status, String(setup)).toBe(400);
      expect(await response.text()).toContain("Nothing was changed");
    }
    expect(plans.calls).toEqual([]);
    const longest = await app.request(
      "/account/card/done",
      form({ form: token, setup: `seti_${"a".repeat(200)}` }, { cookie }),
    );
    expect(longest.status).toBe(200);
  });
});

describe("a call to billing that throws", () => {
  it("is answered with the not-reached panel in fixed words, and logged as one fixed line", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [path, fields, method] of [
      ["/account/plan/cancel", {}, "cancelAtPeriodEnd"],
      ["/account/plan/resume", {}, "resume"],
      ["/account/plus", {}, "plusCheckout"],
      ["/account/card/done", { setup: SETUP_ID }, "applyCard"],
    ] as const) {
      plans.throws.add(method);
      const response = await app.request(path, form({ form: token, ...fields }, { cookie }));
      expect(response.status, path).toBe(502);
      expectPrivate(response, path);
      const html = await response.text();
      expect(lead(html)).toBe(
        "Stripe, the payment provider, could not be reached just now, so your plan is as it was. Please try again in a few minutes.",
      );
      expect(html).not.toMatch(/provider words|4242|cus_secret/);
    }
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
      "account: POST /account/plan/cancel failed (Error)",
      "account: POST /account/plan/resume failed (Error)",
      "account: POST /account/plus failed (Error)",
      "account: POST /account/card/done failed (Error)",
    ]);
    // The account page itself still shows the plan as stored when the stored billing cannot be
    // read: nothing to press that needs the provider.
    plans.throws.add("planBilling");
    const page = await app.request("/account", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<a class="kt-account__pill" href="/pricing">See Plus</a>');
    expect(html).not.toMatch(/provider words|Get Plus|Change card/);
    expect(logged.mock.calls.at(-1)?.[0]).toBe("account: GET /account failed (Error)");
    logged.mockRestore();
  });
});

describe("the account page with the plan's stored billing", () => {
  it("shows what billing stored, and every control posts with the session's token", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    plans.calls = [];
    const free = await (await app.request("/account", { headers: { cookie } })).text();
    expect(plans.calls).toEqual([["planBilling", customerId]]);
    expect(free).toContain(
      `<form class="kt-account__pillform" method="post" action="/account/plus">\n<input type="hidden" name="form" value="${token}">`,
    );
    expect(free).toContain(
      '<section class="kt-account__group" id="plan" aria-labelledby="account-plan">',
    );
    expect(free).not.toMatch(/<script/);
  });
});

// card.js cannot meet Stripe here, so it is held to its limits by reading it, and run in a small
// hand-made document against a stand-in Stripe for each of its four paths.
describe("the card page's script", () => {
  const script = readFileSync(`${SITE_FOLDER}js/card.js`, "utf8");

  it("sends nothing of its own, writes no markup and names no address", () => {
    expect(script).not.toMatch(
      /\bfetch\b|XMLHttpRequest|sendBeacon|WebSocket|EventSource|\bimport\s*\(|\beval\b|new\s+Function|innerHTML|outerHTML|insertAdjacentHTML|document\.write|https?:/,
    );
    // It reads no field's value and sets none.
    expect(script).not.toMatch(/\.value\b|setAttribute|\.message\b/);
  });

  interface Node {
    id: string;
    textContent: string;
    disabled: boolean;
    attributes: Record<string, string>;
    listeners: Record<string, (event: { preventDefault(): void }) => void>;
    submitted: number;
    getAttribute(name: string): string | null;
    addEventListener(type: string, listener: (event: { preventDefault(): void }) => void): void;
    remove(): void;
    submit(): void;
  }

  /** The card page's elements as the script finds them, and a document that holds them. */
  function page() {
    const nodes = new Map<string, Node>();
    const make = (id: string, attributes: Record<string, string> = {}): Node => {
      const node: Node = {
        id,
        textContent: "",
        disabled: false,
        attributes,
        listeners: {},
        submitted: 0,
        getAttribute: (name) => attributes[name] ?? null,
        addEventListener: (type, listener) => {
          node.listeners[type] = listener;
        },
        remove: () => {
          nodes.delete(id);
        },
        submit: () => {
          node.submitted += 1;
        },
      };
      nodes.set(id, node);
      return node;
    };
    const fields = make("card-fields", {
      "data-key": "pk_test_123",
      "data-secret": "seti_1_secret_x",
    });
    make("card-needs-script");
    const formNode = make("card-form");
    const button = make("card-save");
    const problem = make("card-error");
    const document = { getElementById: (id: string) => nodes.get(id) ?? null };
    return { nodes, fields, form: formNode, button, problem, document };
  }

  /** A stand-in Stripe whose confirmSetup answers `answer`, with every call it was given. */
  function stripe(answer: unknown) {
    const calls: unknown[][] = [];
    const Stripe = (key: string) => {
      calls.push(["Stripe", key]);
      return {
        elements: (options: { clientSecret: string }) => {
          calls.push(["elements", options.clientSecret]);
          return {
            create: (kind: string) => {
              calls.push(["create", kind]);
              return { mount: (node: Node) => calls.push(["mount", node.id]) };
            },
          };
        },
        confirmSetup: (options: { redirect: string; elements: unknown }) => {
          calls.push(["confirmSetup", options.redirect, options.elements !== undefined]);
          return Promise.resolve(answer);
        },
      };
    };
    return { Stripe, calls };
  }

  /** Runs the script in the page, then presses Save card and waits for Stripe's answer. */
  async function run(Stripe: unknown) {
    const p = page();
    runInNewContext(script, { document: p.document, window: Stripe ? { Stripe } : {} });
    let prevented = 0;
    const submit = p.form.listeners.submit;
    if (submit) {
      submit({ preventDefault: () => (prevented += 1) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return { ...p, prevented, hasListener: submit !== undefined };
  }

  it("leaves the page as it is when Stripe.js did not load", async () => {
    const p = await run(undefined);
    expect(p.hasListener).toBe(false);
    expect(p.nodes.has("card-needs-script")).toBe(true);
    expect(p.problem.textContent).toBe("");
  });

  it("mounts Stripe's fields, and posts the form once Stripe says the set-up succeeded", async () => {
    for (const status of ["succeeded", "processing"]) {
      const { Stripe, calls } = stripe({ setupIntent: { status } });
      const p = await run(Stripe);
      expect(calls).toEqual([
        ["Stripe", "pk_test_123"],
        ["elements", "seti_1_secret_x"],
        ["create", "payment"],
        ["mount", "card-fields"],
        ["confirmSetup", "if_required", true],
      ]);
      expect(p.nodes.has("card-needs-script")).toBe(false);
      expect(p.prevented).toBe(1);
      expect(p.form.submitted).toBe(1);
      expect(p.button.disabled).toBe(true);
      expect(p.problem.textContent).toBe("");
    }
  });

  it("says in fixed words that a card was not accepted, and lets the buyer try again", async () => {
    for (const type of ["card_error", "validation_error"]) {
      const { Stripe } = stripe({
        error: { type, message: "<b>Your card was declined</b> by the bank" },
      });
      const p = await run(Stripe);
      expect(p.form.submitted).toBe(0);
      expect(p.button.disabled).toBe(false);
      expect(p.problem.textContent).toBe(
        "That card was not accepted. Check the details, or use another card.",
      );
    }
  });

  it("says in fixed words that the fields could not be used, for any other answer", async () => {
    for (const answer of [
      { error: { type: "api_connection_error", message: "Stripe's own words" } },
      { setupIntent: { status: "requires_payment_method" } },
      {},
    ]) {
      const { Stripe } = stripe(answer);
      const p = await run(Stripe);
      expect(p.form.submitted).toBe(0);
      expect(p.button.disabled).toBe(false);
      expect(p.problem.textContent).toBe(
        "The card fields could not be used just now. Nothing was changed.",
      );
    }
  });
});
