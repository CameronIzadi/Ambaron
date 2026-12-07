// The Buying Pass's free quarter on the Plan view (docs/account.md, "The account page"): the line
// and the one button that start it, the line that says it waits while a paid plan is set to end, the
// line while it is being taken off a payment, and the grant's line once it is a plan. Drawn first as
// functions of the view, then once through the app: a free buyer with an open credit presses the
// button and is on the plan for fewer cars until the grant's end.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AccountView,
  accountPage,
  BILLING_OFF,
  CREDIT_PENDING_LINE,
  creditCardFirstLine,
  creditCheckoutLine,
  creditHeldLine,
  creditLine,
  creditUsedLine,
  creditWaitsLine,
  firstPaymentLine,
  grantLine,
  planDate,
} from "../src/account/account-page.js";
import type { PlanFacts } from "../src/account/account-view.js";
import { checkoutLead } from "../src/account/plan-pages.js";
import type { PlanBilling } from "../src/billing/plan-management.js";
import { planName } from "../src/billing/plan-names.js";
import type { Database } from "../src/db/client.js";
import { passCredits, passes, planGrants } from "../src/db/schema/pass.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { says, searchScript } from "./search-helpers.js";

const TOKEN = "f".repeat(64);
const NOW = new Date("2026-12-01T15:00:00Z");
const TIMEZONE = "America/New_York";
/** The day an open credit lapses in these views, six months on. */
const LAPSES = new Date("2027-06-01T15:00:00Z");
const LAPSES_DATE = "June 1, 2027";

const PRICES: PlanFacts["prices"] = {
  owner_small: { quarter: 29, year: 89 },
  owner_household: { quarter: 49, year: 149 },
};
const FREE: PlanFacts = {
  plan: "free",
  stored: "free",
  grantEndsAt: undefined,
  credit: { kind: "none" },
  prices: PRICES,
  carsUsed: 0,
  carsMax: 5,
  carsCovered: 0,
  carsFrom: 1,
  texting: false,
  searchesMax: 1,
  searchesRunning: 0,
  checksPerDay: 1,
  textsUsed: 0,
  textsAllowed: 30,
};
const PAID: PlanFacts = {
  ...FREE,
  plan: "owner_small",
  stored: "owner_small",
  carsMax: 5,
  carsCovered: 2,
  texting: true,
  searchesMax: 5,
  checksPerDay: 2,
  textsAllowed: 150,
};
const OPEN: PlanFacts["credit"] = { kind: "open", id: "cr-1", passId: "pass-1", lapsesAt: LAPSES };
const PENDING: PlanFacts["credit"] = {
  kind: "pending",
  id: "cr-1",
  passId: "pass-1",
  lapsesAt: LAPSES,
};

const view = (over: Partial<AccountView> = {}): AccountView => ({
  maskedPhone: "+*******0142",
  email: "name@example.com",
  google: { state: "off" },
  signedInByGoogle: false,
  improvementOn: true,
  formToken: TOKEN,
  plan: FREE,
  searchesKept: 0,
  timezone: TIMEZONE,
  now: NOW,
  billing: BILLING_OFF,
  ...over,
});
/** Stored billing of a buyer paying every 3 months at the provider. */
const paying = (over: Partial<PlanBilling> = {}): PlanBilling => ({
  connected: true,
  hasProviderCustomer: true,
  status: "active",
  endsAtPeriodEnd: false,
  periodEndsAt: new Date("2026-12-28T15:00:00Z"),
  term: "quarter",
  cardForm: true,
  checking: false,
  ...over,
});

/** The one form that starts the free quarter, with the session's token. */
const START_FORM = `<form class="kt-account__actform" method="post" action="/account/plan/free-quarter">
<input type="hidden" name="form" value="${TOKEN}">
<button class="btn btn--sm" type="submit">Start 90 days of ${planName("owner_small")}</button>
</form>`;

/** The words of every solid button in the Plan view's card. */
function solidButtons(html: string): string[] {
  return [...html.matchAll(/<button class="btn btn--sm" type="submit">([^<]*)<\/button>/g)].map(
    (m) => m[1] ?? "",
  );
}

/** The block's one sentence, unescaped back to the words. */
function blockLine(html: string, words: string): boolean {
  return html.includes(
    `<p class="kt-account__desc">${words.replaceAll("&", "&amp;").replaceAll("'", "&#39;")}</p>`,
  );
}

describe("the free quarter's sentences", () => {
  it("says over the plans that only the plan the grant covers waits for its end", () => {
    expect(firstPaymentLine("March 1, 2027")).toBe(
      `If you choose ${planName("owner_small")} now, your first payment is on March 1, 2027, when your 90 days of ${planName("owner_small")} end. ${planName("owner_household")} is charged in full when you choose it, and your 90 days of ${planName("owner_small")} don't come off it.`,
    );
    // With a second pass's credit, which comes off the larger plan's first bill.
    expect(firstPaymentLine("March 1, 2027", 2_900)).toBe(
      `If you choose ${planName("owner_small")} now, your first payment is on March 1, 2027, when your 90 days of ${planName("owner_small")} end. If you choose ${planName("owner_household")}, it's charged when you choose it, and $29 from your Buying Pass comes off its first bill.`,
    );
  });

  it("offers a free account the quarter itself, with nothing about a payment", () => {
    expect(creditLine({ date: LAPSES_DATE, paidCents: undefined })).toBe(
      `Your Buying Pass comes with 90 days of ${planName("owner_small")}. Start them anytime before ${LAPSES_DATE}.`,
    );
  });

  it("offers the credit off a plan's first bill, says when a checkout holds it, and says when it was used", () => {
    expect(creditCheckoutLine(3_000)).toBe(
      `Or choose a plan and $30 from your Buying Pass comes off your first bill. That uses your 90 days of ${planName("owner_small")}.`,
    );
    expect(creditHeldLine(3_000)).toBe(
      `Your $30 from the Buying Pass is set aside for the checkout you opened. If you start your 90 days of ${planName("owner_small")} here instead, that checkout is canceled.`,
    );
    expect(creditUsedLine(3_000)).toBe("$30 from your Buying Pass came off your first bill.");
  });

  it("says on the checkout's panel what comes off the first bill, what is paid today and after", () => {
    const cancel = "You can cancel anytime on your account page.";
    expect(checkoutLead({ priceDollars: 50, term: "quarter", creditDollars: 30 })).toBe(
      `$30 from your Buying Pass comes off your first bill. You'll pay $20 today, then $50 every 3 months. ${cancel}`,
    );
    expect(checkoutLead({ priceDollars: 150, term: "year", creditDollars: 30 })).toBe(
      `$30 from your Buying Pass comes off your first bill. You'll pay $120 today, then $150 a year. ${cancel}`,
    );
    expect(checkoutLead({ priceDollars: 90, term: "year", creditDollars: 30 })).toBe(
      `$30 from your Buying Pass comes off your first bill. You'll pay $60 today, then $90 a year. ${cancel}`,
    );
    // The first bill is all of it: no day is said.
    expect(checkoutLead({ priceDollars: 30, term: "quarter", creditDollars: 30 })).toBe(
      `$30 from your Buying Pass covers your first 3 months. Stripe asks for your card now. You'll pay $30 every 3 months after that. ${cancel}`,
    );
  });

  it("tells a buyer who pays what comes off their next bill, at the smaller plan's quarterly price", () => {
    expect(creditLine({ date: LAPSES_DATE, paidCents: 2_900 })).toBe(
      `Your Buying Pass comes with 90 days of ${planName("owner_small")}. Start them anytime until ${LAPSES_DATE}, and $29 comes off your next bill.`,
    );
    expect(creditLine({ date: LAPSES_DATE, paidCents: 3_100 })).toContain(
      ", and $31 comes off your next bill.",
    );
  });

  it("tells a buyer whose plan is set to end that the quarter waits, and how it is taken", () => {
    expect(creditWaitsLine(LAPSES_DATE)).toBe(
      `Your Buying Pass comes with 90 days of ${planName("owner_small")}, yours to start until ${LAPSES_DATE}. Keep your plan and they come off your next bill, or start them here once your plan ends.`,
    );
    expect(CREDIT_PENDING_LINE).toBe(
      `Ambaron is adding your 90 days of ${planName("owner_small")} from the Buying Pass. Once that's confirmed, they come off your next bill.`,
    );
    expect(grantLine("March 1, 2027")).toBe(
      `90 days of ${planName("owner_small")} from your Buying Pass, until March 1, 2027.`,
    );
  });
});

describe("the free quarter on the Plan view", () => {
  it("shows nothing of it when there is no credit and no grant", () => {
    const html = accountPage(view());
    expect(html).not.toMatch(/90 days of|\/account\/plan\/free-quarter/i);
  });

  it("offers a free account the quarter with one button, whether or not payments are connected", () => {
    for (const billing of [BILLING_OFF, paying({ hasProviderCustomer: false })]) {
      const html = accountPage(view({ plan: { ...FREE, credit: OPEN }, billing }));
      expect(blockLine(html, creditLine({ date: LAPSES_DATE, paidCents: undefined }))).toBe(true);
      expect(html).not.toContain("comes off your next bill");
      expect(html).toContain(START_FORM);
    }
  });

  it("offers a buyer who pays the $29 off their next bill, with the same button", () => {
    const html = accountPage(view({ plan: { ...PAID, credit: OPEN }, billing: paying() }));
    expect(blockLine(html, creditLine({ date: LAPSES_DATE, paidCents: 2_900 }))).toBe(true);
    expect(html).toContain(", and $29 comes off your next bill.");
    expect(html).toContain(START_FORM);
    // The figure is the smaller plan's quarterly price as the settings give it.
    const dearer = accountPage(
      view({
        plan: {
          ...PAID,
          credit: OPEN,
          prices: { ...PRICES, owner_small: { quarter: 31, year: 95 } },
        },
        billing: paying(),
      }),
    );
    expect(dearer).toContain(", and $31 comes off your next bill.");
  });

  it("tells a buyer whose paid plan is set to end that the quarter waits, with no button", () => {
    const html = accountPage(
      view({ plan: { ...PAID, credit: OPEN }, billing: paying({ endsAtPeriodEnd: true }) }),
    );
    expect(blockLine(html, creditWaitsLine(LAPSES_DATE))).toBe(true);
    expect(html).not.toContain('action="/account/plan/free-quarter"');
  });

  it("tells a buyer whose last payment failed to change their card first, with no button, free or paying", () => {
    expect(creditCardFirstLine(LAPSES_DATE)).toBe(
      `Your Buying Pass comes with 90 days of ${planName("owner_small")}, yours to start until ${LAPSES_DATE}. Your last payment didn't go through, so change your card first, then start them here.`,
    );
    for (const [plan, status] of [
      [PAID, "past_due"],
      [FREE, "unpaid"],
    ] as const) {
      const html = accountPage(
        view({ plan: { ...plan, credit: OPEN }, billing: paying({ status }) }),
      );
      expect(blockLine(html, creditCardFirstLine(LAPSES_DATE)), status).toBe(true);
      expect(html, status).not.toContain('action="/account/plan/free-quarter"');
    }
  });

  it("says the quarter is being checked while that is pending, with no button", () => {
    for (const plan of [
      { ...PAID, credit: PENDING },
      { ...FREE, credit: PENDING },
    ]) {
      const html = accountPage(view({ plan, billing: paying() }));
      expect(blockLine(html, CREDIT_PENDING_LINE), plan.stored).toBe(true);
      expect(html).not.toContain('action="/account/plan/free-quarter"');
      expect(html).not.toContain(creditLine({ date: LAPSES_DATE, paidCents: undefined }));
    }
  });

  /** Stored billing of a buyer bound at the provider with no subscription. */
  const free = (over: Partial<PlanBilling> = {}): PlanBilling =>
    paying({ status: "none", term: null, periodEndsAt: undefined, ...over });

  it("offers a free buyer the credit off a plan's first bill over the Get buttons, after the 90 days' own offer", () => {
    const html = accountPage(
      view({ plan: { ...FREE, credit: OPEN }, billing: free(), ownerSales: true }),
    );
    const offer = creditLine({ date: LAPSES_DATE, paidCents: undefined });
    expect(blockLine(html, offer)).toBe(true);
    expect(blockLine(html, creditCheckoutLine(2_900))).toBe(true);
    expect(html).toContain(START_FORM);
    const order = [
      html.indexOf(offer),
      html.indexOf("Or choose a plan"),
      html.indexOf('action="/account/plan/checkout"'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // One button is solid, the one that starts the 90 days; every Get button is outlined.
    expect(solidButtons(html)).toEqual([`Start 90 days of ${planName("owner_small")}`]);
    expect(html.match(/<button class="btn btn--line btn--sm" type="submit">Get /g)).toHaveLength(4);
    // Without the credit the solid one is Plus every 3 months.
    const plain = accountPage(view({ plan: FREE, billing: free(), ownerSales: true }));
    expect(solidButtons(plain)).toEqual([`Get ${planName("owner_small")}, $29 every 3 months`]);
    // Not without the plans on sale, nor beside a credit that lapses within the half hour.
    expect(accountPage(view({ plan: { ...FREE, credit: OPEN }, billing: free() }))).not.toContain(
      "Or choose a plan",
    );
    const soon = { ...OPEN, lapsesAt: new Date(NOW.getTime() + 30 * 60_000) };
    expect(
      accountPage(view({ plan: { ...FREE, credit: soon }, billing: free(), ownerSales: true })),
    ).not.toContain("Or choose a plan");
  });

  it("says the credit is set aside for an open checkout, and keeps the button that starts the 90 days", () => {
    const html = accountPage(
      view({
        plan: { ...FREE, credit: OPEN },
        billing: free({ creditHeld: true }),
        ownerSales: true,
      }),
    );
    expect(blockLine(html, creditHeldLine(2_900))).toBe(true);
    expect(html).toContain(START_FORM);
    expect(html).not.toContain("Or choose a plan");
    expect(html).not.toContain(creditLine({ date: LAPSES_DATE, paidCents: undefined }));
  });

  it("says under a paid plan that the credit came off its first bill, through the first billing period only", () => {
    const line = `<p class="kt-account__planline">${creditUsedLine(2_900)}</p>`;
    const recent = new Date(NOW.getTime() - 86_400_000);
    expect(
      accountPage(view({ plan: { ...PAID, creditUsedAt: recent }, billing: paying() })),
    ).toContain(line);
    const old = new Date("2026-08-15T15:00:00Z");
    expect(
      accountPage(view({ plan: { ...PAID, creditUsedAt: old }, billing: paying() })),
    ).not.toContain(line);
    expect(
      accountPage(
        view({ plan: { ...PAID, creditUsedAt: old }, billing: paying({ term: "year" }) }),
      ),
    ).toContain(line);
    expect(
      accountPage(view({ plan: { ...FREE, creditUsedAt: recent }, billing: free() })),
    ).not.toContain(line);
  });

  it("names the plan a live grant gives and the day it ends, on an account stored as Free", () => {
    const ends = new Date("2027-03-01T15:00:00Z");
    const html = accountPage(
      view({ plan: { ...FREE, plan: "owner_small", carsMax: 2, grantEndsAt: ends } }),
    );
    expect(html).toContain(`<h2 class="kt-account__planname">${planName("owner_small")}</h2>`);
    expect(html).toContain(grantLine("March 1, 2027"));
    expect(html).not.toContain("Ambaron Free");
    expect(html).not.toContain('action="/account/plan/free-quarter"');
  });
});

describe("the free quarter through the app", () => {
  let database: Database;
  let h: Harness;
  beforeAll(async () => {
    database = await freshDatabase();
    h = harness(database, { script: searchScript({}) });
  });
  afterAll(async () => {
    await database.close();
  });

  const COOKIE = "__Host-ambaron_session";
  function form(fields: Record<string, string>, headers: Record<string, string> = {}) {
    return {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    };
  }

  it("turns a free buyer's open credit into a grant of the plan for fewer cars, by one press", async () => {
    const phone = "+12025557301";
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
    const scope = await h.scopeFor(phone);

    // A pass of the buyer's that carries a credit, lapsing in six months.
    const lapsesAt = new Date(Date.now() + 182 * 86_400_000);
    await systemRun(h.ambaron.db, async (tx) => {
      const [pass] = await tx
        .insert(passes)
        .values({
          customerId: scope.customerId,
          provider: "stand-in",
          providerSessionId: "cs_pass_credit_1",
          offeredAt: new Date(),
          status: "ended",
          endReason: "checkout_expired",
          endedAt: new Date(),
        })
        .returning({ id: passes.id });
      await tx.insert(passCredits).values({
        customerId: scope.customerId,
        passId: String(pass?.id),
        grantedAt: new Date(),
        lapsesAt,
      });
    });
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ timezone: customers.timezone })
        .from(customers)
        .where(eq(customers.id, scope.customerId)),
    );
    const timezone = String(row?.timezone);

    const before = await (await h.ambaron.http.request("/account", { headers: { cookie } })).text();
    expect(before).toContain('<h2 class="kt-account__planname">Free</h2>');
    const line = creditLine({
      date: planDate(lapsesAt, h.clock.now(), timezone),
      paidCents: undefined,
    });
    expect(blockLine(before, line)).toBe(true);
    const token = String(
      /action="\/account\/plan\/free-quarter">\n<input type="hidden" name="form" value="([0-9a-f]{64})">/.exec(
        before,
      )?.[1],
    );
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // Without the session's token nothing is redeemed.
    const refused = await h.ambaron.http.request(
      "/account/plan/free-quarter",
      form({ form: "0".repeat(64) }, { cookie }),
    );
    expect(refused.status).toBe(403);
    const none = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(planGrants).where(eq(planGrants.customerId, scope.customerId)),
    );
    expect(none).toEqual([]);

    const pressed = await h.ambaron.http.request(
      "/account/plan/free-quarter",
      form({ form: token }, { cookie }),
    );
    expect(pressed.status).toBe(303);
    expect(pressed.headers.get("location")).toBe("/account");

    const grants = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ plan: planGrants.plan, endsAt: planGrants.endsAt })
        .from(planGrants)
        .where(eq(planGrants.customerId, scope.customerId)),
    );
    expect(grants).toHaveLength(1);
    expect(grants[0]?.plan).toBe("owner_small");
    const after = await (await h.ambaron.http.request("/account", { headers: { cookie } })).text();
    expect(after).toContain(`<h2 class="kt-account__planname">${planName("owner_small")}</h2>`);
    expect(after).toContain(
      grantLine(planDate(grants[0]?.endsAt ?? new Date(0), h.clock.now(), timezone)),
    );
    expect(after).not.toContain('action="/account/plan/free-quarter"');

    // A second press finds nothing to redeem and changes nothing.
    const again = await h.ambaron.http.request(
      "/account/plan/free-quarter",
      form({ form: token }, { cookie }),
    );
    expect(again.status).toBe(303);
    const still = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(planGrants).where(eq(planGrants.customerId, scope.customerId)),
    );
    expect(still).toHaveLength(1);
  });
});
