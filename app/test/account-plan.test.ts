// The account page's plan routes and the card page (docs/account.md, "The pages" and "The account
// page"), through the HTTP app with a hand-made PlanManagement: every route and every outcome with
// its status and its page, the session and the form token on each, what is never written into an
// address or a log line, and the card page's own script, run against a stand-in Stripe.
//
// The buyer is made by texting and signed in through the texted link, as everywhere else; the app
// the routes are asked of is built here from the same account service, so its sessions are real.

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { planDate } from "../src/account/account-page.js";
import { CARD_NEEDS_SCRIPT } from "../src/account/plan-pages.js";
import type { Account } from "../src/account/service.js";
import type { CreditRedeemed } from "../src/billing/pass-credit.js";
import type {
  CardApplied,
  CardSetup,
  PlanBilling,
  PlanChangeOutcome,
  PlanCheckout,
  PlanManagement,
} from "../src/billing/plan-management.js";
import { PLAN_NAMES, planName } from "../src/billing/plan-names.js";
import type { OwnerPlan, PlanTerm } from "../src/billing/prices.js";
import type { Database } from "../src/db/client.js";
import { passes, planGrants } from "../src/db/schema/pass.js";
import { customers, type Plan } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { type AccountHttpDeps, registerAccount } from "../src/http/account.js";
import { registerSite } from "../src/http/site.js";
import { SITE_FOLDER } from "../src/site/assets.js";
import {
  CARD_CSP,
  PRIVATE_CSP,
  registerEveryAnswersHeaders,
  STRIPE_JS,
} from "../src/site/policy.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { says, searchScript } from "./search-helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  // A price other than the default, so a figure on a page is seen to come from the settings; and
  // the owner plan on sale, so the app's own Plan view draws its "Get" buttons.
  h = harness(database, {
    script: searchScript({}),
    settings: { OWNER_SALES: "on", OWNER_SMALL_QUARTER_DOLLARS: "31" },
  });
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
    term: "quarter",
    cardForm: true,
    checking: false,
  };
  change: PlanChangeOutcome = "done";
  checkout: PlanCheckout = { kind: "page", url: "https://checkout.stripe.com/c/pay/cs_test_1" };
  redeemed: CreditRedeemed = { kind: "none" };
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
  cancelNow(customerId: string) {
    return this.answer("cancelNow", [customerId], this.change);
  }
  resume(customerId: string) {
    return this.answer("resume", [customerId], this.change);
  }
  refresh(customerId: string) {
    return this.answer("refresh", [customerId], true);
  }
  planCheckout(customerId: string, plan: OwnerPlan, term: PlanTerm) {
    return this.answer("planCheckout", [customerId, plan, term], this.checkout);
  }
  redeemCredit(customerId: string) {
    return this.answer("redeemCredit", [customerId], this.redeemed);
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

/**
 * The website as the app builds it, with the hand-made plans in place of billing: the owner plan on
 * sale and the harness's settings for its dollars, unless the test says otherwise.
 */
function site(
  plans: PlanManagement,
  over: Pick<AccountHttpDeps, "ownerSales" | "planSettings"> = {},
): Hono {
  const app = new Hono();
  registerEveryAnswersHeaders(app);
  registerSite(app, { baseUrl: BASE });
  registerAccount(app, {
    account: h.ambaron.account,
    baseUrl: BASE,
    plans,
    ownerSales: true,
    planSettings: h.ambaron.config,
    ...over,
  });
  return app;
}

/** Writes the buyer's stored plan as the owner, as billing would from the provider's answer. */
async function setStoredPlan(scope: Scope, plan: Plan): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, scope.customerId)),
  );
}

/**
 * A live grant of the owner plan for fewer cars, as the Buying Pass's free quarter writes one, ending
 * `days` from now by the database's clock: with an ended pass of the buyer's for it to come from.
 */
async function grantFor(scope: Scope, days: number): Promise<Date> {
  const endsAt = new Date(Date.now() + days * 86_400_000);
  await systemRun(h.ambaron.db, async (tx) => {
    const [pass] = await tx
      .insert(passes)
      .values({
        customerId: scope.customerId,
        provider: "stand-in",
        providerSessionId: `cs_pass_grant_${scope.customerId}`,
        offeredAt: new Date(),
        status: "ended",
        endReason: "checkout_expired",
        endedAt: new Date(),
      })
      .returning({ id: passes.id });
    await tx.insert(planGrants).values({
      customerId: scope.customerId,
      plan: "owner_small",
      startsAt: new Date(Date.now() - 86_400_000),
      endsAt,
      sourcePassId: String(pass?.id),
    });
  });
  return endsAt;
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
  // The Account view always carries the session's form token (its Sign out), whatever the plan.
  const page = await (await app.request("/account/details", { headers: { cookie } })).text();
  const token = String(/name="form" value="([0-9a-f]{64})"/.exec(page)?.[1]);
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  return { cookie, token, customerId: (await h.scopeFor(phone)).customerId, phone };
}

/** Every POST of the plan's, with the fields it needs besides the token. */
const POSTS: readonly (readonly [path: string, fields: Record<string, string>])[] = [
  ["/account/plan/cancel", {}],
  ["/account/plan/cancel-now", {}],
  ["/account/plan/resume", {}],
  ["/account/plan/checkout", { plan: "owner_small", term: "quarter" }],
  ["/account/plan/free-quarter", {}],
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

/** The addresses of a refusal's "Go back and try again", as written. */
function backLinks(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)">Go back and try again</g)].map((m) => String(m[1]));
}

/** A page answered behind a session shows the signed-in nav: Account, never Log in or Get started. */
function expectSignedInNav(html: string, label: string): void {
  expect(html, label).toContain(
    '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>',
  );
  expect(html, label).not.toMatch(/>Log in<|>Get started</);
}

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
      for (const path of ["/account/plan/done", "/account/card", "/account"]) {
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
        expect(backLinks(html), `${path} ${token}`).toEqual(["/account"]);
        expectSignedInNav(html, `${path} ${token}`);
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
        `${path}?back=https://elsewhere.example/x`,
        form(
          { form: token, back: "https://elsewhere.example/y", ...fields },
          { cookie, "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" },
        ),
      );
      expect(response.status, path).toBe(403);
      expectPrivate(response, path);
      const html = await response.text();
      expect(html).toContain("Nothing was changed");
      // Back to the Plan view, where every form of the plan is, and never where the request said.
      expect(backLinks(html), path).toEqual(["/account"]);
      expect(html, path).not.toContain("elsewhere");
      expectSignedInNav(html, path);
    }
    expect(plans.calls).toEqual([]);
  });
});

describe("cancel and resume", () => {
  const OUTCOMES: readonly (readonly [
    PlanChangeOutcome,
    number,
    heading: string | undefined,
    words: string | undefined,
  ])[] = [
    ["done", 303, undefined, undefined],
    ["nothing_to_change", 303, undefined, undefined],
    ["off", 303, undefined, undefined],
    [
      "refused",
      409,
      "Your plan was not changed",
      "Stripe, the payment provider, did not accept the change. Your account page shows your plan as Stripe last reported it.",
    ],
    [
      "not_reached",
      502,
      "Your plan was not changed",
      "No change was sent to Stripe, the payment provider. Check your account page, and try again in a few minutes if it is not as you want it.",
    ],
    [
      "not_confirmed",
      502,
      "Not confirmed yet",
      "Ambaron could not confirm the change with Stripe, the payment provider. Your account page shows your plan as Stripe last reported it, and it is updated when Stripe answers.",
    ],
  ];

  it("answer each outcome with the plan block or its panel, for the session's customer alone", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    for (const [path, method] of [
      ["/account/plan/cancel", "cancelAtPeriodEnd"],
      ["/account/plan/cancel-now", "cancelNow"],
      ["/account/plan/resume", "resume"],
    ] as const) {
      for (const [outcome, status, heading, words] of OUTCOMES) {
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
          expect(response.headers.get("location")).toBe("/account");
        } else {
          const html = await response.text();
          expect(response.headers.get("location")).toBe(null);
          expect(lead(html), outcome).toBe(words);
          expect(html).toContain(BACK);
          expect(html).toContain(`<title>${heading} | Ambaron</title>`);
          expect(html).toContain(`<h1 class="kt-signin__cardh1">${heading}</h1>`);
          expectSignedInNav(html, outcome);
          expect(html).not.toMatch(/<script/);
        }
      }
    }
  });
});

describe("a plan's checkout", () => {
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
    const response = await app.request(
      "/account/plan/checkout",
      form({ form: token, plan: "owner_small", term: "quarter" }, { cookie }),
    );
    expect(response.status).toBe(200);
    expectPrivate(response, "checkout");
    expect(response.headers.get("location")).toBe(null);
    const html = await response.text();
    expect(plans.calls).toEqual([["planCheckout", customerId, "owner_small", "quarter"]]);
    expect(html).toContain(`<title>${planName("owner_small")} | Ambaron</title>`);
    expect(html).toContain(`${planName("owner_small")}</h1>`);
    // The price is the setting's, 31 here.
    expect(lead(html)).toBe(
      "$31 every 3 months. You&#39;ll pay on Stripe&#39;s page, and you can cancel anytime on your account page.",
    );
    expect(html).toContain(
      '<a class="btn btn--lg btn--block" href="https://checkout.stripe.com/c/pay/cs_test_a1?x=1&amp;y=&quot;2&quot;&lt;b&gt;">Continue to payment</a>',
    );
    expect(html).not.toContain(url);
    expect(html).toContain(
      '<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>',
    );
    expectSignedInNav(html, "checkout");
    expect(html).not.toMatch(/<script|<form/);
    for (const spy of logged) {
      for (const call of spy.mock.calls) {
        expect(String(call.join(" "))).not.toMatch(/cs_test|checkout\.stripe/);
      }
      spy.mockRestore();
    }
  });

  it("asks for the plan and term the form names, and says each one's price and name", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    for (const [plan, term, words] of [
      ["owner_small", "quarter", "$31 every 3 months."],
      ["owner_small", "year", "$90 a year."],
      ["owner_household", "quarter", "$50 every 3 months."],
      ["owner_household", "year", "$150 a year."],
    ] as const) {
      plans.calls = [];
      const response = await app.request(
        "/account/plan/checkout",
        // A field that names another customer is not read.
        form({ form: token, plan, term, customer: "someone-else" }, { cookie }),
      );
      expect(response.status, `${plan} ${term}`).toBe(200);
      expect(plans.calls).toEqual([["planCheckout", customerId, plan, term]]);
      const html = await response.text();
      expect(html).toContain(`<h1 class="kt-signin__cardh1">${planName(plan)}</h1>`);
      expect(
        lead(html)?.startsWith(`${words} You&#39;ll pay on Stripe&#39;s page`),
        `${plan} ${term}`,
      ).toBe(true);
    }
  });

  it("sends the buyer back to the Plan view without asking for a checkout for a plan or term it does not know", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    plans.calls = [];
    for (const fields of <Record<string, string>[]>[
      {},
      { plan: "owner_small" },
      { term: "quarter" },
      { plan: "plus", term: "quarter" },
      { plan: "fleet", term: "quarter" },
      { plan: "free", term: "quarter" },
      { plan: "owner_small", term: "month" },
      { plan: "OWNER_SMALL", term: "quarter" },
      { plan: "owner_small ", term: "year" },
    ]) {
      const response = await app.request(
        "/account/plan/checkout",
        form({ form: token, ...fields }, { cookie }),
      );
      expect(response.status, JSON.stringify(fields)).toBe(303);
      expect(response.headers.get("location")).toBe("/account");
      expectPrivate(response, JSON.stringify(fields));
    }
    expect(plans.changes()).toEqual([]);
  });

  it("sends the buyer back to the Plan view without asking for a checkout while the owner plan is not on sale", async () => {
    const plans = new FakePlans();
    for (const over of [
      { ownerSales: false },
      { ownerSales: undefined },
      { planSettings: undefined },
    ]) {
      const app = site(plans, over);
      const { cookie, token } = await buyer(app);
      plans.calls = [];
      const response = await app.request(
        "/account/plan/checkout",
        form({ form: token, plan: "owner_small", term: "quarter" }, { cookie }),
      );
      expect(response.status, JSON.stringify(over)).toBe(303);
      expect(response.headers.get("location")).toBe("/account");
      expect(plans.changes()).toEqual([]);
    }
  });

  it("sends a buyer whose stored plan is a paid one back to the plan block without asking for a checkout", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, phone } = await buyer(app);
    for (const plan of ["owner_small", "owner_household", "fleet"] as const) {
      await setStoredPlan(await h.scopeFor(phone), plan);
      plans.calls = [];
      const response = await app.request(
        "/account/plan/checkout",
        form({ form: token, plan: "owner_household", term: "year" }, { cookie }),
      );
      expect(response.status, plan).toBe(303);
      expect(response.headers.get("location")).toBe("/account");
      expect(plans.changes()).toEqual([]);
    }
  });

  it("says on the checkout's panel the first payment's day the checkout itself holds, never one worked out from the grant", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, phone } = await buyer(app);
    const scope = await h.scopeFor(phone);
    const ends = await grantFor(scope, 60);
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ timezone: customers.timezone })
        .from(customers)
        .where(eq(customers.id, scope.customerId)),
    );
    const date = planDate(ends, h.clock.now(), String(row?.timezone));
    const url = "https://checkout.stripe.com/c/pay/cs_test_1";
    // The buyer is stored on Free and has the owner plan by the grant: the checkout is offered,
    // and its session takes the first payment at the grant's end.
    plans.checkout = { kind: "page", url, firstPaymentAt: ends };
    const response = await app.request(
      "/account/plan/checkout",
      form({ form: token, plan: "owner_small", term: "year" }, { cookie }),
    );
    expect(response.status).toBe(200);
    expect(lead(await response.text())).toBe(
      `$90 a year. Your first payment is on ${date}, when your 90 days from the Buying Pass end. You&#39;ll pay on Stripe&#39;s page, and you can cancel anytime on your account page.`,
    );
    // A session handed out that takes the first payment at once says no day, whatever the grant.
    plans.checkout = { kind: "page", url };
    const atOnce = await app.request(
      "/account/plan/checkout",
      form({ form: token, plan: "owner_small", term: "year" }, { cookie }),
    );
    expect(lead(await atOnce.text())).toBe(
      "$90 a year. You&#39;ll pay on Stripe&#39;s page, and you can cancel anytime on your account page.",
    );
  });

  it("says on the checkout's panel what the Buying Pass credit the session carries takes off the first bill", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    plans.checkout = {
      kind: "page",
      url: "https://checkout.stripe.com/c/pay/cs_test_2",
      creditCents: 3_000,
    };
    const family = await app.request(
      "/account/plan/checkout",
      form({ form: token, plan: "owner_household", term: "quarter" }, { cookie }),
    );
    expect(family.status).toBe(200);
    expect(lead(await family.text())).toBe(
      "$30 from your Buying Pass comes off your first bill. You&#39;ll pay $20 today, then $50 every 3 months. You can cancel anytime on your account page.",
    );
    // This site's Plus is $31 every 3 months, and so is the credit, as both are the one setting.
    plans.checkout = {
      kind: "page",
      url: "https://checkout.stripe.com/c/pay/cs_test_3",
      creditCents: 3_100,
    };
    const plus = await app.request(
      "/account/plan/checkout",
      form({ form: token, plan: "owner_small", term: "quarter" }, { cookie }),
    );
    expect(lead(await plus.text())).toBe(
      "$31 from your Buying Pass covers your first 3 months. Stripe asks for your card now. You&#39;ll pay $31 every 3 months after that. You can cancel anytime on your account page.",
    );
  });

  it("says on the checkout's panel for the household plan during a grant that the grant does not cover it and it is charged at once", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, phone } = await buyer(app);
    await grantFor(await h.scopeFor(phone), 60);
    const response = await app.request(
      "/account/plan/checkout",
      form({ form: token, plan: "owner_household", term: "quarter" }, { cookie }),
    );
    expect(response.status).toBe(200);
    expect(lead(await response.text())).toBe(
      `$50 every 3 months. Your 90 days from the Buying Pass cover ${planName("owner_small")} only, so you pay for this plan now. You&#39;ll pay on Stripe&#39;s page, and you can cancel anytime on your account page.`,
    );
  });

  it("sends a buyer whose payment Stripe is retrying back to the plan block, which offers no plan to buy, and makes no checkout", async () => {
    // The app's own billing and the stand-in provider, not the hand-made plans.
    const app = h.ambaron.http;
    const payments = h.ambaron.fakePayments;
    if (!payments) {
      throw new Error("the harness should have the stand-in payment provider");
    }
    const { cookie, token, customerId } = await buyer(app);
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    // The buyer is still stored Free: only the provider knows of the subscription, so the stored
    // plan cannot answer for the route, which has to ask, apply the answer and make no checkout.
    payments.present.set(cus, {
      plan: "owner_small",
      term: "quarter",
      providerSubscriptionId: "sub_retry9",
      status: "past_due",
    });
    const made = payments.checkoutsAsked.length;
    const response = await app.request(
      "/account/plan/checkout",
      form({ form: token, plan: "owner_household", term: "quarter" }, { cookie }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account");
    expect(payments.checkoutsAsked).toHaveLength(made);
    const page = await (await app.request("/account", { headers: { cookie } })).text();
    expect(page).toContain(`<h2 class="kt-account__planname">${planName("owner_small")}</h2>`);
    expect(page).toContain("Your last payment failed.");
    expect(page).not.toMatch(/>Get |action="\/account\/plan\/checkout"/);
  });

  it("answers a subscription already held and payments off with the account page, and a failure with its panel", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    const fields = { form: token, plan: "owner_small", term: "quarter" };
    for (const checkout of [{ kind: "has_subscription" }, { kind: "off" }] as const) {
      plans.checkout = checkout;
      const response = await app.request("/account/plan/checkout", form(fields, { cookie }));
      expect(response.status, checkout.kind).toBe(303);
      expect(response.headers.get("location")).toBe("/account");
    }
    plans.checkout = { kind: "failed" };
    const failed = await app.request("/account/plan/checkout", form(fields, { cookie }));
    expect(failed.status).toBe(502);
    const failedHtml = await failed.text();
    expect(failedHtml).toContain(
      '<h1 class="kt-signin__cardh1">The payment page did not open</h1>',
    );
    expect(lead(failedHtml)).toBe(
      "Ambaron could not open the payment page just now. Please try again in a few minutes.",
    );
    expectSignedInNav(failedHtml, "failed");
  });

  it("asks the provider again when Stripe sends the buyer back, and goes to the plan block whatever it answers", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, customerId } = await buyer(app);
    plans.calls = [];
    const back = await app.request("/account/plan/done?session_id=cs_test_1", {
      headers: { cookie },
    });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/account");
    expect(plans.calls).toEqual([["refresh", customerId]]);
    plans.throws.add("refresh");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await app.request("/account/plan/done", { headers: { cookie } });
    expect(failed.status).toBe(303);
    expect(failed.headers.get("location")).toBe("/account");
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
      "account: GET /account/plan/done failed (Error)",
    ]);
    logged.mockRestore();
    // The old paths of Plus are gone.
    for (const [path, init] of [
      ["/account/plus/done", { headers: { cookie } }],
      ["/account/plus", form({ form: "f".repeat(64) }, { cookie })],
    ] as const) {
      expect((await app.request(path, init)).status, path).toBe(404);
    }
  });
});

describe("the Buying Pass's free quarter", () => {
  const NOT_CONFIRMED_CHANGE =
    "Ambaron could not confirm the change with Stripe, the payment provider. Your account page shows your plan as Stripe last reported it, and it is updated when Stripe answers.";
  const OUTCOMES: readonly (readonly [
    CreditRedeemed,
    number,
    heading: string | undefined,
    words: string | undefined,
  ])[] = [
    [
      {
        kind: "granted",
        startsAt: new Date("2026-12-01T15:00:00Z"),
        endsAt: new Date("2027-03-01T15:00:00Z"),
      },
      303,
      undefined,
      undefined,
    ],
    [{ kind: "credited", cents: 2_900 }, 303, undefined, undefined],
    [{ kind: "none" }, 303, undefined, undefined],
    [{ kind: "plan_ending" }, 303, undefined, undefined],
    [
      { kind: "not_reached" },
      502,
      "Your plan was not changed",
      "No change was sent to Stripe, the payment provider. Check your account page, and try again in a few minutes if it is not as you want it.",
    ],
    [{ kind: "not_confirmed" }, 502, "Not confirmed yet", NOT_CONFIRMED_CHANGE],
  ];

  it("answers each outcome with the Plan view or its panel, for the session's customer alone", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    for (const [redeemed, status, heading, words] of OUTCOMES) {
      plans.calls = [];
      plans.redeemed = redeemed;
      // A field that names another customer or credit is not read.
      const response = await app.request(
        "/account/plan/free-quarter",
        form({ form: token, customer: "someone-else", credit: "cr_other" }, { cookie }),
      );
      expect(response.status, redeemed.kind).toBe(status);
      expectPrivate(response, redeemed.kind);
      expect(plans.calls).toEqual([["redeemCredit", customerId]]);
      if (words === undefined) {
        expect(response.headers.get("location"), redeemed.kind).toBe("/account");
      } else {
        const html = await response.text();
        expect(response.headers.get("location")).toBe(null);
        expect(lead(html), redeemed.kind).toBe(words);
        expect(html).toContain(BACK);
        expect(html).toContain(`<title>${heading} | Ambaron</title>`);
        expect(html).toContain(`<h1 class="kt-signin__cardh1">${heading}</h1>`);
        expectSignedInNav(html, redeemed.kind);
        expect(html).not.toMatch(/<script/);
      }
    }
  });

  it("is redeemed whether or not the owner plan is on sale: a free account needs no payment", async () => {
    const plans = new FakePlans();
    const app = site(plans, { ownerSales: false, planSettings: undefined });
    const { cookie, token, customerId } = await buyer(app);
    plans.calls = [];
    plans.redeemed = {
      kind: "granted",
      startsAt: new Date("2026-12-01T15:00:00Z"),
      endsAt: new Date("2027-03-01T15:00:00Z"),
    };
    const response = await app.request(
      "/account/plan/free-quarter",
      form({ form: token }, { cookie }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account");
    expect(plans.calls).toEqual([["redeemCredit", customerId]]);
  });

  it("is asked of billing by POST alone", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    plans.calls = [];
    const got = await app.request("/account/plan/free-quarter", { headers: { cookie } });
    expect(got.status).toBe(404);
    expectPrivate(got, "GET");
    expect(plans.calls).toEqual([]);
  });
});

describe("the card page", () => {
  it("is the one page behind a session with the card class's header and Stripe's fields", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId, phone } = await buyer(app);
    plans.calls = [];
    const response = await app.request("/account/card", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(CARD_CSP);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(plans.calls).toEqual([["cardSetup", customerId]]);
    const html = await response.text();
    // In the account's frame: the list of the three views, none of them marked, and over the
    // heading one way back, to the Plan view it was opened from.
    const nav = String(
      /<nav class="kt-account__nav" aria-label="Your account">([\s\S]*?)<\/nav>/.exec(html)?.[1],
    );
    expect([...nav.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1])).toEqual([
      "/account",
      "/account/vehicles",
      "/account/details",
      "/account/privacy",
    ]);
    expect(nav).not.toContain("aria-current");
    expect(html).toMatch(
      /<a class="kt-account__back" href="\/account"><svg [^>]*>[\s\S]*?<\/svg>Back<\/a>\n<h1 class="kt-account__title" id="card-title">Change your card<\/h1>/,
    );
    expect(html).not.toContain("Back to your account");
    // Nothing of the buyer's: no identity at the panel's foot, and not the number in any form.
    expect(html).not.toContain("kt-account__me");
    expect(html).not.toContain(`*${phone.slice(-4)}`);
    expect(html).not.toContain(phone.slice(2));
    expect(html).toContain(
      "The card fields below are Stripe's. Your card number goes to Stripe and never to Ambaron.",
    );
    expect(html).toContain(
      `<div class="kt-account__fields" id="card-fields" data-key="pk_test_123" data-secret="${SETUP_ID}_secret_abc">\n<p class="kt-account__desc" id="card-needs-script">${CARD_NEEDS_SCRIPT}</p>\n</div>`,
    );
    expect(html).toContain('<p class="kt-account__error" id="card-error" role="alert"></p>');
    expect(html).toContain(
      `<form id="card-form" method="post" action="/account/card/done">\n<input type="hidden" name="form" value="${token}">\n<input type="hidden" name="setup" value="${SETUP_ID}">`,
    );
    // Disabled as sent: card.js enables it once Stripe's fields say they are ready, so with script
    // off or Stripe not loaded it cannot post a set-up that was never confirmed.
    expect(html).toContain(
      '<button class="btn btn--lg btn--block" id="card-save" type="submit" disabled>Save card</button>',
    );
    expectSignedInNav(html, "card page");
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

  it("sends a buyer with no subscription, or with payments off, to the account page", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    for (const setup of [{ kind: "no_subscription" }, { kind: "off" }] as const) {
      plans.setup = setup;
      const response = await app.request("/account/card", { headers: { cookie } });
      expect(response.status, setup.kind).toBe(303);
      expect(response.headers.get("location")).toBe("/account");
      expectPrivate(response, setup.kind);
    }
  });

  it("answers a set-up that failed or threw with the card form's panel and the private class's header", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    plans.setup = { kind: "failed" };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await app.request("/account/card", { headers: { cookie } });
    plans.throws.add("cardSetup");
    const thrown = await app.request("/account/card", { headers: { cookie } });
    for (const [label, response] of [
      ["failed", failed],
      ["thrown", thrown],
    ] as const) {
      expect(response.status, label).toBe(502);
      expectPrivate(response, label);
      const html = await response.text();
      expect(html).toContain('<h1 class="kt-signin__cardh1">The card form did not open</h1>');
      expect(html).toContain("<title>The card form did not open | Ambaron</title>");
      expect(lead(html), label).toBe(
        "Ambaron could not open the card form just now. Please try again in a few minutes.",
      );
      expectSignedInNav(html, label);
      expect(html).not.toMatch(/provider words|4242|cus_secret|<script/);
    }
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
      "account: GET /account/card failed (Error)",
    ]);
    logged.mockRestore();
  });

  it("answers a reload whose last set-up was applied now with Card saved, and one still being confirmed with its panel, and makes no page", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    const CASES = [
      [
        { kind: "saved" },
        200,
        "Card saved",
        "Stripe saved the new card, and your plan is charged to it from now on.",
      ],
      [
        { kind: "pending" },
        502,
        "Not confirmed yet",
        "Ambaron could not confirm the new card with Stripe just now. If Stripe accepted it, Ambaron applies it when Stripe's confirmation arrives, and you do not need to enter it again.",
      ],
    ] as const;
    for (const [setup, status, heading, words] of CASES) {
      plans.setup = setup;
      const response = await app.request("/account/card", { headers: { cookie } });
      expect(response.status, setup.kind).toBe(status);
      expectPrivate(response, setup.kind);
      const html = await response.text();
      expect(html).toContain(`<h1 class="kt-signin__cardh1">${heading}</h1>`);
      expect(lead(html), setup.kind).toBe(words);
      expect(html).toContain(BACK);
      expectSignedInNav(html, setup.kind);
      expect(html).not.toMatch(/<script|card-fields/);
    }
  });

  it("answers a card page that fails to build with the card form's panel under the private class's header", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie } = await buyer(app);
    // As a deployment without js/card.js: the page cannot be built after the set-up was made.
    const broken = new Hono();
    registerEveryAnswersHeaders(broken);
    registerAccount(broken, {
      account: h.ambaron.account,
      baseUrl: BASE,
      plans,
      cardPage: () => {
        throw new Error("the site has no file js/card.js");
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await broken.request("/account/card", { headers: { cookie } });
    expect(response.status).toBe(502);
    expectPrivate(response, "a page that failed to build");
    expect(response.headers.get("content-security-policy")).not.toBe(CARD_CSP);
    const html = await response.text();
    expect(lead(html)).toBe(
      "Ambaron could not open the card form just now. Please try again in a few minutes.",
    );
    expect(html).not.toMatch(/<script|card\.js/);
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
      "account: GET /account/card failed (Error)",
    ]);
    logged.mockRestore();
  });

  it("gives the card class's header to the card page alone, never to any other answer of its path", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    plans.calls = [];
    // A HEAD is answered with the private header and makes no card set-up at the provider.
    const head = await app.request("/account/card", { method: "HEAD", headers: { cookie } });
    expect(head.status).toBe(200);
    expectPrivate(head, "HEAD");
    expect(plans.calls).toEqual([]);
    // An escaped spelling of the path reaches the same route once decoded: it is sent to the one
    // spelling, and makes no set-up.
    for (const spelling of ["/account/%63ard", "/account/c%61rd", "/account/%63%61%72%64"]) {
      const encoded = await app.request(spelling, { headers: { cookie } });
      expect(encoded.status, spelling).toBe(303);
      expect(encoded.headers.get("location"), spelling).toBe("/account/card");
      expectPrivate(encoded, spelling);
    }
    expect(plans.calls).toEqual([]);
    // A trailing slash is no route of ours, and a POST is a method the path does not take.
    const slash = await app.request("/account/card/", { headers: { cookie } });
    expect(slash.status).toBe(404);
    expectPrivate(slash, "trailing slash");
    const post = await app.request("/account/card", form({ form: token }, { cookie }));
    expect(post.status).toBe(404);
    expectPrivate(post, "POST");
    expect(plans.calls).toEqual([]);
    // A session read that throws on this path: the error's answer carries the private header.
    const throwing: Account = Object.create(h.ambaron.account);
    throwing.session = () => Promise.reject(new Error("the session store failed"));
    const broken = new Hono();
    registerEveryAnswersHeaders(broken);
    registerAccount(broken, { account: throwing, baseUrl: BASE, plans });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = await broken.request("/account/card", { headers: { cookie } });
    logged.mockRestore();
    expect(thrown.status).toBe(500);
    expectPrivate(thrown, "thrown session read");
    expect(plans.calls).toEqual([]);
    // The page itself still has the card header.
    const page = await app.request("/account/card", { headers: { cookie } });
    expect(page.headers.get("content-security-policy")).toBe(CARD_CSP);
  });
});

describe("the card page's form coming back", () => {
  it("answers each outcome with its panel", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token, customerId } = await buyer(app);
    const NOT_SAVED =
      "This card was not saved for your plan. To change the card, open the card page again.";
    const CASES: readonly (readonly [CardApplied, number, string, string | undefined])[] = [
      [
        "changed",
        200,
        "Card saved",
        "Stripe saved the new card, and your plan is charged to it from now on.",
      ],
      ["not_finished", 409, "The card was not changed", NOT_SAVED],
      ["refused", 409, "The card was not changed", NOT_SAVED],
      // Also a set-up Stripe is still confirming ("processing"), which is not a failure.
      [
        "not_confirmed",
        502,
        "Not confirmed yet",
        "Ambaron could not confirm the new card with Stripe just now. If Stripe accepted it, Ambaron applies it when Stripe's confirmation arrives, and you do not need to enter it again.",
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
        expect(response.headers.get("location")).toBe("/account");
      } else {
        const html = await response.text();
        expect(html).toContain(`<h1 class="kt-signin__cardh1">${heading}</h1>`);
        expect(html).toContain(`<title>${heading} | Ambaron</title>`);
        expect(lead(html)).toBe(words);
        expect(html).toContain(BACK);
        expectSignedInNav(html, applied);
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
      expectPrivate(response, String(setup));
      const html = await response.text();
      expect(html).toContain("Nothing was changed");
      // Back to the Plan view, where "Change card" is, as a signed-in buyer's page.
      expect(backLinks(html), String(setup)).toEqual(["/account"]);
      expectSignedInNav(html, String(setup));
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
  it("is answered with the route's own panel for an unknown outcome, never 'nothing was sent', and logged as one fixed line", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, token } = await buyer(app);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const NOT_CONFIRMED_CHANGE =
      "Ambaron could not confirm the change with Stripe, the payment provider. Your account page shows your plan as Stripe last reported it, and it is updated when Stripe answers.";
    for (const [path, fields, method, words] of [
      ["/account/plan/cancel", {}, "cancelAtPeriodEnd", NOT_CONFIRMED_CHANGE],
      ["/account/plan/cancel-now", {}, "cancelNow", NOT_CONFIRMED_CHANGE],
      ["/account/plan/resume", {}, "resume", NOT_CONFIRMED_CHANGE],
      [
        "/account/plan/checkout",
        { plan: "owner_small", term: "quarter" },
        "planCheckout",
        "Ambaron could not open the payment page just now. Please try again in a few minutes.",
      ],
      ["/account/plan/free-quarter", {}, "redeemCredit", NOT_CONFIRMED_CHANGE],
      [
        "/account/card/done",
        { setup: SETUP_ID },
        "applyCard",
        "Ambaron could not confirm the new card with Stripe just now. If Stripe accepted it, Ambaron applies it when Stripe's confirmation arrives, and you do not need to enter it again.",
      ],
    ] as const) {
      plans.throws.add(method);
      const response = await app.request(path, form({ form: token, ...fields }, { cookie }));
      expect(response.status, path).toBe(502);
      expectPrivate(response, path);
      const html = await response.text();
      expect(lead(html), path).toBe(words);
      expect(html).not.toMatch(/provider words|4242|cus_secret|no change was sent/i);
    }
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
      "account: POST /account/plan/cancel failed (Error)",
      "account: POST /account/plan/cancel-now failed (Error)",
      "account: POST /account/plan/resume failed (Error)",
      "account: POST /account/plan/checkout failed (Error)",
      "account: POST /account/plan/free-quarter failed (Error)",
      "account: POST /account/card/done failed (Error)",
    ]);
    // The account page itself still shows the plan as stored when the stored billing cannot be
    // read: nothing to press that needs the provider.
    plans.throws.add("planBilling");
    const page = await app.request("/account", { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<h2 class="kt-account__planname">Free</h2>');
    expect(html).not.toMatch(/provider words|>Get |action="\/account\/plan\/checkout"|Change card/);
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
    // Free, with payments connected and the owner plan on sale: the four "Get" buttons, each a
    // form with the session's token.
    const gets = [
      ...free.matchAll(
        /<form class="kt-account__actform" method="post" action="\/account\/plan\/checkout">\n<input type="hidden" name="form" value="([0-9a-f]{64})">\n<input type="hidden" name="plan" value="([a-z_]+)">\n<input type="hidden" name="term" value="([a-z]+)">\n<button class="btn(?: btn--line)? btn--sm" type="submit">([^<]*)<\/button>/g,
      ),
    ].map((m) => [m[1], m[2], m[3], m[4]]);
    const small = PLAN_NAMES.plans.owner_small;
    const household = PLAN_NAMES.plans.owner_household;
    expect(gets).toEqual([
      [token, "owner_small", "quarter", `Get ${small}, $31 every 3 months`],
      [token, "owner_small", "year", `Get ${small}, $90 a year`],
      [token, "owner_household", "quarter", `Get ${household}, $50 every 3 months`],
      [token, "owner_household", "year", `Get ${household}, $150 a year`],
    ]);
    expect(free).toContain('<div class="kt-account__card kt-account__plan" id="plan">');
    expect(free).not.toMatch(/<script/);
  });

  it("is read only by the Plan view: the Account and Privacy views ask billing nothing", async () => {
    const plans = new FakePlans();
    const app = site(plans);
    const { cookie, customerId } = await buyer(app);
    for (const [path, calls] of [
      ["/account", [["planBilling", customerId]]],
      ["/account/details", []],
      ["/account/privacy", []],
    ] as const) {
      plans.calls = [];
      const response = await app.request(path, { headers: { cookie } });
      expect(response.status, path).toBe(200);
      expect(plans.calls, path).toEqual(calls);
    }
  });
});

// card.js cannot meet Stripe here, so it is held to its limits by reading it, and run in a small
// hand-made document against a stand-in Stripe for each of its paths.
describe("the card page's script", () => {
  const script = readFileSync(`${SITE_FOLDER}js/card.js`, "utf8");
  const CHECK_CARD = "Check the card details, or use another card.";
  const NOT_CONFIRMED =
    "The card could not be confirmed just now. Load this page again to try once more.";
  const NOT_LOADED = "The card fields did not load. Load this page again.";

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
    make("card-needs-script").textContent = CARD_NEEDS_SCRIPT;
    const formNode = make("card-form");
    const button = make("card-save");
    // As the page sends it: disabled until Stripe's fields are ready.
    button.disabled = true;
    const problem = make("card-error");
    const document = { getElementById: (id: string) => nodes.get(id) ?? null };
    return { nodes, fields, form: formNode, button, problem, document };
  }

  /** How the stand-in's payment element behaves once mounted. */
  type Fields = "ready" | "loaderror" | "silent";

  /**
   * A stand-in Stripe whose payment element reports `fields` when mounted, and whose confirmSetup
   * answers `answer` (or throws, for "throw"), with every call it was given. `fails` names a step
   * that throws instead.
   */
  function stripe(answer: unknown, fields: Fields = "ready", fails?: "Stripe" | "elements") {
    const calls: unknown[][] = [];
    const Stripe = (key: string) => {
      calls.push(["Stripe", key]);
      if (fails === "Stripe") throw new Error("Stripe's own words");
      return {
        elements: (options: { clientSecret: string }) => {
          calls.push(["elements", options.clientSecret]);
          if (fails === "elements") throw new Error("Stripe's own words");
          return {
            create: (kind: string) => {
              calls.push(["create", kind]);
              const handlers: Record<string, () => void> = {};
              return {
                on: (event: string, handler: () => void) => {
                  calls.push(["on", event]);
                  handlers[event] = handler;
                },
                mount: (node: Node) => {
                  calls.push(["mount", node.id]);
                  if (fields !== "silent") handlers[fields]?.();
                },
              };
            },
          };
        },
        confirmSetup: (options: { redirect: string; elements: unknown }) => {
          calls.push(["confirmSetup", options.redirect, options.elements !== undefined]);
          if (answer === "throw") throw new Error("Stripe's own words");
          return Promise.resolve(answer);
        },
      };
    };
    return { Stripe, calls };
  }

  /** Runs the script in the page, then presses Save card (when it is enabled) and waits. */
  async function run(Stripe: unknown) {
    const p = page();
    runInNewContext(script, { document: p.document, window: Stripe ? { Stripe } : {} });
    const enabledBeforePress = !p.button.disabled;
    let prevented = 0;
    const submit = p.form.listeners.submit;
    if (submit && enabledBeforePress) {
      submit({ preventDefault: () => (prevented += 1) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return { ...p, prevented, hasListener: submit !== undefined, enabledBeforePress };
  }

  it("puts the load sentence in the script sentence's place, and keeps Save card disabled, when Stripe.js did not load", async () => {
    // card.js ran, so script is on: the sentence that blames script would be false.
    for (const [label, Stripe] of [
      ["no Stripe", undefined],
      ["not a function", { not: "a function" }],
    ] as const) {
      const p = await run(Stripe);
      expect(p.hasListener, label).toBe(false);
      expect(p.nodes.get("card-needs-script")?.textContent, label).toBe(NOT_LOADED);
      expect(p.button.disabled, label).toBe(true);
      expect(p.form.submitted, label).toBe(0);
      expect(p.problem.textContent, label).toBe("");
    }
    // With the sentence already gone, the load sentence is said in the error's place instead.
    const p = page();
    p.nodes.delete("card-needs-script");
    runInNewContext(script, { document: p.document, window: {} });
    expect(p.problem.textContent).toBe(NOT_LOADED);
    expect(p.button.disabled).toBe(true);
  });

  it("removes the sentence about script and enables Save card only when the fields say they are ready", async () => {
    const silent = await run(stripe({ setupIntent: { status: "succeeded" } }, "silent").Stripe);
    // Mounted, but Stripe has not said its fields are drawn.
    expect(silent.nodes.get("card-needs-script")?.textContent).toBe(CARD_NEEDS_SCRIPT);
    expect(silent.enabledBeforePress).toBe(false);
    expect(silent.form.submitted).toBe(0);
    const ready = await run(stripe({ setupIntent: { status: "succeeded" } }).Stripe);
    expect(ready.nodes.has("card-needs-script")).toBe(false);
    expect(ready.enabledBeforePress).toBe(true);
  });

  it("puts the load sentence in the script sentence's place when the fields could not load, and keeps Save card disabled", async () => {
    for (const [label, stand] of [
      ["loaderror", stripe({}, "loaderror")],
      ["Stripe throws", stripe({}, "ready", "Stripe")],
      ["elements throws", stripe({}, "ready", "elements")],
    ] as const) {
      const p = await run(stand.Stripe);
      expect(p.nodes.get("card-needs-script")?.textContent, label).toBe(NOT_LOADED);
      expect(p.button.disabled, label).toBe(true);
      expect(p.form.submitted, label).toBe(0);
      expect(JSON.stringify(p.problem.textContent)).not.toMatch(/own words/);
    }
  });

  it("mounts Stripe's fields, and posts the form once Stripe says the set-up succeeded or is being confirmed", async () => {
    for (const status of ["succeeded", "processing"]) {
      const { Stripe, calls } = stripe({ setupIntent: { status } });
      const p = await run(Stripe);
      expect(calls).toEqual([
        ["Stripe", "pk_test_123"],
        ["elements", "seti_1_secret_x"],
        ["create", "payment"],
        ["on", "ready"],
        ["on", "loaderror"],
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

  it("says in fixed words to check the card, and lets the buyer try again", async () => {
    for (const type of ["card_error", "validation_error"]) {
      const { Stripe } = stripe({
        error: { type, message: "<b>Your card was declined</b> by the bank" },
      });
      const p = await run(Stripe);
      expect(p.form.submitted).toBe(0);
      expect(p.button.disabled).toBe(false);
      expect(p.problem.textContent).toBe(CHECK_CARD);
    }
  });

  it("says in fixed words that the card could not be confirmed for any other answer, a throw among them", async () => {
    for (const answer of [
      { error: { type: "api_connection_error", message: "Stripe's own words" } },
      { setupIntent: { status: "requires_payment_method" } },
      {},
      null,
      "throw",
    ]) {
      const { Stripe } = stripe(answer);
      const p = await run(Stripe);
      expect(p.form.submitted, JSON.stringify(answer)).toBe(0);
      expect(p.button.disabled).toBe(false);
      expect(p.problem.textContent).toBe(NOT_CONFIRMED);
    }
  });
});
