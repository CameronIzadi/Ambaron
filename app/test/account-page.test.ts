// The buyer's account page as the design draws it (docs/account.md, "The account page"): the
// plan and the month's use of it, the searches and the cars Ambaron has shown for each, the
// switch, and the account's phone and email. Every buyer here is made by texting and signed in
// through the texted link, and every search is saved, and paused, through the real tools.

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AccountView,
  accountPage,
  BILLING_OFF,
  barStep,
  googleConnectedLine,
  planDate,
  SIGNIN_BY_LINK,
  verifiedByGoogle,
} from "../src/account/account-page.js";
import type { GoogleAccountView } from "../src/account/google-types.js";
import { GOOGLE_START } from "../src/account/pages.js";
import { monthStartOnClock, textsRunSince } from "../src/billing/meter.js";
import type { PlanBilling } from "../src/billing/plan-management.js";
import type { Database } from "../src/db/client.js";
import { customers, listings, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { placesTaken } from "../src/searches/store.js";
import { escapeHtml } from "../src/site/html.js";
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
  setPlan,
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

async function accountHtml(h: Harness, cookie: string): Promise<string> {
  const response = await h.ambaron.http.request("/account", { headers: { cookie } });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
  return response.text();
}

/** A buyer who has texted "hi" and been answered, and the scope of their customer. */
async function greeted(h: Harness): Promise<{ phone: string; scope: Scope }> {
  const phone = usPhone();
  await says(h, phone, "hi");
  return { phone, scope: await h.scopeFor(phone) };
}

/** The cars shown for a search, in the order the buyer read them. */
async function shownCars(h: Harness, searchId: string) {
  return (await carsOf(h, searchId))
    .filter((car) => car.status === "shown")
    .sort((a, b) => Number(a.shownSeq) - Number(b.shownSeq));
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

/** The page's row of figures for a label, as written. */
function figureRow(label: string, used: number, of: number): string {
  return `<span>${label}</span>\n<span class="kt-account__fig"><b>${used}</b> of ${of}</span>`;
}

/** The text of a search's block on the page, from its title to the end of its block. */
function blockOf(html: string, title: string): string {
  const start = html.indexOf(`<p class="kt-account__ask">${title}</p>`);
  expect(start, title).toBeGreaterThan(-1);
  const end = html.indexOf('<div class="kt-account__search">', start + 1);
  return html.slice(start, end === -1 ? html.indexOf("</section>", start) : end);
}

// The account's own part of the page: the bar's panel and the footer's columns of links are the
// site's and are on every page (a link to the home page's Buying Pass section in each).
const aboveFooter = (html: string): string =>
  html.slice(html.indexOf("</header>"), html.indexOf("<footer"));

describe("the account page of a buyer on Free", () => {
  it("shows the plan, the month's texts, the search as it was read back and its three cars", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const cars = await shownCars(h, String(search?.id));
    expect(cars).toHaveLength(3);

    const html = await accountHtml(h, await signIn(h, phone));
    // The plan, its one line and its one button: payments are connected (the stand-in), so the
    // pill is a form that asks for a checkout, and nothing else changes the plan.
    expect(html).toContain('<h3 class="kt-account__planname">Ambaron Free</h3>');
    expect(html).toMatch(
      /<form class="kt-account__pillform" method="post" action="\/account\/plus">\n<input type="hidden" name="form" value="[0-9a-f]{64}">\n<button class="kt-account__pill" type="submit">Get Plus<\/button>\n<\/form>/,
    );
    expect(html).not.toContain("See Plus");
    expect(html).toContain(
      '<p class="kt-account__plansub">One saved search, checked once a day</p>',
    );
    expect(html).not.toMatch(/manage plan|cancel plus|keep plus|change card/i);
    // Two texts started a model run: "hi" and the search.
    expect(html).toContain(figureRow("Texts this month", 2, 30));
    expect(html).toContain(
      'aria-label="2 of 30 texts used this month"><span class="kt-account__w5">',
    );
    expect(html).toContain(figureRow("Running searches", 1, 1));
    expect(html).toContain(
      '<span>Listing checks</span>\n<span class="kt-account__fig kt-account__fig--plain">Once a day</span>',
    );

    // The read-back's own words, as the buyer was texted them, without "Watching for:".
    const readBack = h.messaging.bodies(phone).find((body) => body.startsWith("Watching for:"));
    expect(readBack?.split("\n").slice(0, 2)).toEqual([
      "Watching for: Honda CR-V.",
      "Within 50 miles of 33101.",
    ]);
    const block = blockOf(html, "Honda CR-V");
    expect(block).toContain('<span class="tagc">Watching</span>');
    expect(block).toContain('<p class="kt-account__desc">Within 50 miles of 33101.</p>');
    // The three cars in the order the buyer read them, each in the card's words, and no photo.
    const at = cars.map((car) => {
      const name = [car.year, car.make, car.model, car.trim].filter(Boolean).join(" ");
      // The card's middle dot, written by its code so that this file stays plain ASCII.
      const dot = ` ${String.fromCharCode(0xb7)} `;
      const item = `<p class="kt-account__carname">${escapeHtml(name)}</p>\n<p class="kt-account__price">$${Number(car.price).toLocaleString("en-US")}${dot}${Number(car.miles).toLocaleString("en-US")} miles</p>\n<p class="kt-account__town">${car.dealerCity}, FL</p>`;
      expect(block).toContain(item);
      return block.indexOf(item);
    });
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).not.toContain("<img");
    expect(html).toContain(
      '<p class="kt-account__foot">To change or stop a search, text Ambaron.</p>',
    );
    // The page shows the search and never changes it: Get Plus, the switch and signing out are its
    // forms.
    expect(html.match(/<form /g)).toHaveLength(3);
    // No Buying Pass, no plan management and no deletion yet.
    expect(aboveFooter(html)).not.toMatch(/Buying Pass/);
    expect(html).not.toMatch(/Delete my data/);
  });

  it("counts the texts of the buyer's calendar month, as the allowance gate does", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    await says(h, phone, "thanks");
    expect(await textsThisMonth(h, scope)).toBe(3);
    expect(await accountHtml(h, await signIn(h, phone))).toContain(
      figureRow("Texts this month", 3, 30),
    );
    // A second search is refused by the tool at the plan's limit, and the page says so too.
    await says(h, phone, "find me a rav4");
    expect(lastOutput(h).error).toMatch(/plan allows 1 running search/);
    expect(await scope.run((tx) => placesTaken(tx))).toBe(1);
    const again = await accountHtml(h, await signIn(h, phone));
    expect(again).toContain(figureRow("Running searches", 1, 1));
    expect(again).toContain(figureRow("Texts this month", 4, 30));
    expect(again).not.toContain("Toyota RAV4");

    // The clock passes midnight on the first, where the buyer is: a new month starts at none.
    // 2026-12-01 05:00 UTC is midnight in Miami.
    h.clock.advanceMinutes((Date.parse("2026-12-01T05:00:30Z") - h.clock.now().getTime()) / 60_000);
    expect(await textsThisMonth(h, scope)).toBe(0);
    const december = await accountHtml(h, await signIn(h, phone));
    expect(december).toContain(figureRow("Texts this month", 0, 30));
    expect(december).toContain('<span class="kt-account__w0">');
  });
});

describe("the account page of a buyer on Plus", () => {
  it("shows Plus, its limits, and two searches newest first, one of them paused", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await setPlan(h, scope, "plus");
    await says(h, phone, "find me a cr-v");
    // The test's clock stands still unless moved: the second search is made a minute later.
    h.clock.advanceMinutes(1);
    await says(h, phone, "find me a rav4");
    const [crv, rav4] = await searchesOf(h, scope);
    toPause = String(crv?.id);
    await says(h, phone, "pause the cr-v");
    expect((await searchesOf(h, scope)).map((row) => row.status)).toEqual(["paused", "active"]);

    const html = await accountHtml(h, await signIn(h, phone));
    expect(html).toContain('<h3 class="kt-account__planname">Ambaron Plus</h3>');
    expect(html).toContain(
      '<p class="kt-account__plansub">$20 a month. Up to five saved searches, checked twice a day</p>',
    );
    // Plus written straight into the plan column, with no customer of the payment provider on
    // record: nothing to press, and the old line about texting "manage plan" is gone.
    expect(html).not.toContain("kt-account__pill");
    expect(html).not.toMatch(/manage plan|Cancel Plus|Keep Plus|Change card|Renews on/);
    // Four texts were answered by a model. A paused search takes no place under the limit.
    expect(await textsThisMonth(h, scope)).toBe(4);
    expect(html).toContain(figureRow("Texts this month", 4, 150));
    expect(await scope.run((tx) => placesTaken(tx))).toBe(1);
    expect(html).toContain(figureRow("Running searches", 1, 5));
    expect(html).toContain(
      '<span class="kt-account__fig kt-account__fig--plain">Twice a day</span>',
    );

    const toyota = blockOf(html, "Toyota RAV4");
    const honda = blockOf(html, "Honda CR-V");
    expect(html.indexOf(toyota)).toBeLessThan(html.indexOf(honda));
    expect(toyota).toContain('<span class="tagc">Watching</span>');
    expect(honda).toContain('<span class="tagc">Paused</span>');
    // Each search shows its own cars and no other's.
    for (const [block, row, model] of [
      [toyota, rav4, "RAV4"],
      [honda, crv, "CR-V"],
    ] as const) {
      const cars = await shownCars(h, String(row?.id));
      expect(cars.length).toBeGreaterThan(0);
      expect(block.match(/<li class="kt-account__car">/g)).toHaveLength(Math.min(3, cars.length));
      expect(block.match(/kt-account__carname">\d{4} (\w+) ([\w-]+)/g)?.join()).not.toMatch(
        model === "RAV4" ? /CR-V/ : /RAV4/,
      );
    }
  });
});

describe("the searches the page lists", () => {
  it("lists the running search first however many newer paused ones there are, and says when not all are shown", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const [running] = await searchesOf(h, scope);
    expect(running?.status).toBe("active");
    // Twenty-two paused searches, every one newer than the running one. A paused search takes no
    // place, so nothing in the plan stops a buyer having this many. Written as the owner, from the
    // running one's own fields, with a model's make so each block can be told apart.
    await systemRun(h.ambaron.db, async (tx) => {
      for (let n = 1; n <= 22; n += 1) {
        const { id: _id, ...fields } = running as NonNullable<typeof running>;
        await tx.insert(searches).values({
          ...fields,
          makes: [`Paused${n}`],
          status: "paused",
          createdAt: new Date((running?.createdAt ?? new Date()).getTime() + n * 60_000),
        });
      }
    });
    const html = await accountHtml(h, await signIn(h, phone));
    const blocks = html.match(/<div class="kt-account__search">/g) ?? [];
    expect(blocks).toHaveLength(20);
    const first = /<p class="kt-account__ask">([^<]*)<\/p>\n<span class="tagc">(\w+)<\/span>/.exec(
      html,
    );
    expect(first?.slice(1)).toEqual(["Honda CR-V", "Watching"]);
    expect(html).toContain(figureRow("Running searches", 1, 1));
    // Then the paused ones, newest first.
    expect(html.indexOf("Paused22")).toBeLessThan(html.indexOf("Paused21"));
    expect(html).not.toContain("Paused3 ");
    // A pin of the page as it was: the design of 2026-12-04 lists no searches on the account, so
    // this test fails on the design's branch and is removed when the design is built.
    expect(html).toContain(
      '<p class="kt-account__foot">This page shows 20 of your 23 searches, the running ones first.</p>',
    );
  });

  it("says nothing of more searches when every one is listed", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const html = await accountHtml(h, await signIn(h, phone));
    expect(html).not.toContain("This page shows");
  });

  it("counts a search whose read-back is still on its way, and lists it only once it has gone", async () => {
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
    // the search tools count places, and the page did not list it yet.
    expect(during).toBeDefined();
    expect(during).toContain(figureRow("Running searches", 1, 1));
    expect(during).not.toContain('<p class="kt-account__ask">Honda CR-V</p>');
    expect(during).toContain("No searches yet");
    const [search] = await searchesOf(h, scope);
    expect(search?.status).toBe("active");
    const after = await accountHtml(h, cookie);
    expect(after).toContain('<p class="kt-account__ask">Honda CR-V</p>');
    expect(after).toContain(figureRow("Running searches", 1, 1));
  });
});

describe("the account page of a buyer with no search and no email", () => {
  it("says there is no search yet, and that there is no email on file", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    const html = await accountHtml(h, await signIn(h, phone));
    expect(html).toContain(
      '<p class="kt-account__none">No searches yet: text Ambaron the car you want, your budget and your ZIP code.</p>',
    );
    expect(html).not.toContain("kt-account__foot");
    expect(aboveFooter(html)).not.toContain("<ul");
    expect(html).toContain(
      '<p class="kt-account__name">Email</p>\n<span class="kt-account__value">(no email on file)</span>',
    );
    expect(html).not.toContain("Not verified");
    expect(html).toContain(figureRow("Running searches", 0, 1));
    expect(html).toContain(
      `Signed in as <span class="kt-account__mono">+*******${phone.slice(-4)}</span>`,
    );
    expect(html).not.toContain(phone.slice(2));
  });
});

describe("what the page writes and what it loads", () => {
  it("escapes a hostile value in a search, a car and the email, and never shows the wishes", async () => {
    const h = buyerHarness();
    const { phone, scope } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const [search] = await searchesOf(h, scope);
    const [car] = await shownCars(h, String(search?.id));
    const nasty = `<script>alert("x")</script>'&`;
    const escaped = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;";
    // Written as the owner: the desk and the tools would clean such values before storing them.
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(searches)
        .set({ wishes: `wish ${nasty}`, makes: [`Make ${nasty}`], postalCode: `zip ${nasty}` })
        .where(eq(searches.id, String(search?.id)));
      await tx
        .update(listings)
        .set({ trim: `trim ${nasty}`, dealerCity: `town ${nasty}` })
        .where(eq(listings.id, String(car?.id)));
    });
    await setCard(scope, { email: `mail ${nasty}` });

    const html = await accountHtml(h, await signIn(h, phone));
    expect(html).not.toContain("<script");
    expect(html).not.toContain('alert("x")');
    for (const value of ["Make", "trim", "town", "mail", "zip"]) {
      expect(html, value).toContain(`${value} ${escaped}`);
    }
    // The buyer's free-text wishes are the model's words: no text and no page shows them.
    expect(html).not.toContain("wish ");
  });

  it("never holds anything of another buyer's", async () => {
    const h = buyerHarness();
    const marked = async (tag: string) => {
      const { phone, scope } = await greeted(h);
      await says(h, phone, "find me a cr-v");
      const [search] = await searchesOf(h, scope);
      await systemRun(h.ambaron.db, async (tx) => {
        await tx
          .update(searches)
          .set({ makes: [`Mk${tag}make`], postalCode: `${tag}zip` })
          .where(eq(searches.id, String(search?.id)));
        await tx
          .update(listings)
          .set({ trim: `${tag}trim`, dealerCity: `${tag}town`, dealerState: `${tag}state` })
          .where(and(eq(listings.searchId, String(search?.id)), eq(listings.status, "shown")));
      });
      await setCard(scope, { email: `${tag}mail@example.com` });
      return { phone, tag };
    };
    const a = await marked("qqalpha");
    const b = await marked("qqbravo");
    for (const [me, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const html = await accountHtml(h, await signIn(h, me.phone));
      for (const field of ["make", "zip", "trim", "town", "state", "mail"]) {
        expect(html, `${me.tag} ${field}`).toContain(`${me.tag}${field}`);
      }
      expect(html).not.toContain(other.tag);
      expect(html).not.toContain(other.phone.slice(-4));
    }
  });

  it("has no script and no inline style, and loads nothing from another host", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    await says(h, phone, "find me a cr-v");
    const html = await accountHtml(h, await signIn(h, phone));
    expect(html).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
    // Every address on the page is the app's own: a path, never another host. The cars' photos
    // and pages are on the stand-in's hosts, and none of them is written.
    const addresses = [...html.matchAll(/\s(?:href|src|action|srcset)="([^"]*)"/g)].map((match) =>
      String(match[1]),
    );
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) {
      expect(address).toMatch(/^\/(?!\/)/);
    }
    expect(html).not.toMatch(/https?:|\/\/|ambaron\.test|url\(/i);
    expect(html).not.toContain("<img");
    const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
    expect(
      sheets.some((sheet) => /^\/assets\/account\.[0-9a-f]{10}\.css$/.test(String(sheet))),
    ).toBe(true);
  });
});

describe("the switch and the session", () => {
  it("turns the use of the buyer's conversations off and on through its form", async () => {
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

    const before = await accountHtml(h, cookie);
    const switchForm =
      /<form class="kt-account__row kt-account__row--switch" method="post" action="\/account\/improve">([\s\S]*?)<\/form>/.exec(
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
    expect(off.headers.get("location")).toBe("/account#privacy");
    expect(await offAt()).not.toBe(null);
    // The next request shows the present state: nothing is cached.
    const after = await accountHtml(h, cookie);
    // The address it sent the buyer to names the block that holds the switch.
    const block = /<section [^>]*\bid="privacy"[^>]*>([\s\S]*?)<\/section>/.exec(after)?.[1];
    expect(block).toContain('action="/account/improve"');
    // The buyer's own cars are on this page: the footer does not call anything an example.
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
    expect(await offAt()).toBe(null);
  });

  it("still needs a session", async () => {
    const h = buyerHarness();
    const { phone } = await greeted(h);
    const without: Record<string, string>[] = [{}, { cookie: `${COOKIE}=${"n".repeat(43)}` }];
    for (const headers of without) {
      const response = await h.ambaron.http.request("/account", { headers });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/signin");
      expect(await response.text()).not.toContain(phone.slice(-4));
    }
    const cookie = await signIn(h, phone);
    const out = await h.ambaron.http.request(
      "/signout",
      form(
        {
          form: String(
            /name="form" value="([0-9a-f]{64})"/.exec(await accountHtml(h, cookie))?.[1],
          ),
        },
        { cookie },
      ),
    );
    expect(out.status).toBe(303);
    expect((await h.ambaron.http.request("/account", { headers: { cookie } })).status).toBe(303);
  });
});

describe("the page as a function of its view", () => {
  const view = (over: Partial<AccountView> = {}): AccountView => ({
    maskedPhone: "+*******0142",
    email: "name@example.com",
    google: { state: "off" },
    signedInByGoogle: false,
    improvementOn: true,
    formToken: "f".repeat(64),
    plan: {
      plan: "free",
      plusPriceDollars: 20,
      searchesMax: 1,
      searchesRunning: 1,
      checksPerDay: 1,
      textsUsed: 12,
      textsAllowed: 30,
    },
    searches: [],
    searchesKept: 0,
    timezone: "America/New_York",
    now: new Date("2026-12-01T15:00:00Z"),
    billing: BILLING_OFF,
    ...over,
  });

  it("draws the bar in steps of five, empty only at none and full only at the allowance", () => {
    expect(barStep(0, 30)).toBe(0);
    expect(barStep(1, 150)).toBe(5);
    expect(barStep(12, 30)).toBe(40);
    expect(barStep(29, 30)).toBe(95);
    expect(barStep(30, 30)).toBe(100);
    expect(barStep(34, 30)).toBe(100);
    expect(accountPage(view())).toContain(
      '<div class="kt-account__bar" role="img" aria-label="12 of 30 texts used this month"><span class="kt-account__w40"></span></div>',
    );
  });

  it("writes the plan's line from its limits", () => {
    const plus = accountPage(
      view({
        plan: {
          plan: "plus",
          plusPriceDollars: 25,
          searchesMax: 3,
          searchesRunning: 0,
          checksPerDay: 3,
          textsUsed: 0,
          textsAllowed: 200,
        },
      }),
    );
    expect(plus).toContain("$25 a month. Up to three saved searches, checked 3 times a day");
    expect(plus).toContain(
      '<span class="kt-account__fig kt-account__fig--plain">3 times a day</span>',
    );
  });

  it("says a paused search with no car shown has none, and promises no text for it", () => {
    const html = accountPage(
      view({
        searches: [
          { title: "Honda CR-V", details: "Within 50 miles of 33101.", state: "paused", cars: [] },
          {
            title: "Toyota RAV4",
            details: "Within 50 miles of 33101.",
            state: "watching",
            cars: [],
          },
        ],
      }),
    );
    expect(blockOf(html, "Honda CR-V")).toContain(
      '<p class="kt-account__empty">No cars shown yet.</p>',
    );
    expect(blockOf(html, "Toyota RAV4")).toContain(
      '<p class="kt-account__empty">No cars shown yet. Ambaron texts you when one is worth a look.</p>',
    );
  });

  it("writes a car with no price, miles or town as its name alone", () => {
    const html = accountPage(
      view({
        searches: [
          {
            title: "Honda CR-V",
            details: "Within 50 miles of 33101.",
            state: "watching",
            cars: [{ name: "2022 Honda CR-V", priceAndMiles: undefined, town: undefined }],
          },
        ],
      }),
    );
    expect(html).toContain(
      '<li class="kt-account__car">\n<p class="kt-account__carname">2022 Honda CR-V</p>\n\n\n</li>',
    );
  });

  // The plan block in each state (docs/account.md, "The account page"), with its exact words.
  describe("the plan block", () => {
    const TOKEN = "f".repeat(64);
    const PLUS = {
      plan: "plus" as const,
      plusPriceDollars: 20,
      searchesMax: 5,
      searchesRunning: 1,
      checksPerDay: 2,
      textsUsed: 3,
      textsAllowed: 150,
    };
    /** Stored billing of a buyer with Plus at the provider, renewing on 28 December in Miami. */
    const paying = (over: Partial<PlanBilling> = {}): PlanBilling => ({
      connected: true,
      hasProviderCustomer: true,
      status: "active",
      endsAtPeriodEnd: false,
      periodEndsAt: new Date("2026-12-28T15:00:00Z"),
      cardForm: true,
      checking: false,
      ...over,
    });
    /** The plan's group, from its section to the next. */
    const planOf = (html: string) => {
      const start = html.indexOf('<section class="kt-account__group" id="plan"');
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf("</section>", start));
    };
    const CHANGE_CARD = '<a class="btn btn--line btn--sm" href="/account/card">Change card</a>';

    it("draws a stored state it does not know by the stored plan, each button asking the provider first", () => {
      const free = planOf(
        accountPage(
          view({ plan: { ...PLUS, plan: "free" }, billing: paying({ status: "unrecognised" }) }),
        ),
      );
      expect(free).toContain('action="/account/plus"');
      expect(free).not.toMatch(/overdue|cancel-now|Cancel Plus/);
      const plus = planOf(
        accountPage(view({ plan: PLUS, billing: paying({ status: "unrecognised" }) })),
      );
      expect(plus).toContain("Renews on December 28.");
      expect(plus).toContain('action="/account/plan/cancel"');
      expect(plus).not.toMatch(/overdue|cancel-now/);
    });

    it("offers See Plus on Free while payments are off, and Get Plus once they are on", () => {
      const off = planOf(accountPage(view()));
      expect(off).toContain('<a class="kt-account__pill" href="/pricing">See Plus</a>');
      expect(off).not.toMatch(/<form|Get Plus|Change card|Cancel Plus/);
      const on = planOf(accountPage(view({ billing: { ...BILLING_OFF, connected: true } })));
      expect(on).toContain(
        `<form class="kt-account__pillform" method="post" action="/account/plus">\n<input type="hidden" name="form" value="${TOKEN}">\n<button class="kt-account__pill" type="submit">Get Plus</button>\n</form>`,
      );
      expect(on).not.toMatch(/See Plus|Change card|Cancel Plus|Renews/);
    });

    it("says when renewing Plus renews, with Change card and Cancel Plus as a details", () => {
      const html = accountPage(view({ plan: PLUS, billing: paying() }));
      const plan = planOf(html);
      expect(plan).toContain(
        '<p class="kt-account__plansub">$20 a month. Up to five saved searches, checked twice a day</p>\n<p class="kt-account__plansub">Renews on December 28.</p>',
      );
      expect(plan).toContain(
        `<div class="kt-account__manage kt-account__end">
<div class="kt-account__acts">
${CHANGE_CARD}
<details class="kt-account__cancel">
<summary class="btn btn--sm kt-account__danger"><span class="kt-account__when-closed">Cancel Plus</span><span class="kt-account__when-open">Not now</span></summary>
</details>
</div>
<form class="kt-account__confirm" method="post" action="/account/plan/cancel">
<input type="hidden" name="form" value="${TOKEN}">
<p class="kt-account__desc">Plus stays on until December 28. After that your account is on Free. Searches past Free&#39;s limit are saved, not deleted.</p>
<span><button class="btn btn--sm kt-account__yes" type="submit">Cancel Plus</button></span>
</form>
</div>`,
      );
      // No pill on renewing Plus, and nothing of the old way.
      expect(plan).not.toContain("kt-account__pill");
      expect(html).not.toMatch(/manage plan/i);
      expect(html).not.toMatch(/<script/);
    });

    it("leaves out the date it does not have, and Change card when the card form is off", () => {
      const plan = planOf(
        accountPage(
          view({ plan: PLUS, billing: paying({ periodEndsAt: undefined, cardForm: false }) }),
        ),
      );
      expect(plan).not.toContain("Renews on");
      expect(plan).toContain(
        '<p class="kt-account__desc">Plus stays on until the end of the billing period. After that your account is on Free. Searches past Free&#39;s limit are saved, not deleted.</p>',
      );
      expect(plan).not.toContain("Change card");
      expect(plan).toContain(
        '<div class="kt-account__acts">\n<details class="kt-account__cancel">',
      );
    });

    it("says when Plus that is set to end ends, with Keep Plus beside Change card in the row under the panel", () => {
      const plan = planOf(
        accountPage(view({ plan: PLUS, billing: paying({ endsAtPeriodEnd: true }) })),
      );
      expect(plan).toContain(
        '<p class="kt-account__plansub">Plus ends on December 28. After that your account is on Free.</p>',
      );
      // Keep Plus is a button of the row, in Change card's style: the pill is Get Plus's alone.
      expect(plan).toContain(
        `<div class="kt-account__manage">\n<div class="kt-account__acts">\n<form class="kt-account__actform" method="post" action="/account/plan/resume">\n<input type="hidden" name="form" value="${TOKEN}">\n<button class="btn btn--line btn--sm" type="submit">Keep Plus</button>\n</form>\n${CHANGE_CARD}\n</div>\n</div>`,
      );
      expect(plan).not.toMatch(/kt-account__pill|Cancel Plus|Not now|Renews on|<details/);
      const undated = planOf(
        accountPage(
          view({
            plan: PLUS,
            billing: paying({ endsAtPeriodEnd: true, periodEndsAt: undefined, cardForm: false }),
          }),
        ),
      );
      expect(undated).toContain(
        '<p class="kt-account__plansub">Plus ends at the end of the billing period. After that your account is on Free.</p>',
      );
      expect(undated).toContain(
        `<div class="kt-account__acts">\n<form class="kt-account__actform" method="post" action="/account/plan/resume">\n<input type="hidden" name="form" value="${TOKEN}">\n<button class="btn btn--line btn--sm" type="submit">Keep Plus</button>\n</form>\n</div>`,
      );
    });

    it("reads a stored date that has passed as no date", () => {
      const passed = new Date("2026-11-30T15:00:00Z");
      const renewing = planOf(
        accountPage(view({ plan: PLUS, billing: paying({ periodEndsAt: passed }) })),
      );
      expect(renewing).not.toMatch(/Renews on|November/);
      expect(renewing).toContain(
        "Plus stays on until the end of the billing period. After that your account is on Free.",
      );
      const ending = planOf(
        accountPage(
          view({ plan: PLUS, billing: paying({ endsAtPeriodEnd: true, periodEndsAt: passed }) }),
        ),
      );
      expect(ending).toContain("Plus ends at the end of the billing period.");
      expect(ending).not.toContain("November");
      // The very instant of the page's clock has passed too.
      const now = planOf(
        accountPage(
          view({ plan: PLUS, billing: paying({ periodEndsAt: new Date("2026-12-01T15:00:00Z") }) }),
        ),
      );
      expect(now).not.toContain("Renews on");
    });

    /** The row of a subscription whose payment failed: Change card, and Cancel Plus at once. */
    const CANCEL_AT_ONCE = `<div class="kt-account__manage kt-account__end">
<div class="kt-account__acts">
${CHANGE_CARD}
<details class="kt-account__cancel">
<summary class="btn btn--sm kt-account__danger"><span class="kt-account__when-closed">Cancel Plus</span><span class="kt-account__when-open">Not now</span></summary>
</details>
</div>
<form class="kt-account__confirm" method="post" action="/account/plan/cancel-now">
<input type="hidden" name="form" value="${TOKEN}">
<p class="kt-account__desc">Plus is cancelled at once, and Stripe stops trying the payment.</p>
<span><button class="btn btn--sm kt-account__yes" type="submit">Cancel Plus</button></span>
</form>
</div>`;

    it("keeps Plus on the page while Stripe retries a failed payment, says so in ink with no renewal date, and offers Change card and Cancel Plus at once", () => {
      const block = planOf(
        accountPage(view({ plan: PLUS, billing: paying({ status: "past_due" }) })),
      );
      expect(block).toContain('<h3 class="kt-account__planname">Ambaron Plus</h3>');
      expect(block).toContain(
        '<p class="kt-account__plansub">$20 a month. Up to five saved searches, checked twice a day</p>\n<p class="kt-account__plansub kt-account__plansub--ink">Your last payment for Plus failed. Plus stays on while Stripe retries the card, and ends if the retries fail. To fix it, change the card.</p>',
      );
      expect(block).toContain(CANCEL_AT_ONCE);
      expect(block).not.toMatch(
        /Keep Plus|Get Plus|See Plus|kt-account__pill|Renews on|Plus ends|December 28|overdue|on Free/,
      );
      // Set to end at the period's end before the payment failed: still the retry state, since
      // only the cancel at once acts on it.
      expect(
        planOf(
          accountPage(
            view({ plan: PLUS, billing: paying({ status: "past_due", endsAtPeriodEnd: true }) }),
          ),
        ),
      ).toBe(block);
      // Without the card form: the line without its last sentence, and no Change card.
      const noForm = planOf(
        accountPage(view({ plan: PLUS, billing: paying({ status: "past_due", cardForm: false }) })),
      );
      expect(noForm).toContain(
        '<p class="kt-account__plansub kt-account__plansub--ink">Your last payment for Plus failed. Plus stays on while Stripe retries the card, and ends if the retries fail.</p>',
      );
      expect(noForm).not.toMatch(/Change card|change the card/);
      expect(noForm).toContain(CANCEL_AT_ONCE.replace(`${CHANGE_CARD}\n`, ""));
      expect(
        accountPage(view({ plan: PLUS, billing: paying({ status: "past_due" }) })),
      ).not.toMatch(/<script/);
    });

    it("says in ink that Stripe stopped retrying and the account is on Free, whatever the stored plan, with Change card and Cancel Plus at once on its own route", () => {
      for (const plan of [{ ...PLUS, plan: "free" as const }, PLUS]) {
        const block = planOf(accountPage(view({ plan, billing: paying({ status: "unpaid" }) })));
        expect(block).toContain(
          '<p class="kt-account__plansub kt-account__plansub--ink">A payment for Plus failed and Stripe has stopped retrying it, so your account is on Free.</p>',
        );
        expect(block).toContain(CANCEL_AT_ONCE);
        expect(block).not.toMatch(
          /Keep Plus|Get Plus|See Plus|kt-account__pill|Renews on|Plus ends|retries the card/,
        );
      }
      // Change card only while the card page can be offered; the cancel stays.
      const noForm = planOf(
        accountPage(
          view({
            plan: { ...PLUS, plan: "free" as const },
            billing: paying({ status: "unpaid", cardForm: false }),
          }),
        ),
      );
      expect(noForm).not.toContain("Change card");
      expect(noForm).toContain(
        '<div class="kt-account__acts">\n<details class="kt-account__cancel">',
      );
    });

    it("says under the plan's lines that the page may be behind while an ask of the provider is owed", () => {
      const CHECKING =
        '<p class="kt-account__plansub">Ambaron is checking your plan with Stripe, so this page may be a few minutes behind.</p>';
      const renewing = planOf(
        accountPage(view({ plan: PLUS, billing: paying({ checking: true }) })),
      );
      expect(renewing).toContain(
        `<p class="kt-account__plansub">Renews on December 28.</p>\n${CHECKING}`,
      );
      const free = planOf(
        accountPage(view({ billing: { ...BILLING_OFF, connected: true, checking: true } })),
      );
      expect(free).toContain(CHECKING);
      expect(planOf(accountPage(view({ plan: PLUS, billing: paying() })))).not.toContain(
        "checking your plan",
      );
    });

    it("offers nothing to press on Plus with payments off or no customer at the provider", () => {
      for (const billing of [BILLING_OFF, paying({ hasProviderCustomer: false })]) {
        const plan = planOf(accountPage(view({ plan: PLUS, billing })));
        expect(plan).toContain('<h3 class="kt-account__planname">Ambaron Plus</h3>');
        expect(plan).not.toMatch(/<form|<details|kt-account__pill|Change card|Renews on/);
      }
    });

    it("takes the price from the settings and types no figure of its own", () => {
      const plan = planOf(
        accountPage(view({ plan: { ...PLUS, plusPriceDollars: 25 }, billing: paying() })),
      );
      expect(plan).toContain("$25 a month.");
      expect(plan).not.toContain("$20");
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
            plan: PLUS,
            timezone: "America/Los_Angeles",
            billing: paying({ periodEndsAt: late }),
          }),
        ),
      );
      expect(pacific).toContain("Renews on December 28.");
      const nextYear = planOf(
        accountPage(view({ plan: PLUS, billing: paying({ periodEndsAt: january }) })),
      );
      expect(nextYear).toContain("Renews on January 15, 2027.");
    });
  });

  // The Sign-in row in its three states (docs/account.md, "Signing in with Google"), and the
  // email's tag, which is worked out from the same view.
  describe("the Sign-in row and the email's tag", () => {
    const TOKEN = "f".repeat(64);
    const ACCOUNT_ID = "3f2a9c1e-7b4d-4e8f-a6c5-1d0b9e8f7a62";
    const CONNECTED: GoogleAccountView = {
      state: "connected",
      id: ACCOUNT_ID,
      email: "name@example.com",
      authoritative: true,
    };
    /** The Sign-in row as written, from its block to the sign-out form after it. */
    const rowOf = (html: string) => {
      const start = html.indexOf(
        '<div class="kt-account__row kt-account__row--stack" id="signin">',
      );
      expect(start).toBeGreaterThan(-1);
      return html.slice(
        start,
        html.indexOf('<form class="kt-account__row" method="post" action="/signout">'),
      );
    };
    const tagOf = (over: Partial<AccountView>) =>
      /<span class="(tagc[^"]*)">(Verified by Google|Not verified)<\/span>/
        .exec(accountPage(view(over)))
        ?.slice(1);
    const GOOD = ["tagc tagc--good", "Verified by Google"];
    const NOT = ["tagc", "Not verified"];

    it("off: the texted link, and nothing to press", () => {
      const row = rowOf(accountPage(view()));
      expect(row).toBe(
        '<div class="kt-account__row kt-account__row--stack" id="signin">\n<p class="kt-account__name">Sign-in</p>\n<span class="kt-account__value">A link texted to your phone</span>\n</div>\n',
      );
      expect(SIGNIN_BY_LINK).toBe("A link texted to your phone");
      expect(tagOf({})).toEqual(NOT);
    });

    it("none: the texted link, and Connect Google as a link to the start of the connect, drawn as the small outline button", () => {
      const row = rowOf(accountPage(view({ google: { state: "none" } })));
      expect(GOOGLE_START.connect).toBe("/auth/google/start?for=connect");
      expect(row).toBe(
        `<div class="kt-account__row kt-account__row--stack" id="signin">\n<p class="kt-account__name">Sign-in</p>\n<span class="kt-account__right"><span class="kt-account__value">A link texted to your phone</span><a class="btn btn--line btn--sm" href="${GOOGLE_START.connect}">Connect Google</a></span>\n</div>\n`,
      );
      expect(row).not.toMatch(/<form|<button/);
      expect(tagOf({ google: { state: "none" } })).toEqual(NOT);
    });

    it("connected: Google with its address, or the texted link, and Disconnect with the form token and the account's id", () => {
      const row = rowOf(accountPage(view({ google: CONNECTED })));
      expect(row).toContain(
        '<span class="kt-account__value kt-account__email">Google (name@example.com), or a link texted to your phone</span>',
      );
      expect(googleConnectedLine("name@example.com")).toBe(
        "Google (name@example.com), or a link texted to your phone",
      );
      const forms = [
        ...row.matchAll(
          /<form class="kt-account__actform" method="post" action="([^"]*)">\n<input type="hidden" name="form" value="([^"]*)">\n<input type="hidden" name="account" value="([^"]*)">\n<button class="btn btn--line btn--sm" type="submit">([^<]*)<\/button>\n<\/form>/g,
        ),
      ].map((m) => m.slice(1));
      expect(forms).toEqual([["/account/google/disconnect", TOKEN, ACCOUNT_ID, "Disconnect"]]);
      expect([...row.matchAll(/<input /g)]).toHaveLength(2);
      expect(row).not.toContain("Connect Google");
      expect(row).not.toContain("<a ");
    });

    it("draws no state but the three, and no word of a link waiting to be allowed", () => {
      for (const google of [
        { state: "off" },
        { state: "none" },
        CONNECTED,
      ] as GoogleAccountView[]) {
        const html = accountPage(view({ google }));
        expect(html, google.state).not.toMatch(
          /waiting|allow|pending|Remove<|\/account\/google\/(connect|allow|remove)\b/i,
        );
        expect(html, google.state).not.toMatch(/<script|\sstyle=|\son[a-z]+=/i);
      }
    });

    it("escapes an address with markup in it, in the row and the tag's line", () => {
      const nasty = `<img src=x onerror="alert(1)">'&@gmail.com`;
      const html = accountPage(view({ email: nasty, google: { ...CONNECTED, email: nasty } }));
      expect(html).not.toContain("<img");
      expect(html).not.toContain('onerror="');
      expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;@gmail.com");
      // And the account's id, which is ours, is escaped all the same.
      expect(accountPage(view({ google: { ...CONNECTED, id: `"><b>` } }))).toContain(
        'name="account" value="&quot;&gt;&lt;b&gt;"',
      );
    });

    it("says under the heading how this browser is signed in: Google's address only for a Google session of a connected account", () => {
      const lineOf = (over: Partial<AccountView>) =>
        /<p class="kt-account__who">[\s\S]*?<\/p>/.exec(accountPage(view(over)))?.[0];
      const BY_PHONE =
        '<p class="kt-account__who">Signed in as <span class="kt-account__mono">+*******0142</span></p>';
      expect(lineOf({ signedInByGoogle: true, google: CONNECTED })).toBe(
        '<p class="kt-account__who">Signed in with Google as <span class="kt-account__email">name@example.com</span></p>',
      );
      // The address is Google's, not the card's, and escaped.
      expect(
        lineOf({
          email: "card@example.com",
          signedInByGoogle: true,
          google: { ...CONNECTED, email: `<b>"x"</b>@example.com` },
        }),
      ).toBe(
        '<p class="kt-account__who">Signed in with Google as <span class="kt-account__email">&lt;b&gt;&quot;x&quot;&lt;/b&gt;@example.com</span></p>',
      );
      // A texted link's session, or a Google session whose row is not connected: the phone.
      expect(lineOf({ signedInByGoogle: false, google: CONNECTED })).toBe(BY_PHONE);
      for (const google of [{ state: "off" }, { state: "none" }] as GoogleAccountView[]) {
        expect(lineOf({ signedInByGoogle: true, google })).toBe(BY_PHONE);
      }
    });

    it("lets a long address wrap inside its value", () => {
      const long = "a.very.long.name.for.testing.the.wrap@subdomain.example-company.co.uk";
      const row = rowOf(accountPage(view({ google: { ...CONNECTED, email: long } })));
      expect(row).toContain(
        `<span class="kt-account__value kt-account__email">Google (${long}), or a link texted to your phone</span>`,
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
});
