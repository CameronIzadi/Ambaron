// The buyer's account as the design draws it (docs/account.md, "The account page"): three views,
// each a page of its own in one frame with a list at the left. Plan at /account (the plan, the
// month's use of it, and one line on how a search is started or changed), Account at
// /account/details (the phone and email, the ways in and signing out) and Privacy at
// /account/privacy (the switch). No view shows a search's words or a car: a buyer's searches are
// counted and nothing more. Every buyer here is made by texting and signed in through the texted
// link, and every search is saved, and paused, through the real tools.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AccountView,
  accountDetailsPage,
  accountPage,
  accountPrivacyPage,
  BILLING_OFF,
  barStep,
  CHANGE_SEARCH_LINE,
  CHANGE_SEARCH_WEB_LINE,
  CHECKING_LINE,
  NO_SEARCHES_LINE,
  NO_SEARCHES_WEB_LINE,
  NO_SEARCHES_WEB_LINK_WORDS,
  PAST_DUE_LINE,
  planDate,
  planHeading,
  RETRYING_LINE,
  RETRYING_LINE_WITH_CARD,
  SEARCHES_LINK,
  SIGNIN_BY_LINK,
  verifiedByGoogle,
} from "../src/account/account-page.js";
import { type PlanFacts, readAccountView } from "../src/account/account-view.js";
import type { GoogleAccountView } from "../src/account/google-types.js";
import { GOOGLE_START } from "../src/account/pages.js";
import { monthStartOnClock, textsRunSince } from "../src/billing/meter.js";
import type { PlanBilling } from "../src/billing/plan-management.js";
import { PLAN_NAMES, planName } from "../src/billing/plan-names.js";
import type { Database } from "../src/db/client.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import { customers, listings, type Plan, type SearchStatus, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { placesTaken } from "../src/searches/store.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, setCard } from "./helpers.js";
import {
  CRV,
  carsOf,
  lastOutput,
  once,
  onceWith,
  says,
  searchesOf,
  searchScript,
} from "./search-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const COOKIE = "__Host-ambaron_session";
const RAV4 = { postal_code: "33101", makes: ["Toyota"], models: ["RAV4"] };

/**
 * The three views this file draws, in the list's order: where each is, its word in the list, its tab
 * title and its heading. The list has a fourth, Cars, between Plan and Account (LIST), whose page has
 * a test file of its own (test/account-cars.test.ts).
 */
const VIEWS = [
  { path: "/account", words: "Plan", title: "Your plan", heading: "Plan" },
  { path: "/account/details", words: "Account", title: "Your account", heading: "Account" },
  { path: "/account/privacy", words: "Privacy", title: "Privacy settings", heading: "Privacy" },
] as const;

/** The account's list, in its order. */
const LIST = [
  { path: "/account", words: "Plan" },
  { path: "/account/vehicles", words: "Vehicles" },
  { path: "/account/details", words: "Account" },
  { path: "/account/privacy", words: "Privacy" },
] as const;

/** The search the script's "pause the cr-v" pauses, set by the test before it says so. */
let toPause = "";

function buyerHarness(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    settings,
    script: searchScript({
      "find me a cr-v": once("save_search", CRV),
      "find me a rav4": once("save_search", RAV4),
      "pause the cr-v": onceWith("pause_search", () => ({ search_id: toPause })),
    }),
  });
}

let phones = 0;
/** A number the sign-in form takes: the harness's own start with 555, which is no area code. */
function usPhone(): string {
  phones += 1;
  return `+1202555${String(phones).padStart(4, "0")}`;
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

/** Signs a customer in through the texted link and returns the cookie their browser would send. */
async function signIn(h: Harness, phone: string): Promise<string> {
  await h.ambaron.http.request("/signin", form({ phone }));
  await h.ambaron.account.settled();
  const token = h.messaging
    .bodies(phone)
    .flatMap((body) => [
      ...body.matchAll(/https:\/\/ambaron\.test\/sign-in-link\/([A-Za-z0-9_-]+)/g),
    ])
    .map((match) => String(match[1]))
    .at(-1);
  const tapped = await h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" });
  expect(tapped.status).toBe(303);
  const value = new RegExp(`${COOKIE}=([^;]+)`).exec(tapped.headers.get("set-cookie") ?? "")?.[1];
  expect(value).toBeDefined();
  return `${COOKIE}=${value}`;
}

/** One view as the buyer's browser is served it, held to the private pages' headers. */
async function viewHtml(h: Harness, cookie: string, path: string): Promise<string> {
  const response = await h.ambaron.http.request(path, { headers: { cookie } });
  expect(response.status, path).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
  return response.text();
}

/** The Plan view. */
function accountHtml(h: Harness, cookie: string): Promise<string> {
  return viewHtml(h, cookie, "/account");
}

/** The three views, in the list's order. */
function everyView(h: Harness, cookie: string): Promise<string[]> {
  return Promise.all(VIEWS.map((view) => viewHtml(h, cookie, view.path)));
}

/** Writes the buyer's stored plan as the owner, as billing would from the provider's answer. */
async function setStoredPlan(h: Harness, scope: Scope, plan: Plan): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, scope.customerId)),
  );
}

/** A buyer who has texted "hi" and been answered, and the scope of their customer. */
async function greeted(h: Harness): Promise<{ phone: string; scope: Scope }> {
  const phone = usPhone();
  await says(h, phone, "hi");
  return { phone, scope: await h.scopeFor(phone) };
}

/** The cars shown for a search. */
async function shownCars(h: Harness, searchId: string) {
  return (await carsOf(h, searchId)).filter((car) => car.status === "shown");
}

/** The month's texts as the allowance gate counts them, read in the buyer's scope. */
function textsThisMonth(h: Harness, scope: Scope): Promise<number> {
  return scope.run(async (tx) => {
    const [buyer] = await tx.select({ timezone: customers.timezone }).from(customers).limit(1);
    return textsRunSince(tx, {
      since: monthStartOnClock(h.clock.now(), buyer?.timezone ?? "America/New_York"),
    });
  });
}

/** A tile of the plan card for a label, as written. */
function figureRow(label: string, used: number, of: number): string {
  return `<p class="kt-account__tlabel">${label}</p>\n<p class="kt-account__fig"><b>${used}</b> of ${of}</p>`;
}

/** Every line under the plan card on a page, in its words. */
function underLines(html: string): string[] {
  return [...html.matchAll(/<p class="kt-account__under">([\s\S]*?)<\/p>/g)]
    .filter((m) => !String(m[1]).startsWith("<a "))
    .map((m) => String(m[1]).replace(/<[^>]*>/g, ""));
}

/** The words of every link to the search page under the plan card. */
function searchPageLinks(html: string): string[] {
  return [...html.matchAll(/<a class="kt-link" href="\/account\/search">([^<]*)<\/a>/g)].map((m) =>
    String(m[1]),
  );
}

/** The account's list of views: each link's address, whether it is marked open, and its word. */
function listOf(html: string): { href: string; current: boolean; words: string }[] {
  const start = html.indexOf('<nav class="kt-account__nav" aria-label="Your account">');
  expect(start).toBeGreaterThan(-1);
  const nav = html.slice(start, html.indexOf("</nav>", start));
  return [
    ...nav.matchAll(/<a href="([^"]*)"( aria-current="page")?>[\s\S]*?<span>([^<]*)<\/span><\/a>/g),
  ].map((m) => ({ href: String(m[1]), current: m[2] !== undefined, words: String(m[3]) }));
}

/** Who is signed in, at the foot of the panel. */
function identityIn(html: string): string {
  const start = html.indexOf('<div class="kt-account__me">');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</aside>", start));
}

// The account's own part of the page: the bar's panel and the footer's columns of links are the
// site's and are on every page (a link to the home page's Buying Pass section in each).
const aboveFooter = (html: string): string =>
  html.slice(html.indexOf("</header>"), html.indexOf("<footer"));

describe("the Plan view of a buyer on Free", () => {
  it("shows the plan, its cars and the running search's place, and one line on changing a search", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    // A second search is refused by the tool at the plan's limit, and the page says so too.
    await says(h, phone, "find me a rav4");
    expect(lastOutput(h).error).toMatch(/plan allows 1 running search/);

    const html = await accountHtml(h, await signIn(h, phone));
    expect(html).toContain("<title>Your plan | Ambaron</title>");
    expect(html).toContain('<h1 class="kt-account__title" id="account-title">Plan</h1>');
    expect(html).toContain('<h2 class="kt-account__planname">Free</h2>');
    expect(html).toContain(
      '<p class="kt-account__plansub">One saved search, checked once a day</p>',
    );
    // The owner plan is not on sale here (OWNER_SALES is off by default): nothing on the view
    // offers it, and nothing says why.
    expect(html).not.toMatch(/action="\/account\/plan\/checkout"|>Get |not on sale/);
    expect(html).not.toMatch(/manage plan|cancel plan|keep plan|change card|Plus/i);
    // Free does not text: no tile counts texts, and no note says alerts are not counted.
    expect(html).not.toContain("Texts this month");
    expect(html).not.toContain("Alerts are not counted");
    expect(html).toContain(figureRow("Vehicles", 0, 5));
    expect(html).toContain(figureRow("Running searches", 1, 1));
    // The garage's count is the buyer's own cars, read in their scope.
    await scope.run((tx) =>
      tx.insert(householdCars).values({
        customerId: scope.customerId,
        modelYear: 2019,
        make: "Honda",
        model: "Civic",
        entered: "typed",
      }),
    );
    expect(await accountHtml(h, await signIn(h, phone))).toContain(figureRow("Vehicles", 1, 5));
    expect(html).toContain(
      '<p class="kt-account__tlabel">Listing checks</p>\n<p class="kt-account__fig kt-account__fig--plain"><b>Once a day</b></p>',
    );
    expect(underLines(html)).toEqual([CHANGE_SEARCH_WEB_LINE]);
    expect(html).not.toContain("<img");
    // No form on the view: the switch is on Privacy, and signing out on Account.
    expect(html.match(/<form /g)).toBeNull();
    expect(html).not.toContain('action="/account/improve"');
    expect(html).not.toContain('action="/signout"');
    // No Buying Pass, and nothing of the deletion: "Your data" is the Account view's last block
    // (test/account-delete.test.ts).
    expect(aboveFooter(html)).not.toMatch(/Buying Pass|free quarter/);
    expect(html).not.toMatch(/Delete my data|\/account\/delete/);
  });

  it("offers the four plans and terms, each a form of its own, while the owner plan is on sale", async () => {
    const h = buyerHarness({ OWNER_SALES: "on" });
    const { phone } = await greeted(h);
    const html = await accountHtml(h, await signIn(h, phone));
    const forms = [
      ...html.matchAll(
        /<form class="kt-account__actform" method="post" action="\/account\/plan\/checkout">\n<input type="hidden" name="form" value="[0-9a-f]{64}">\n<input type="hidden" name="plan" value="([a-z_]+)">\n<input type="hidden" name="term" value="([a-z]+)">\n<button class="(btn(?: btn--line)? btn--sm)" type="submit">([^<]*)<\/button>\n<\/form>/g,
      ),
    ].map((m) => [m[1], m[2], m[4], m[3]]);
    const small = PLAN_NAMES.plans.owner_small;
    const household = PLAN_NAMES.plans.owner_household;
    // One button is solid, Plus every 3 months, as on the pricing page; the others are outlined.
    expect(forms).toEqual([
      ["owner_small", "quarter", `Get ${small}, $30 every 3 months`, "btn btn--sm"],
      ["owner_small", "year", `Get ${small}, $90 a year`, "btn btn--line btn--sm"],
      [
        "owner_household",
        "quarter",
        `Get ${household}, $50 every 3 months`,
        "btn btn--line btn--sm",
      ],
      ["owner_household", "year", `Get ${household}, $150 a year`, "btn btn--line btn--sm"],
    ]);
    // No sentence of a first payment's day: no plan came with a Buying Pass.
    expect(html).not.toContain("your first payment is on");
  });
});

describe("the Plan view of a buyer who pays", () => {
  it("shows the plan and its limits, the month's texts, and counts a paused search as kept and not running", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await setStoredPlan(h, scope, "owner_small");
    await says(h, phone, "find me a cr-v");
    // The test's clock stands still unless moved: the second search is made a minute later.
    h.clock.advanceMinutes(1);
    await says(h, phone, "find me a rav4");
    const [crv] = await searchesOf(h, scope);
    toPause = String(crv?.id);
    await says(h, phone, "pause the cr-v");
    expect((await searchesOf(h, scope)).map((row) => row.status)).toEqual(["paused", "active"]);

    const html = await accountHtml(h, await signIn(h, phone));
    expect(html).toContain(`<h2 class="kt-account__planname">${planName("owner_small")}</h2>`);
    // No customer of the payment provider on record, so no term: what the plan is for, alone,
    // and nothing to press. The garage's count, and what the plan covers of it.
    expect(html).toContain('<p class="kt-account__plansub">For one or two vehicles.</p>');
    expect(html).toContain('<p class="kt-account__tnote">Plus covers 2 vehicles</p>');
    expect(html).not.toMatch(/<form |manage plan|Cancel plan|Keep plan|Change card|Renews on/);
    // Four texts were answered by a model. A paused search takes no place under the limit.
    expect(await textsThisMonth(h, scope)).toBe(4);
    expect(html).toContain(figureRow("Texts this month", 4, 150));
    expect(html).toContain("Alerts don't count, and reaching the limit doesn't stop them.");
    expect(await scope.run((tx) => placesTaken(tx))).toBe(1);
    expect(html).toContain(figureRow("Running searches", 1, 5));
    // The most cars kept: the free plan's number, or the plan's own when that is higher.
    expect(html).toContain(figureRow("Vehicles", 0, 5));
    expect(html).toContain(
      '<p class="kt-account__fig kt-account__fig--plain"><b>Twice a day</b></p>',
    );
    expect(underLines(html)).toEqual([CHANGE_SEARCH_LINE]);
    // Neither search is shown, running or paused.
    expect(html).not.toMatch(/Toyota RAV4|Honda CR-V|Watching|Paused/);
  });

  it("counts the texts of the buyer's calendar month, as the allowance gate does", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await setStoredPlan(h, scope, "owner_household");
    await says(h, phone, "find me a cr-v");
    await says(h, phone, "thanks");
    expect(await textsThisMonth(h, scope)).toBe(3);
    const first = await accountHtml(h, await signIn(h, phone));
    expect(first).toContain(`<h2 class="kt-account__planname">${planName("owner_household")}</h2>`);
    expect(first).toContain(figureRow("Texts this month", 3, 150));
    expect(first).toContain(figureRow("Vehicles", 0, 5));

    // The clock passes midnight on the first, where the buyer is: a new month starts at none.
    // 2026-12-01 05:00 UTC is midnight in Miami.
    h.clock.advanceMinutes((Date.parse("2026-12-01T05:00:30Z") - h.clock.now().getTime()) / 60_000);
    expect(await textsThisMonth(h, scope)).toBe(0);
    const december = await accountHtml(h, await signIn(h, phone));
    expect(december).toContain(figureRow("Texts this month", 0, 150));
    expect(december).toContain(
      'aria-label="0 of 150 texts used this month"><span class="kt-account__w0">',
    );
  });
});

describe("the line under the plan card", () => {
  it("tells a buyer with no search how to start one", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    const html = await accountHtml(h, await signIn(h, phone));
    expect(underLines(html)).toEqual([NO_SEARCHES_WEB_LINE]);
    // Free does not text, so the line points to the search page, its words the link, and the
    // separate "Your searches" link is not drawn beside it.
    expect(html).toContain(
      '<p class="kt-account__under">No searches yet. Save the car you want on your <a class="kt-link" href="/account/search">searches page</a>.</p>',
    );
    expect(searchPageLinks(html)).toEqual([NO_SEARCHES_WEB_LINK_WORDS]);
    expect(html).toContain(figureRow("Running searches", 0, 1));
  });

  it("tells a buyer with a running search how to change it", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const html = await accountHtml(h, await signIn(h, phone));
    expect(underLines(html)).toEqual([CHANGE_SEARCH_WEB_LINE]);
    expect(html).toContain(
      '<p class="kt-account__under">To change, pause, or stop a search, open your searches.</p>',
    );
    expect(searchPageLinks(html)).toEqual([SEARCHES_LINK]);
  });

  it("tells a buyer whose only search is paused how to change it, with no search running", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const [crv] = await searchesOf(h, scope);
    toPause = String(crv?.id);
    await says(h, phone, "pause the cr-v");
    expect((await searchesOf(h, scope)).map((row) => row.status)).toEqual(["paused"]);
    const html = await accountHtml(h, await signIn(h, phone));
    expect(underLines(html)).toEqual([CHANGE_SEARCH_WEB_LINE]);
    expect(html).toContain(figureRow("Running searches", 0, 1));
  });

  it("counts a search whose read-back is still on its way as running, and never says there is no search beside it", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    const cookie = await signIn(h, phone);
    let during: string | undefined;
    h.messaging.whileSending = async (message) => {
      if (message.body.startsWith("Watching for:") && during === undefined) {
        during = await accountHtml(h, cookie);
      }
    };
    await says(h, phone, "find me a cr-v");
    h.messaging.whileSending = undefined;
    // While the read-back was with the provider the search was pending: it took its place, as
    // the search tools count places, and the buyer had not yet been told of it.
    expect(during).toBeDefined();
    expect(during).toContain(figureRow("Running searches", 1, 1));
    expect(underLines(String(during))).toEqual([CHANGE_SEARCH_WEB_LINE]);
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const after = await accountHtml(h, cookie);
    expect(underLines(after)).toEqual([CHANGE_SEARCH_WEB_LINE]);
    expect(after).toContain(figureRow("Running searches", 1, 1));
  });

  it("is on the Plan view alone, once", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const [plan, details, privacy] = await everyView(h, await signIn(h, phone));
    expect(underLines(String(plan))).toHaveLength(1);
    for (const html of [details, privacy]) {
      expect(html).not.toContain("kt-account__under");
      expect(html).not.toContain(CHANGE_SEARCH_LINE);
      expect(html).not.toContain(NO_SEARCHES_LINE);
    }
  });
});

describe("what readAccountView counts of the buyer's searches", () => {
  /** Writes a search of the buyer's as the owner, in the given state, and reads the view's count. */
  async function keptWith(statuses: SearchStatus[]): Promise<number> {
    const h = buyerHarness();
    const { scope } = await greeted(h);
    await systemRun(h.ambaron.db, async (tx) => {
      for (const status of statuses) {
        await tx.insert(searches).values({
          customerId: scope.customerId,
          status,
          makes: ["Honda"],
          postalCode: "33101",
        });
      }
    });
    const facts = await scope.run((tx) =>
      readAccountView(tx, {
        customerId: scope.customerId,
        now: h.clock.now(),
        plans: h.ambaron.config,
      }),
    );
    expect(facts).toBeDefined();
    // The view hands the page a count and nothing of any search.
    expect(Object.keys(facts ?? {})).not.toContain("searches");
    return Number(facts?.searchesKept);
  }

  it("counts none for a buyer with no search", async () => {
    expect(await keptWith([])).toBe(0);
  });

  it("counts a running search and a paused one", async () => {
    expect(await keptWith(["active"])).toBe(1);
    expect(await keptWith(["paused"])).toBe(1);
    expect(await keptWith(["active", "paused", "paused"])).toBe(3);
  });

  it("counts a search still waiting for its read-back, as the places taken do", async () => {
    expect(await keptWith(["pending"])).toBe(1);
    expect(await keptWith(["pending", "active", "paused"])).toBe(3);
  });

  it("does not count an ended or a replaced search", async () => {
    expect(await keptWith(["ended", "replaced"])).toBe(0);
    expect(await keptWith(["ended", "active", "replaced", "pending"])).toBe(2);
  });

  it("never counts another buyer's searches", async () => {
    const h = buyerHarness();
    const mine = await greeted(h);
    const theirs = await greeted(h);
    await systemRun(h.ambaron.db, async (tx) => {
      for (const status of ["active", "paused", "active"] as const) {
        await tx.insert(searches).values({
          customerId: theirs.scope.customerId,
          status,
          makes: ["Toyota"],
          postalCode: "33101",
        });
      }
      await tx.insert(searches).values({
        customerId: mine.scope.customerId,
        status: "active",
        makes: ["Honda"],
        postalCode: "33101",
      });
    });
    const read = (scope: Scope) =>
      scope.run((tx) =>
        readAccountView(tx, {
          customerId: scope.customerId,
          now: h.clock.now(),
          plans: h.ambaron.config,
        }),
      );
    expect((await read(mine.scope))?.searchesKept).toBe(1);
    expect((await read(theirs.scope))?.searchesKept).toBe(3);
  });
});

describe("what no view shows", () => {
  it("never shows a search's words or a car, on any view", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    const cars = await shownCars(h, String(search?.id));
    expect(cars.length).toBeGreaterThan(0);
    // The read-back's own words, as the buyer was texted them.
    const readBack = h.messaging.bodies(phone).find((body) => body.startsWith("Watching for:"));
    expect(readBack?.split("\n").slice(0, 2)).toEqual([
      "Watching for: Honda CR-V.",
      "Within 50 miles of 33101.",
    ]);
    const cookie = await signIn(h, phone);
    const shown = cars.flatMap((car) => [
      [car.year, car.make, car.model].filter(Boolean).join(" "),
      `$${Number(car.price).toLocaleString("en-US")}`,
      String(car.dealerCity),
    ]);
    for (const html of await everyView(h, cookie)) {
      for (const words of [
        "Watching for",
        "Honda CR-V",
        "Within 50 miles",
        "33101",
        "Cars you asked Ambaron to find",
        // The old page's car and search blocks, by their classes (kt-account__card is the frame's).
        'kt-account__car"',
        "kt-account__carname",
        "kt-account__search",
        "kt-account__ask",
        ...shown,
      ]) {
        expect(aboveFooter(html), words).not.toContain(words);
      }
    }

    // Marked values, some with markup in them, in the search's fields, its wishes and a car: none
    // reaches a page, escaped or not. Written as the owner: the desk and the tools would clean
    // such values before storing them.
    const nasty = `<script>alert("x")</script>'&`;
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(searches)
        .set({ wishes: `qqwish ${nasty}`, makes: [`qqmake ${nasty}`], postalCode: "qqzip" })
        .where(eq(searches.id, String(search?.id)));
      await tx
        .update(listings)
        .set({ trim: `qqtrim ${nasty}`, dealerCity: `qqtown ${nasty}` })
        .where(eq(listings.searchId, String(search?.id)));
    });
    for (const html of await everyView(h, cookie)) {
      expect(html).not.toMatch(/qq(wish|make|zip|trim|town)/);
      expect(html).not.toContain("<script");
      expect(html).not.toContain("&lt;script&gt;");
    }
  });

  it("never holds anything of another buyer's", async () => {
    const h = buyerHarness();
    const marked = async (tag: string) => {
      const { phone, scope } = await greeted(h);
      await says(h, phone, "find me a cr-v");
      await setCard(scope, { email: `${tag}mail@example.com` });
      return { phone, tag };
    };
    const a = await marked("qqalpha");
    const b = await marked("qqbravo");
    for (const [me, other] of [
      [a, b],
      [b, a],
    ] as const) {
      for (const html of await everyView(h, await signIn(h, me.phone))) {
        // The buyer's own address, at least in the frame, written breakable before its "@".
        expect(html).toContain(`${me.tag}mail<wbr>@example.com`);
        expect(html).toContain(me.phone.slice(-4));
        expect(html).not.toContain(other.tag);
        expect(html).not.toContain(other.phone.slice(-4));
      }
    }
  });

  it("escapes a hostile email in the rows and in the frame, on every view", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    const nasty = `<script>alert("x")</script>'&`;
    const escaped = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;";
    await setCard(scope, { email: `mail ${nasty}@example.com` });
    const [plan, details, privacy] = await everyView(h, await signIn(h, phone));
    for (const html of [plan, details, privacy]) {
      expect(html).not.toContain("<script");
      expect(html).not.toContain('alert("x")');
      expect(identityIn(String(html))).toContain(
        `<span class="kt-account__email">mail ${escaped}<wbr>@example.com</span>`,
      );
    }
    // The Email row is the Account view's.
    expect(details).toContain(
      `<span class="kt-account__value kt-account__email">mail ${escaped}@example.com</span>`,
    );
  });

  it("has no script and no inline style on any view, and loads nothing from another host", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const pages = await everyView(h, await signIn(h, phone));
    for (const [index, html] of pages.entries()) {
      const path = VIEWS[index]?.path;
      expect(html, path).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
      // Every address on the page is the app's own: a path, never another host. The cars' photos
      // and pages are on the stand-in's hosts, and none of them is written.
      const addresses = [...html.matchAll(/\s(?:href|src|action|srcset)="([^"]*)"/g)].map((match) =>
        String(match[1]),
      );
      expect(addresses.length, path).toBeGreaterThan(0);
      for (const address of addresses) {
        expect(address, path).toMatch(/^\/(?!\/)/);
      }
      expect(html, path).not.toMatch(/https?:|\/\/|ambaron\.test|url\(/i);
      expect(html, path).not.toContain("<img");
      const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
      expect(
        sheets.some((sheet) => /^\/assets\/account\.[0-9a-f]{10}\.css$/.test(String(sheet))),
        path,
      ).toBe(true);
    }
  });
});

describe("the frame of the served views", () => {
  it("serves each view in the frame with its own title, heading and item marked", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    const pages = await everyView(h, await signIn(h, phone));
    for (const [index, view] of VIEWS.entries()) {
      const html = String(pages[index]);
      expect(html).toContain(`<title>${view.title} | Ambaron</title>`);
      expect(html).toContain(
        `<h1 class="kt-account__title" id="account-title">${view.heading}</h1>`,
      );
      expect(listOf(html)).toEqual(
        LIST.map((one) => ({ href: one.path, current: one.path === view.path, words: one.words })),
      );
      // A buyer made by texting has no email on file: the frame shows the masked phone alone.
      expect(identityIn(html)).toContain(
        `<p class="kt-account__mename">+*******${phone.slice(-4)}</p>`,
      );
    }
  });
});

describe("the Account view of a buyer with no email", () => {
  it("says there is no email on file, and shows the masked phone alone in the frame", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    const html = await viewHtml(h, await signIn(h, phone), "/account/details");
    expect(html).toContain(
      '<p class="kt-account__name">Email</p>\n<span class="kt-account__value">(no email on file)</span>',
    );
    expect(html).not.toContain("Not verified");
    expect(html).toContain(
      `<p class="kt-account__name">Phone</p>\n<span class="kt-account__value kt-account__value--mono">+*******${phone.slice(-4)}</span>`,
    );
    expect(html).toContain(
      `Signed in as <span class="kt-account__mono">+*******${phone.slice(-4)}</span>`,
    );
    const identity = identityIn(html);
    expect(identity).toContain(`<p class="kt-account__mename">+*******${phone.slice(-4)}</p>`);
    expect(identity).not.toContain("kt-account__mesub");
    expect(html).not.toContain(phone.slice(2));
  });

  it("ends with Your data and its link to the page that deletes (test/account-delete.test.ts)", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    const html = await viewHtml(h, await signIn(h, phone), "/account/details");
    const sections = [...html.matchAll(/<section class="kt-account__sec"[^>]*id="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(sections.at(-1)).toBe("delete");
    expect(html).toContain('<h2 class="kt-account__h" id="account-delete">Your data</h2>');
    expect(html.match(/href="\/account\/delete"/g)).toHaveLength(1);
  });
});

describe("the switch and the session", () => {
  it("turns the use of the buyer's conversations off and on through the Privacy view's form, which comes back to it", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    const cookie = await signIn(h, phone);
    const offAt = async () =>
      (
        await systemRun(h.ambaron.db, (tx) =>
          tx
            .select({ offAt: customers.improvementOffAt })
            .from(customers)
            .where(eq(customers.id, scope.customerId)),
        )
      )[0]?.offAt;

    const before = await viewHtml(h, cookie, "/account/privacy");
    const switchForm =
      /<form class="kt-account__switchrow" method="post" action="\/account\/improve">([\s\S]*?)<\/form>/.exec(
        before,
      )?.[1];
    expect(switchForm).toBeDefined();
    const token = /name="form" value="([0-9a-f]{64})"/.exec(String(switchForm))?.[1];
    expect(String(switchForm)).toContain('<input type="hidden" name="use" value="off">');
    expect(String(switchForm)).toContain(
      '<button class="kt-account__switch kt-account__switch--on" type="submit" aria-describedby="improve-name improve-desc"><span class="sr">Turn off</span>',
    );
    expect(await offAt()).toBe(null);

    const off = await h.ambaron.http.request(
      "/account/improve",
      form({ form: String(token), use: "off" }, { cookie }),
    );
    expect(off.status).toBe(303);
    expect(off.headers.get("location")).toBe("/account/privacy");
    expect(await offAt()).not.toBe(null);
    // The next request shows the present state: nothing is cached.
    const after = await viewHtml(h, cookie, "/account/privacy");
    expect(after).toContain('action="/account/improve"');
    // The buyer's own account is on this page: the footer does not call anything an example.
    expect(after).not.toContain("illustrative examples");
    expect(after).toContain(`${String.fromCharCode(0xa9)} 2026 Ambaron.</p>`);
    expect(after).toContain('<input type="hidden" name="use" value="on">');
    expect(after).toContain(
      '<button class="kt-account__switch" type="submit" aria-describedby="improve-name improve-desc"><span class="sr">Turn on</span>',
    );

    const on = await h.ambaron.http.request(
      "/account/improve",
      form({ form: String(token), use: "on" }, { cookie }),
    );
    expect(on.status).toBe(303);
    expect(on.headers.get("location")).toBe("/account/privacy");
    expect(await offAt()).toBe(null);
  });

  it("refuses the switch's form without its token or with a word it does not know, and sends the buyer back to Privacy", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    const cookie = await signIn(h, phone);
    const token = /name="form" value="([0-9a-f]{64})"/.exec(
      await viewHtml(h, cookie, "/account/privacy"),
    )?.[1];
    for (const fields of [
      { form: "0".repeat(64), use: "off" },
      { form: String(token), use: "maybe" },
    ]) {
      const refused = await h.ambaron.http.request("/account/improve", form(fields, { cookie }));
      expect(refused.status).toBe(403);
      const html = await refused.text();
      expect(html).toContain('<a class="btn btn--lg btn--block" href="/account/privacy">');
    }
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ offAt: customers.improvementOffAt })
        .from(customers)
        .where(eq(customers.id, scope.customerId)),
    );
    expect(row?.offAt).toBe(null);
  });

  it("signs out from the Account view, and every view then needs a session", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    const without: Record<string, string>[] = [{}, { cookie: `${COOKIE}=${"n".repeat(43)}` }];
    for (const view of VIEWS) {
      for (const headers of without) {
        const response = await h.ambaron.http.request(view.path, { headers });
        expect(response.status, view.path).toBe(303);
        expect(response.headers.get("location")).toBe("/signin");
        expect(await response.text()).not.toContain(phone.slice(-4));
      }
    }
    const cookie = await signIn(h, phone);
    const details = await viewHtml(h, cookie, "/account/details");
    // Signing out is the Account view's: Plan and Privacy have no such form.
    expect(details).toContain('<form class="kt-account__way" method="post" action="/signout">');
    for (const path of ["/account", "/account/privacy"]) {
      expect(await viewHtml(h, cookie, path)).not.toContain('action="/signout"');
    }
    // A refused sign-out goes back to the Account view, and leaves the session as it was.
    const refused = await h.ambaron.http.request(
      "/signout",
      form({ form: "0".repeat(64) }, { cookie }),
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(
      '<a class="btn btn--lg btn--block" href="/account/details">',
    );
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(200);

    const out = await h.ambaron.http.request(
      "/signout",
      form({ form: String(/name="form" value="([0-9a-f]{64})"/.exec(details)?.[1]) }, { cookie }),
    );
    expect(out.status).toBe(303);
    for (const view of VIEWS) {
      const response = await h.ambaron.http.request(view.path, { headers: { cookie } });
      expect(response.status, view.path).toBe(303);
      expect(response.headers.get("location")).toBe("/signin");
    }
  });
});

describe("the views as functions of their view", () => {
  /** The four prices as the settings' defaults give them. */
  const PRICES: PlanFacts["prices"] = {
    owner_small: { quarter: 29, year: 89 },
    owner_household: { quarter: 49, year: 149 },
  };
  /** A buyer on Free, with no grant and no credit. */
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
    searchesRunning: 1,
    checksPerDay: 1,
    textsUsed: 12,
    textsAllowed: 30,
  };
  const view = (over: Partial<AccountView> = {}): AccountView => ({
    maskedPhone: "+*******0142",
    email: "name@example.com",
    google: { state: "off" },
    signedInByGoogle: false,
    improvementOn: true,
    formToken: "f".repeat(64),
    plan: FREE,
    searchesKept: 0,
    timezone: "America/New_York",
    now: new Date("2026-12-01T15:00:00Z"),
    billing: BILLING_OFF,
    ...over,
  });
  const PAGES = [accountPage, accountDetailsPage, accountPrivacyPage] as const;

  it("draws the bar in steps of five, empty only at none and full only at the allowance", () => {
    expect(barStep(0, 30)).toBe(0);
    expect(barStep(1, 150)).toBe(5);
    expect(barStep(12, 30)).toBe(40);
    expect(barStep(29, 30)).toBe(95);
    expect(barStep(30, 30)).toBe(100);
    expect(barStep(34, 30)).toBe(100);
    expect(accountPage(view({ plan: { ...FREE, texting: true } }))).toContain(
      '<div class="kt-account__bar" role="img" aria-label="12 of 30 texts used this month"><span class="kt-account__w40"></span></div>',
    );
    // The cars' tile is drawn the same way.
    expect(accountPage(view({ plan: { ...FREE, carsUsed: 1, carsMax: 5 } }))).toContain(
      '<div class="kt-account__bar" role="img" aria-label="1 of 5 vehicles"><span class="kt-account__w20"></span></div>',
    );
  });

  it("draws the texts' tile and its note only for a buyer who may text", () => {
    const free = accountPage(view());
    expect(free).not.toContain("Texts this month");
    expect(free).not.toContain("Alerts are not counted");
    const texting = accountPage(view({ plan: { ...FREE, texting: true } }));
    expect(texting).toContain(
      '<p class="kt-account__tlabel">Texts this month</p>\n<p class="kt-account__fig"><b>12</b> of 30</p>',
    );
    expect(texting).toContain(
      "<p class=\"kt-account__note\">Alerts don't count, and reaching the limit doesn't stop them.</p>",
    );
    // Four tiles are laid out two by two, then in one row; three stay in one row.
    expect(free).toContain('<div class="kt-account__tiles">');
    expect(texting).toContain('<div class="kt-account__tiles kt-account__tiles--four">');
    // The cars' tile is first, whatever the plan.
    for (const html of [free, texting]) {
      expect(html).toMatch(
        /<div class="kt-account__tiles( kt-account__tiles--four)?">\n<div class="kt-account__tile">\n<p class="kt-account__tlabel">Vehicles<\/p>/,
      );
    }
  });

  it("writes the plan's line from its limits, with the price of the term paid for", () => {
    const paid: PlanFacts = {
      ...FREE,
      plan: "owner_small",
      stored: "owner_small",
      prices: { ...PRICES, owner_small: { quarter: 31, year: 95 } },
      carsCovered: 2,
      texting: true,
      searchesMax: 3,
      searchesRunning: 0,
      checksPerDay: 3,
      textsUsed: 0,
      textsAllowed: 200,
    };
    const billing = (term: PlanBilling["term"]): PlanBilling => ({
      ...BILLING_OFF,
      connected: true,
      hasProviderCustomer: true,
      status: "active",
      term,
    });
    const quarter = accountPage(view({ plan: paid, billing: billing("quarter") }));
    expect(quarter).toContain(
      '<p class="kt-account__plansub">For one or two vehicles. $31 every 3 months.</p>',
    );
    expect(quarter).toContain(
      '<p class="kt-account__fig kt-account__fig--plain"><b>3 times a day</b></p>',
    );
    expect(accountPage(view({ plan: paid, billing: billing("year") }))).toContain(
      '<p class="kt-account__plansub">For one or two vehicles. $95 a year.</p>',
    );
    // No term known: what the plan is for, alone.
    expect(accountPage(view({ plan: paid, billing: billing(null) }))).toContain(
      '<p class="kt-account__plansub">For one or two vehicles.</p>',
    );
    // A plan the Buying Pass's free quarter gave is not paid for: what it is for, alone, whatever
    // term is stored.
    expect(
      accountPage(view({ plan: { ...paid, stored: "free" }, billing: billing("quarter") })),
    ).toContain('<p class="kt-account__plansub">For one or two vehicles.</p>');
    // Free's line is the limits alone.
    expect(accountPage(view())).toContain(
      '<p class="kt-account__plansub">One saved search, checked once a day</p>',
    );
  });

  it("names each plan in the card's heading", () => {
    for (const plan of ["free", "owner_small", "owner_household", "fleet"] as const) {
      const html = accountPage(view({ plan: { ...FREE, plan, stored: plan } }));
      expect(html, plan).toContain(`<h2 class="kt-account__planname">${planHeading(plan)}</h2>`);
    }
    expect(planHeading("free")).toBe("Free");
    expect(planHeading("owner_small")).toBe(planName("owner_small"));
    expect(planHeading("owner_household")).toBe(planName("owner_household"));
  });

  it("chooses the line under the plan card by the count of searches kept, on the Plan view alone", () => {
    expect(underLines(accountPage(view({ searchesKept: 0 })))).toEqual([NO_SEARCHES_WEB_LINE]);
    expect(underLines(accountPage(view({ searchesKept: 3 })))).toEqual([CHANGE_SEARCH_WEB_LINE]);
    // The count is the line's only input: what is running does not choose it.
    expect(
      underLines(
        accountPage(view({ searchesKept: 0, plan: { ...view().plan, searchesRunning: 1 } })),
      ),
    ).toEqual([NO_SEARCHES_WEB_LINE]);
    for (const searchesKept of [0, 3]) {
      for (const page of [accountDetailsPage, accountPrivacyPage]) {
        expect(underLines(page(view({ searchesKept })))).toEqual([]);
      }
    }
  });

  describe("the frame", () => {
    it("lists the four views in order on every view, with only the open one marked", () => {
      for (const [index, page] of PAGES.entries()) {
        const html = page(view());
        expect(listOf(html)).toEqual(
          LIST.map((one) => ({
            href: one.path,
            current: one.path === VIEWS[index]?.path,
            words: one.words,
          })),
        );
        expect(html.match(/aria-current="page"/g)?.length).toBeGreaterThan(0);
        // Inside the list, exactly one item is marked.
        const nav = html.slice(
          html.indexOf('<nav class="kt-account__nav"'),
          html.indexOf("</nav>", html.indexOf('<nav class="kt-account__nav"')),
        );
        expect(nav.match(/aria-current="page"/g)).toHaveLength(1);
      }
    });

    it("shows who is signed in: the address breakable before its last @, and the masked phone under it", () => {
      for (const page of PAGES) {
        expect(identityIn(page(view()))).toBe(
          `<div class="kt-account__me">
<span class="kt-account__avatar" aria-hidden="true">N</span>
<div class="kt-account__meid">
<p class="kt-account__mename"><span class="kt-account__email">name<wbr>@example.com</span></p>
<p class="kt-account__mesub"><span class="kt-account__mono">+*******0142</span></p>
</div>
</div>
</div>
`,
        );
      }
      // The break is before the last "@" only.
      expect(identityIn(accountPage(view({ email: "a@b@example.com" })))).toContain(
        '<span class="kt-account__email">a@b<wbr>@example.com</span>',
      );
    });

    it("shows the phone alone, with a plain mark, when there is no email", () => {
      for (const page of PAGES) {
        const identity = identityIn(page(view({ email: undefined })));
        expect(identity).toContain('<p class="kt-account__mename">+*******0142</p>');
        expect(identity).toMatch(/<span class="kt-account__avatar" aria-hidden="true"><svg /);
        expect(identity).not.toContain("kt-account__mesub");
        expect(identity).not.toContain("<wbr>");
      }
    });

    it("escapes a hostile email and phone in the frame and in the rows", () => {
      const nasty = `<img src=x onerror="alert(1)">'&@gmail.com`;
      const escapedLocal = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;";
      const phone = `<b>"1"</b>`;
      const escapedPhone = "&lt;b&gt;&quot;1&quot;&lt;/b&gt;";
      for (const page of PAGES) {
        const html = page(view({ email: nasty, maskedPhone: phone }));
        expect(html).not.toContain("<img");
        expect(html).not.toContain('onerror="');
        expect(html).not.toContain('<b>"1"</b>');
        const identity = identityIn(html);
        expect(identity).toContain(
          `<span class="kt-account__email">${escapedLocal}<wbr>@gmail.com</span>`,
        );
        expect(identity).toContain(`<span class="kt-account__mono">${escapedPhone}</span>`);
      }
      const details = accountDetailsPage(view({ email: nasty, maskedPhone: phone }));
      expect(details).toContain(
        `<span class="kt-account__value kt-account__email">${escapedLocal}@gmail.com</span>`,
      );
      expect(details).toContain(
        `<span class="kt-account__value kt-account__value--mono">${escapedPhone}</span>`,
      );
      // The phone alone, when there is no email, is escaped too.
      expect(identityIn(accountPage(view({ email: undefined, maskedPhone: phone })))).toContain(
        `<p class="kt-account__mename">${escapedPhone}</p>`,
      );
    });

    it("gives each view its own title and heading, and no script or inline style", () => {
      for (const [index, page] of PAGES.entries()) {
        const html = page(view());
        expect(html).toContain(`<title>${VIEWS[index]?.title} | Ambaron</title>`);
        expect(html).toContain(
          `<h1 class="kt-account__title" id="account-title">${VIEWS[index]?.heading}</h1>`,
        );
        expect(html).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
      }
    });
  });

  it("draws Your data and its link to the page that deletes only when the view offers it, and only on the Account view", () => {
    const offered = accountDetailsPage(view({ deleteOffered: true }));
    expect(offered).toContain('<h2 class="kt-account__h" id="account-delete">Your data</h2>');
    expect(offered).toContain(
      '<a class="btn btn--line btn--sm kt-account__danger" href="/account/delete">Delete my data</a>',
    );
    // Last on the view.
    expect(offered.indexOf('id="account-delete"')).toBeGreaterThan(
      offered.indexOf('action="/signout"'),
    );
    for (const deleteOffered of [undefined, false]) {
      const html = accountDetailsPage(view({ deleteOffered }));
      expect(html).not.toContain("Your data");
      expect(html).not.toContain("/account/delete");
    }
    for (const page of [accountPage, accountPrivacyPage]) {
      const html = page(view({ deleteOffered: true }));
      expect(html).not.toContain("Your data");
      expect(html).not.toContain("/account/delete");
    }
  });

  // The plan block in each state (docs/account.md, "The account page"), with its exact words.
  describe("the plan block", () => {
    const TOKEN = "f".repeat(64);
    const PAID: PlanFacts = {
      ...FREE,
      plan: "owner_small",
      stored: "owner_small",
      carsCovered: 2,
      texting: true,
      searchesMax: 5,
      searchesRunning: 1,
      checksPerDay: 2,
      textsUsed: 3,
      textsAllowed: 150,
    };
    const PAID_HEADING = `<h2 class="kt-account__planname">${planName("owner_small")}</h2>`;
    /** Stored billing of a buyer paying every 3 months at the provider, renewing on 28 December in Miami. */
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
    /** The plan card, from its start to the line under it. */
    const planOf = (html: string) => {
      const start = html.indexOf('<div class="kt-account__card kt-account__plan" id="plan">');
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf('<p class="kt-account__under">', start));
    };
    const CHANGE_CARD = '<a class="btn btn--line btn--sm" href="/account/card">Change card</a>';
    /** The row under the tiles with "Cancel plan" opening its confirmation, for a cancel's route and sentence. */
    const cancelRow = (changeCard: string, action: string, sentence: string) =>
      `<div class="kt-account__manage kt-account__end">
<div class="kt-account__acts">
${changeCard}${changeCard === "" ? "" : "\n"}<details class="kt-account__cancel">
<summary class="kt-account__textact"><span class="kt-account__when-closed">Cancel plan</span><span class="kt-account__when-open">Not now</span></summary>
</details>
</div>
<div class="kt-account__confirm">
<form class="kt-account__confirmin" method="post" action="${action}">
<input type="hidden" name="form" value="${TOKEN}">
<div class="kt-account__confirmbox">
<p class="kt-account__name">Cancel plan</p>
<p class="kt-account__desc">${sentence}</p>
<span class="kt-account__confirmacts"><button class="btn btn--sm kt-account__yes" type="submit">Cancel plan</button></span>
</div>
</form>
</div>
</div>`;
    /** The band at the head of the card that says a payment failed, with Change card when it is offered. */
    const failedBand = (sentence: string, changeCard: boolean) =>
      `<div class="kt-account__alert" role="status">\n<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2 17.6 16.4H2.4L10 3.2z"/><path d="M10 8.4v3.6"/><path d="M10 14.2v.1"/></svg>\n<p>${sentence}</p>\n${changeCard ? '<a class="kt-account__alertact" href="/account/card">Change card</a>' : ""}\n</div>\n`;

    it("draws a stored state it does not know by the stored plan, each button asking the provider first", () => {
      const free = planOf(
        accountPage(
          view({
            plan: { ...PAID, plan: "free", stored: "free" },
            billing: paying({ status: "unrecognised" }),
            ownerSales: true,
          }),
        ),
      );
      expect(free).toContain('action="/account/plan/checkout"');
      expect(free).not.toMatch(/overdue|cancel-now|Cancel plan|kt-account__alert/);
      const plus = planOf(
        accountPage(view({ plan: PAID, billing: paying({ status: "unrecognised" }) })),
      );
      expect(plus).toContain("Renews on December 28.");
      expect(plus).toContain('action="/account/plan/cancel"');
      expect(plus).not.toMatch(/overdue|cancel-now|kt-account__alert/);
    });

    it("offers the four plans on Free only while payments are on and the owner plan is on sale, and says nothing of why otherwise", () => {
      const connected = { ...BILLING_OFF, connected: true };
      for (const over of [
        {},
        { ownerSales: true },
        { billing: connected },
        { billing: connected, ownerSales: false },
      ] as const) {
        const plan = planOf(accountPage(view(over)));
        expect(plan, JSON.stringify(over)).not.toMatch(
          /<form|>Get |kt-account__pill|Change card|Cancel plan|not on sale|Plus/,
        );
      }
      const on = planOf(accountPage(view({ billing: connected, ownerSales: true })));
      const small = PLAN_NAMES.plans.owner_small;
      expect(on).toContain(
        `<div class="kt-account__manage">\n<div class="kt-account__acts kt-account__acts--plan">\n<form class="kt-account__actform" method="post" action="/account/plan/checkout">\n<input type="hidden" name="form" value="${TOKEN}">\n<input type="hidden" name="plan" value="owner_small">\n<input type="hidden" name="term" value="quarter">\n<button class="btn btn--sm" type="submit">Get ${small}, $29 every 3 months</button>\n</form>`,
      );
      expect(on.match(/action="\/account\/plan\/checkout"/g)).toHaveLength(4);
      // One row a plan, its two terms together: every 3 months, then a year.
      const rows = [
        ...on.matchAll(/<div class="kt-account__acts kt-account__acts--plan">([\s\S]*?)\n<\/div>/g),
      ].map((m) =>
        [
          ...String(m[1]).matchAll(
            /name="plan" value="([a-z_]+)">\n<input type="hidden" name="term" value="([a-z]+)">/g,
          ),
        ].map((f) => `${f[1]} ${f[2]}`),
      );
      expect(rows).toEqual([
        ["owner_small quarter", "owner_small year"],
        ["owner_household quarter", "owner_household year"],
      ]);
      expect(on).not.toMatch(/Change card|Cancel plan|Renews/);
      // The buttons' prices are the view's, from the settings.
      const dearer = planOf(
        accountPage(
          view({
            billing: connected,
            ownerSales: true,
            plan: { ...FREE, prices: { ...PRICES, owner_household: { quarter: 55, year: 160 } } },
          }),
        ),
      );
      expect(dearer).toContain(`Get ${PLAN_NAMES.plans.owner_household}, $55 every 3 months`);
      expect(dearer).toContain(`Get ${PLAN_NAMES.plans.owner_household}, $160 a year`);
      // A buyer who pays is offered none: the plan is changed at the provider.
      expect(
        planOf(accountPage(view({ plan: PAID, billing: paying(), ownerSales: true }))),
      ).not.toContain("/account/plan/checkout");
    });

    it("says when a renewing plan renews, with Change card and Cancel plan as a details", () => {
      const html = accountPage(view({ plan: PAID, billing: paying() }));
      const plan = planOf(html);
      expect(plan).toContain(
        '<p class="kt-account__plansub">For one or two vehicles. $29 every 3 months.</p>\n<p class="kt-account__planline">Renews on December 28.</p>',
      );
      expect(plan).toContain(
        cancelRow(
          CHANGE_CARD,
          "/account/plan/cancel",
          "You keep your plan until December 28. Then you&#39;re on Free. Searches past Free&#39;s limit are saved, not deleted.",
        ),
      );
      // No pill on a renewing plan, no band, and nothing of the old way.
      expect(plan).not.toContain("kt-account__pill");
      expect(plan).not.toContain("kt-account__alert");
      expect(html).not.toMatch(/manage plan/i);
      expect(html).not.toMatch(/<script/);
    });

    it("leaves out the date it does not have, and Change card when the card form is off", () => {
      const plan = planOf(
        accountPage(
          view({ plan: PAID, billing: paying({ periodEndsAt: undefined, cardForm: false }) }),
        ),
      );
      expect(plan).not.toContain("Renews on");
      expect(plan).toContain(
        '<p class="kt-account__desc">You keep your plan until this billing period ends. Then you&#39;re on Free. Searches past Free&#39;s limit are saved, not deleted.</p>',
      );
      expect(plan).not.toContain("Change card");
      expect(plan).toContain(
        '<div class="kt-account__acts">\n<details class="kt-account__cancel">',
      );
    });

    it("says when a plan that is set to end ends, with Keep plan beside Change card in the row under the panel", () => {
      const plan = planOf(
        accountPage(view({ plan: PAID, billing: paying({ endsAtPeriodEnd: true }) })),
      );
      expect(plan).toContain(
        '<p class="kt-account__planline">Your plan ends on December 28. Then you&#39;re on Free.</p>',
      );
      // Keep plan is a button of the row.
      expect(plan).toContain(
        `<div class="kt-account__manage">\n<div class="kt-account__acts">\n<form class="kt-account__actform" method="post" action="/account/plan/resume">\n<input type="hidden" name="form" value="${TOKEN}">\n<button class="btn btn--sm" type="submit">Keep plan</button>\n</form>\n${CHANGE_CARD}\n</div>\n</div>`,
      );
      expect(plan).not.toMatch(/kt-account__pill|Cancel plan|Not now|Renews on|<details/);
      const undated = planOf(
        accountPage(
          view({
            plan: PAID,
            billing: paying({ endsAtPeriodEnd: true, periodEndsAt: undefined, cardForm: false }),
          }),
        ),
      );
      expect(undated).toContain(
        '<p class="kt-account__planline">Your plan ends when this billing period does. Then you&#39;re on Free.</p>',
      );
      expect(undated).toContain(
        `<div class="kt-account__acts">\n<form class="kt-account__actform" method="post" action="/account/plan/resume">\n<input type="hidden" name="form" value="${TOKEN}">\n<button class="btn btn--sm" type="submit">Keep plan</button>\n</form>\n</div>`,
      );
    });

    it("reads a stored date that has passed as no date", () => {
      const passed = new Date("2026-11-30T15:00:00Z");
      const renewing = planOf(
        accountPage(view({ plan: PAID, billing: paying({ periodEndsAt: passed }) })),
      );
      expect(renewing).not.toMatch(/Renews on|November/);
      expect(renewing).toContain(
        "You keep your plan until this billing period ends. Then you&#39;re on Free.",
      );
      const ending = planOf(
        accountPage(
          view({ plan: PAID, billing: paying({ endsAtPeriodEnd: true, periodEndsAt: passed }) }),
        ),
      );
      expect(ending).toContain("Your plan ends when this billing period does.");
      expect(ending).not.toContain("November");
      // The very instant of the page's clock has passed too.
      const now = planOf(
        accountPage(
          view({ plan: PAID, billing: paying({ periodEndsAt: new Date("2026-12-01T15:00:00Z") }) }),
        ),
      );
      expect(now).not.toContain("Renews on");
    });

    /** The row of a subscription whose payment failed: Change card, and Cancel plan at once. */
    const CANCEL_AT_ONCE = cancelRow(
      CHANGE_CARD,
      "/account/plan/cancel-now",
      "Your plan is canceled right away, and Stripe stops trying the payment.",
    );

    it("keeps the plan on the page while Stripe retries a failed payment, says so in a band at the head of the card with no renewal date, and offers Change card and Cancel plan at once", () => {
      const block = planOf(
        accountPage(view({ plan: PAID, billing: paying({ status: "past_due" }) })),
      );
      expect(block).toContain(PAID_HEADING);
      expect(block).toContain(
        `<div class="kt-account__card kt-account__plan" id="plan">\n${failedBand(RETRYING_LINE_WITH_CARD, true)}<div class="kt-account__planhead">`,
      );
      expect(block).toContain(
        '<p class="kt-account__plansub">For one or two vehicles. $29 every 3 months.</p>\n</div>',
      );
      expect(block).toContain(CANCEL_AT_ONCE);
      expect(block).not.toMatch(
        /Keep plan|>Get |kt-account__pill|Renews on|plan ends|December 28|overdue|on Free/,
      );
      // Set to end at the period's end before the payment failed: still the retry state, since
      // only the cancel at once acts on it.
      expect(
        planOf(
          accountPage(
            view({ plan: PAID, billing: paying({ status: "past_due", endsAtPeriodEnd: true }) }),
          ),
        ),
      ).toBe(block);
      // Without the card form: the line without its last sentence, and no Change card anywhere.
      const noForm = planOf(
        accountPage(view({ plan: PAID, billing: paying({ status: "past_due", cardForm: false }) })),
      );
      expect(noForm).toContain(failedBand(RETRYING_LINE, false));
      expect(noForm).not.toMatch(/Change card|change the card/);
      expect(noForm).toContain(CANCEL_AT_ONCE.replace(`${CHANGE_CARD}\n`, ""));
      expect(
        accountPage(view({ plan: PAID, billing: paying({ status: "past_due" }) })),
      ).not.toMatch(/<script/);
    });

    it("says in a band that Stripe stopped retrying and the account is on Free, whatever the stored plan, with Change card and Cancel plan at once on its own route", () => {
      for (const plan of [{ ...PAID, plan: "free" as const, stored: "free" as const }, PAID]) {
        const block = planOf(accountPage(view({ plan, billing: paying({ status: "unpaid" }) })));
        expect(block).toContain(failedBand(PAST_DUE_LINE, true));
        expect(block).toContain(CANCEL_AT_ONCE);
        expect(block).not.toMatch(
          /Keep plan|>Get |kt-account__pill|Renews on|plan ends|retries the card/,
        );
      }
      // Change card only while the card page can be offered; the cancel stays.
      const noForm = planOf(
        accountPage(
          view({
            plan: { ...PAID, plan: "free" as const, stored: "free" as const },
            billing: paying({ status: "unpaid", cardForm: false }),
          }),
        ),
      );
      expect(noForm).not.toContain("Change card");
      expect(noForm).toContain(failedBand(PAST_DUE_LINE, false));
      expect(noForm).toContain(
        '<div class="kt-account__acts">\n<details class="kt-account__cancel">',
      );
    });

    it("says under the plan's lines that the page may be behind while an ask of the provider is owed", () => {
      const CHECKING = `<p class="kt-account__planline">${CHECKING_LINE}</p>`;
      expect(CHECKING_LINE).toBe(
        "Ambaron is checking your plan with Stripe, so this page might be a few minutes behind.",
      );
      const renewing = planOf(
        accountPage(view({ plan: PAID, billing: paying({ checking: true }) })),
      );
      expect(renewing).toContain(
        `<p class="kt-account__planline">Renews on December 28.</p>\n${CHECKING}`,
      );
      const free = planOf(
        accountPage(view({ billing: { ...BILLING_OFF, connected: true, checking: true } })),
      );
      expect(free).toContain(CHECKING);
      expect(planOf(accountPage(view({ plan: PAID, billing: paying() })))).not.toContain(
        "checking your plan",
      );
    });

    it("offers nothing to press on a paid plan with payments off or no customer at the provider", () => {
      for (const billing of [BILLING_OFF, paying({ hasProviderCustomer: false })]) {
        const plan = planOf(accountPage(view({ plan: PAID, billing })));
        expect(plan).toContain(PAID_HEADING);
        expect(plan).not.toMatch(/<form|<details|kt-account__pill|Change card|Renews on/);
      }
    });

    it("takes the price from the settings and types no figure of its own", () => {
      const plan = planOf(
        accountPage(
          view({
            plan: { ...PAID, prices: { ...PRICES, owner_small: { quarter: 25, year: 80 } } },
            billing: paying(),
          }),
        ),
      );
      expect(plan).toContain("$25 every 3 months.");
      expect(plan).not.toContain("$29");
    });

    it("is on the Plan view alone", () => {
      for (const page of [accountDetailsPage, accountPrivacyPage]) {
        const html = page(view({ plan: PAID, billing: paying({ status: "past_due" }) }));
        expect(html).not.toMatch(/id="plan"|kt-account__planname|kt-account__tiles|Cancel plan/);
        expect(html).not.toContain("/account/plan/");
      }
    });

    it("writes a date as month and day on the buyer's clock, with the year only when it is not this year", () => {
      const now = new Date("2026-12-01T15:00:00Z");
      expect(planDate(new Date("2026-12-28T15:00:00Z"), now, "America/New_York")).toBe(
        "December 28",
      );
      expect(planDate(new Date("2027-01-03T15:00:00Z"), now, "America/New_York")).toBe(
        "January 3, 2027",
      );
      // 03:00 on 29 December in UTC is the evening of the 28th in Los Angeles.
      const late = new Date("2026-12-29T03:00:00Z");
      expect(planDate(late, now, "America/Los_Angeles")).toBe("December 28");
      expect(planDate(late, now, "UTC")).toBe("December 29");
      // The year is the buyer's: at 03:00 UTC on 1 January it is still 2026 in Los Angeles.
      const newYear = new Date("2027-01-01T03:00:00Z");
      const january = new Date("2027-01-15T15:00:00Z");
      expect(planDate(january, newYear, "America/Los_Angeles")).toBe("January 15, 2027");
      expect(planDate(january, newYear, "UTC")).toBe("January 15");
      // A timezone the formatter does not know is read as the default one.
      expect(planDate(late, now, "Nowhere/Atlantis")).toBe("December 28");
      // And the page writes it on the buyer's clock.
      const pacific = planOf(
        accountPage(
          view({
            plan: PAID,
            timezone: "America/Los_Angeles",
            billing: paying({ periodEndsAt: late }),
          }),
        ),
      );
      expect(pacific).toContain("Renews on December 28.");
      const nextYear = planOf(
        accountPage(view({ plan: PAID, billing: paying({ periodEndsAt: january }) })),
      );
      expect(nextYear).toContain("Renews on January 15, 2027.");
    });
  });

  // The Sign-in card in its three states (docs/account.md, "Signing in with Google"), and the
  // email's tag, which is worked out from the same view. Both are the Account view's.
  describe("the Sign-in card and the email's tag", () => {
    const TOKEN = "f".repeat(64);
    const ACCOUNT_ID = "3f2a9c1e-7b4d-4e8f-a6c5-1d0b9e8f7a62";
    const CONNECTED: GoogleAccountView = {
      state: "connected",
      id: ACCOUNT_ID,
      email: "name@example.com",
      authoritative: true,
    };
    /** The Sign-in card as written, to the end of its section. */
    const cardOf = (html: string) => {
      const start = html.indexOf('<div class="kt-account__card" id="signin">');
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf("</section>", start));
    };
    /** The row of the texted link, the way in every buyer has. */
    const TEXTED_LINK = `<div class="kt-account__way">
<span class="kt-account__mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.6" y="2.4" width="8.8" height="15.2" rx="2.2"/><path d="M9 14.8h2"/></svg></span>
<div class="kt-account__text">
<p class="kt-account__name">Texted link</p>
<p class="kt-account__desc">A link texted to your phone</p>
</div>

</div>`;
    /** Every form in a piece of the page: its action and its button's words. */
    const formsIn = (html: string) =>
      [
        ...html.matchAll(/<form [^>]*action="([^"]*)">[\s\S]*?<button [^>]*>([^<]*)<\/button>/g),
      ].map((m) => [String(m[1]), String(m[2])]);
    const tagOf = (over: Partial<AccountView>) =>
      /<span class="(tagc[^"]*)">(Verified by Google|Not verified)<\/span>/
        .exec(accountDetailsPage(view(over)))
        ?.slice(1);
    const GOOD = ["tagc tagc--good", "Verified by Google"];
    const NOT = ["tagc", "Not verified"];

    it("off: the texted link, no Google row, and Sign out the one thing to press", () => {
      const card = cardOf(accountDetailsPage(view()));
      expect(SIGNIN_BY_LINK).toBe("A link texted to your phone");
      expect(card.startsWith(`<div class="kt-account__card" id="signin">\n${TEXTED_LINK}\n`)).toBe(
        true,
      );
      expect(card).not.toMatch(/Google|Connect|Disconnect/);
      expect(formsIn(card)).toEqual([["/signout", "Sign out"]]);
      expect(tagOf({})).toEqual(NOT);
    });

    it("none: the texted link, and Connect Google as a link to the start of the connect, drawn as the small outline button", () => {
      const card = cardOf(accountDetailsPage(view({ google: { state: "none" } })));
      expect(GOOGLE_START.connect).toBe("/auth/google/start?for=connect");
      expect(card).toContain(TEXTED_LINK);
      expect(card).toContain(
        `<p class="kt-account__name">Google</p>\n<p class="kt-account__desc">Not connected</p>\n</div>\n<a class="btn btn--line btn--sm" href="${GOOGLE_START.connect}">Connect Google</a>\n</div>`,
      );
      // Connect Google is a link: the only form is signing out.
      expect(formsIn(card)).toEqual([["/signout", "Sign out"]]);
      expect(card).not.toContain("Disconnect");
      expect(tagOf({ google: { state: "none" } })).toEqual(NOT);
    });

    it("connected: Google with its address, and Disconnect with the form token and the account's id", () => {
      const card = cardOf(accountDetailsPage(view({ google: CONNECTED })));
      expect(card).toContain(TEXTED_LINK);
      expect(card).toContain(
        '<p class="kt-account__name">Google</p>\n<p class="kt-account__desc"><span class="kt-account__email">name@example.com</span></p>',
      );
      const forms = [
        ...card.matchAll(
          /<form class="kt-account__actform" method="post" action="([^"]*)">\n<input type="hidden" name="form" value="([^"]*)">\n<input type="hidden" name="account" value="([^"]*)">\n<button class="btn btn--line btn--sm" type="submit">([^<]*)<\/button>\n<\/form>/g,
        ),
      ].map((m) => m.slice(1));
      expect(forms).toEqual([["/account/google/disconnect", TOKEN, ACCOUNT_ID, "Disconnect"]]);
      expect(formsIn(card)).toEqual([
        ["/account/google/disconnect", "Disconnect"],
        ["/signout", "Sign out"],
      ]);
      expect(card).not.toContain("Connect Google");
      expect(card).not.toContain("<a ");
    });

    it("draws no state but the three, and no word of a link waiting to be allowed", () => {
      for (const google of [
        { state: "off" },
        { state: "none" },
        CONNECTED,
      ] as GoogleAccountView[]) {
        const html = accountDetailsPage(view({ google }));
        expect(html, google.state).not.toMatch(
          /waiting|allow|pending|Remove<|\/account\/google\/(connect|allow|remove)\b/i,
        );
        expect(html, google.state).not.toMatch(/<script|\sstyle=|\son[a-z]+=/i);
      }
    });

    it("is on the Account view alone", () => {
      for (const page of [accountPage, accountPrivacyPage]) {
        const html = page(view({ google: CONNECTED }));
        expect(html).not.toMatch(
          /id="signin"|Sign-in|Texted link|This browser|Sign out|Disconnect|Verified by Google|Not verified/,
        );
        expect(html).not.toContain('action="/signout"');
      }
    });

    it("escapes an address with markup in it, in the row and the tag's line", () => {
      const nasty = `<img src=x onerror="alert(1)">'&@gmail.com`;
      const html = accountDetailsPage(
        view({ email: nasty, google: { ...CONNECTED, email: nasty } }),
      );
      expect(html).not.toContain("<img");
      expect(html).not.toContain('onerror="');
      expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;@gmail.com");
      // And the account's id, which is ours, is escaped all the same.
      expect(accountDetailsPage(view({ google: { ...CONNECTED, id: `"><b>` } }))).toContain(
        'name="account" value="&quot;&gt;&lt;b&gt;"',
      );
    });

    it("says in This browser's row how it is signed in: Google's address only for a Google session of a connected account", () => {
      const lineOf = (over: Partial<AccountView>) =>
        /<p class="kt-account__name">This browser<\/p>\n<p class="kt-account__desc">([\s\S]*?)<\/p>/.exec(
          accountDetailsPage(view(over)),
        )?.[1];
      const BY_PHONE = 'Signed in as <span class="kt-account__mono">+*******0142</span>';
      expect(lineOf({ signedInByGoogle: true, google: CONNECTED })).toBe(
        'Signed in with Google as <span class="kt-account__email">name@example.com</span>',
      );
      // The address is Google's, not the card's, and escaped.
      expect(
        lineOf({
          email: "card@example.com",
          signedInByGoogle: true,
          google: { ...CONNECTED, email: `<b>"x"</b>@example.com` },
        }),
      ).toBe(
        'Signed in with Google as <span class="kt-account__email">&lt;b&gt;&quot;x&quot;&lt;/b&gt;@example.com</span>',
      );
      // A texted link's session, or a Google session whose row is not connected: the phone.
      expect(lineOf({ signedInByGoogle: false, google: CONNECTED })).toBe(BY_PHONE);
      for (const google of [{ state: "off" }, { state: "none" }] as GoogleAccountView[]) {
        expect(lineOf({ signedInByGoogle: true, google })).toBe(BY_PHONE);
      }
      // No number on file: said so, in place of the number.
      expect(lineOf({ maskedPhone: undefined })).toBe(
        'Signed in as <span class="kt-account__mono">(no number on file)</span>',
      );
    });

    it("lets a long address wrap inside its line", () => {
      const long = "a.very.long.name.for.testing.the.wrap@subdomain.example-company.co.uk";
      const card = cardOf(accountDetailsPage(view({ google: { ...CONNECTED, email: long } })));
      expect(card).toContain(
        `<p class="kt-account__desc"><span class="kt-account__email">${long}</span></p>`,
      );
    });

    it("tags the email Verified by Google only for a connected account Google vouches for, over that same address", () => {
      expect(tagOf({ google: CONNECTED })).toEqual(GOOD);
      // Without regard to case.
      expect(tagOf({ google: { ...CONNECTED, email: "NAME@example.com" } })).toEqual(GOOD);
      expect(tagOf({ email: "Name@Example.com", google: CONNECTED })).toEqual(GOOD);
      // Not vouched for, another address, off, or none.
      expect(tagOf({ google: { ...CONNECTED, authoritative: false } })).toEqual(NOT);
      expect(tagOf({ google: { ...CONNECTED, email: "other@example.com" } })).toEqual(NOT);
      expect(tagOf({ google: { state: "off" } })).toEqual(NOT);
      expect(tagOf({ google: { state: "none" } })).toEqual(NOT);
      // No address on the card: no tag at all, whatever the account.
      expect(tagOf({ email: undefined, google: CONNECTED })).toBe(undefined);
      expect(verifiedByGoogle(undefined, CONNECTED)).toBe(false);
      expect(verifiedByGoogle("name@example.com", CONNECTED)).toBe(true);
    });
  });

  it("draws the switch in its state on the Privacy view alone", () => {
    const on = accountPrivacyPage(view());
    expect(on).toContain(
      '<form class="kt-account__switchrow" method="post" action="/account/improve">',
    );
    expect(on).toContain('<input type="hidden" name="use" value="off">');
    expect(on).toContain('<span class="kt-account__state" aria-hidden="true">On</span>');
    const off = accountPrivacyPage(view({ improvementOn: false }));
    expect(off).toContain('<input type="hidden" name="use" value="on">');
    expect(off).toContain('<span class="kt-account__state" aria-hidden="true">Off</span>');
    expect(off).not.toContain("kt-account__switch--on");
    for (const page of [accountPage, accountDetailsPage]) {
      expect(page(view())).not.toMatch(/\/account\/improve|kt-account__switch/);
    }
    // The form token is escaped wherever a form carries it.
    for (const page of PAGES) {
      const html = page(view({ formToken: `"><b>`, google: { state: "none" } }));
      expect(html).not.toContain('value=""><b>"');
    }
    expect(accountPrivacyPage(view({ formToken: `"><b>` }))).toContain(
      'name="form" value="&quot;&gt;&lt;b&gt;"',
    );
  });

  describe("while signing in by email is on (view.mail)", () => {
    const CONNECTED: GoogleAccountView = {
      state: "connected",
      id: "11111111-1111-4111-8111-111111111111",
      email: "name@example.com",
      authoritative: true,
    };

    it("is byte for byte the view with no mail given when mail is left out", () => {
      for (const google of [{ state: "off" } as const, { state: "none" } as const, CONNECTED]) {
        for (const page of PAGES) {
          expect(page(view({ google, mail: undefined }))).toBe(page(view({ google })));
        }
      }
    });

    it("offers Verify only for an address nothing proved, inside a div, with the session's token", () => {
      const html = accountDetailsPage(
        view({ mail: { provedEmail: undefined, signedInByEmail: false } }),
      );
      expect(html).toContain(
        `<div class="kt-account__right"><span class="kt-account__value kt-account__email">name@example.com</span><span class="tagc">Not verified</span><form class="kt-account__actform" method="post" action="/account/email/verify">
<input type="hidden" name="form" value="${"f".repeat(64)}">
<button class="btn btn--line btn--sm" type="submit">Verify</button>
</form></div>`,
      );
      expect(html).not.toContain(">Verified<");
      expect(html).not.toContain("Emailed code");
      // Google vouches for it: no Verify, and Google's tag as before.
      const byGoogle = accountDetailsPage(
        view({ google: CONNECTED, mail: { provedEmail: undefined, signedInByEmail: false } }),
      );
      expect(byGoogle).toContain('<span class="tagc tagc--good">Verified by Google</span>');
      expect(byGoogle).not.toContain("/account/email/verify");
    });

    it("says Verified only of the card's own address a code proved, compared without case", () => {
      const proved = accountDetailsPage(
        view({ mail: { provedEmail: "Name@Example.com", signedInByEmail: true } }),
      );
      expect(proved).toContain('<span class="tagc tagc--good">Verified</span>');
      expect(proved).not.toContain("/account/email/verify");
      expect(proved).toContain(
        '<p class="kt-account__name">Emailed code</p>\n<p class="kt-account__desc">A code sent to <span class="kt-account__email">Name@Example.com</span></p>',
      );
      expect(proved).toContain(
        'Signed in as <span class="kt-account__email">Name@Example.com</span>',
      );
      // Another address proved on the account: not this card's, so no "Verified" and no Verify
      // (an account holds one proved address), and the phone names a session the link started.
      const other = accountDetailsPage(
        view({ mail: { provedEmail: "other@example.org", signedInByEmail: false } }),
      );
      expect(other).not.toContain(">Verified<");
      expect(other).toContain('<span class="tagc">Not verified</span>');
      expect(other).not.toContain("/account/email/verify");
      expect(other).toContain('Signed in as <span class="kt-account__mono">+*******0142</span>');
      // Escaped wherever it is written.
      const odd = accountDetailsPage(
        view({ mail: { provedEmail: `<b>"x"@example.org`, signedInByEmail: true } }),
      );
      expect(odd).not.toContain('<b>"x"');
      expect(odd).toContain("&lt;b&gt;&quot;x&quot;@example.org");
    });
  });
});
