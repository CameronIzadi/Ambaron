// The search page (docs/searches.md, "The search on the website"): a customer of the website alone
// keeps a search with their own form, which the listings provider is asked about once before
// anything is stored; it is active at once and its first email goes at once with up to five cars;
// a change replaces it and carries the cars already shown; Pause, Resume and Stop move it; "Or
// describe it" fills the form from a sentence and stores nothing; the page shows the search's
// words and state and never a car. The provider and the mail are stand-ins; every customer, car
// and address is made up.

import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEARCH_WORDS, searchLimitLine, searchProblemLine } from "../src/account/search-pages.js";
import { MAIL_WORDS } from "../src/alerts/mail.js";
import { resumeLink } from "../src/alerts/mail-links.js";
import { MAIL_PAGE_WORDS } from "../src/alerts/mail-pages.js";
import { stopSearchMail } from "../src/alerts/mail-store.js";
import { actions, listingCalls, listings, searches, webSessions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { escapeHtml } from "../src/site/html.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, type TestDatabase } from "./helpers.js";
import { fakeListings, PAST_OVERLAP_MINUTES } from "./search-helpers.js";
import { customerRow, webCustomer } from "./watch-mail-fixtures.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const COOKIE = "__Host-ambaron_session";
const POSTAL = "100 Example Street, Miami, FL 33101";

/**
 * Pauses a running search as the idle pause does (src/alerts/mail-housekeeping.ts), at the clock's
 * time, and gives its email's Resume link.
 */
async function idlePaused(h: Harness, customerId: string, searchId: string): Promise<string> {
  const pausedAt = h.clock.now();
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(searches)
      .set({ status: "paused", idlePausedAt: pausedAt })
      .where(and(eq(searches.id, searchId), eq(searches.customerId, customerId))),
  );
  return resumeLink(
    h.ambaron.config.PUBLIC_BASE_URL,
    h.ambaron.vault,
    customerId,
    searchId,
    pausedAt,
  );
}

interface Customer {
  h: Harness;
  customerId: string;
  email: string;
  cookie: string;
  token: string;
}

/** A customer of the website alone, signed in, with the form token of the session. */
async function signedIn(): Promise<Customer> {
  const h = harness(database, {
    mayTextFor: "wired",
    settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: POSTAL },
  });
  h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
  const { customerId, email } = await webCustomer(h.ambaron.db);
  const secret = randomBytes(32).toString("base64url");
  const now = h.clock.now();
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(webSessions).values({
      customerId,
      via: "link",
      secretHash: createHash("sha256").update(secret).digest("hex"),
      expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
      lastUsedAt: now,
      createdAt: now,
    }),
  );
  const cookie = `${COOKIE}=${secret}`;
  const html = await (
    await h.ambaron.http.request("/account/search", { headers: { cookie } })
  ).text();
  const token = /name="form" value="([0-9a-f]{64})"/.exec(html)?.[1] ?? "";
  expect(token).not.toBe("");
  return { h, customerId, email, cookie, token };
}

async function get(customer: Customer, path: string): Promise<Response> {
  return customer.h.ambaron.http.request(path, { headers: { cookie: customer.cookie } });
}

async function post(
  customer: Customer,
  path: string,
  fields: Record<string, string>,
  token = customer.token,
): Promise<Response> {
  return customer.h.ambaron.http.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: customer.cookie,
    },
    body: new URLSearchParams({ form: token, ...fields }).toString(),
  });
}

const CR_V = {
  make: "Honda",
  model: "CR-V",
  yearFrom: "",
  yearTo: "",
  priceMax: "",
  milesMax: "",
  condition: "either",
  zip: "33101",
  miles: "50",
};

const liveSearches = (h: Harness, customerId: string) =>
  systemRun(h.ambaron.db, (tx) =>
    tx.select().from(searches).where(eq(searches.customerId, customerId)),
  );

const fakeMail = (h: Harness) => {
  const fake = h.ambaron.fakeBuyerMail;
  if (!fake) {
    throw new Error("the stand-in should be on");
  }
  return fake;
};

/** The "View listing" links of an email's HTML part. */
const carLinks = (html: string | undefined) =>
  new Set([...(html ?? "").matchAll(/\/go\/[A-Za-z0-9_.-]+/g)].map((m) => m[0]));

describe("the search page", () => {
  it("is a private page under the Plan view, with no search, the form and Or describe it", async () => {
    const customer = await signedIn();
    const response = await get(customer, "/account/search");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    const html = await response.text();
    expect(html).not.toContain("<script");
    expect(html).toContain('class="kt-account__back" href="/account"');
    expect(html).toContain(SEARCH_WORDS.none);
    expect(html).toContain(`action="/account/search/save#search-form"`);
    expect(html).toContain(SEARCH_WORDS.describe);
    // A visit is a sign the customer reads what Ambaron sends.
    expect((await customerRow(customer.h.ambaron.db, customer.customerId))?.mailActiveAt).toEqual(
      customer.h.clock.now(),
    );
  });

  it("saves a search active at once, asks the provider once, and emails up to five cars that match now", async () => {
    const customer = await signedIn();
    const { h } = customer;
    for (let n = 0; n < 7; n += 1) {
      fakeListings(h).add({ make: "Honda", model: "CR-V" });
    }
    const response = await post(customer, "/account/search/save", CR_V);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account/search");

    const [search] = await liveSearches(h, customer.customerId);
    expect(search).toMatchObject({
      status: "active",
      makes: ["Honda"],
      models: ["CR-V"],
      postalCode: "33101",
      readBackActionId: null,
    });
    const calls = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(listingCalls).where(eq(listingCalls.customerId, customer.customerId)),
    );
    expect(calls.map((call) => call.kind)).toEqual(["search"]);
    const sent = fakeMail(h).sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(customer.email);
    expect(sent[0]?.subject).toBe("Your car search is saved");
    expect(sent[0]?.text).toContain(MAIL_WORDS.firstLead);
    expect(carLinks(sent[0]?.html).size).toBe(5);
    const shown = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(listings)
        .where(and(eq(listings.searchId, search?.id ?? ""), eq(listings.status, "shown"))),
    );
    expect(shown).toHaveLength(5);
    // Recorded once, as the customer asked for it: not an unasked message.
    const mails = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, customer.customerId)),
    );
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ kind: "mail.send", status: "sent" });
    expect(mails[0]?.payload).toMatchObject({ kind: "first", searchId: search?.id });
    expect(mails[0]?.payload.unasked).toBeUndefined();

    // The page shows the search's words and state, and no car.
    const html = await (await get(customer, "/account/search")).text();
    expect(html).toContain(escapeHtml("Honda CR-V"));
    expect(html).toContain(SEARCH_WORDS.firstCheck);
    expect(html).not.toContain("/go/");
    expect(html).not.toContain("$");
  });

  it("refuses a second search on Free, and a form that is wrong, storing nothing", async () => {
    const customer = await signedIn();
    const { h } = customer;
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    expect((await post(customer, "/account/search/save", CR_V)).status).toBe(303);
    const page = await (await get(customer, "/account/search")).text();
    expect(page).toContain(searchLimitLine(1));
    expect(page).not.toContain('action="/account/search/save');

    const again = await post(customer, "/account/search/save", { ...CR_V, model: "Pilot" });
    expect(again.status).toBe(409);
    expect(await liveSearches(h, customer.customerId)).toHaveLength(1);

    const other = await signedIn();
    const wrong = await post(other, "/account/search/save", { ...CR_V, zip: "331" });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain(escapeHtml(searchProblemLine("zip", 1)));
    expect(await liveSearches(other.h, other.customerId)).toHaveLength(0);
  });

  it("refuses a make the provider matches to nothing, and stores nothing", async () => {
    const customer = await signedIn();
    const refused = await post(customer, "/account/search/save", { ...CR_V, make: "Zzyzx" });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(escapeHtml(searchProblemLine("not_found", 1)));
    expect(await liveSearches(customer.h, customer.customerId)).toHaveLength(0);
    expect(fakeMail(customer.h).sent).toHaveLength(0);
  });

  it("changes a search as a new one that replaces it, and emails only cars not shown before", async () => {
    const customer = await signedIn();
    const { h } = customer;
    for (let n = 0; n < 3; n += 1) {
      fakeListings(h).add({ make: "Honda", model: "CR-V" });
    }
    await post(customer, "/account/search/save", CR_V);
    const [old] = await liveSearches(h, customer.customerId);
    const filled = await (await get(customer, `/account/search?change=${old?.id}`)).text();
    expect(filled).toContain(SEARCH_WORDS.changeSearch);
    expect(filled).toContain(`name="replaces" value="${old?.id}"`);
    fakeListings(h).add({ make: "Honda", model: "CR-V" });

    const changed = await post(customer, "/account/search/save", {
      ...CR_V,
      miles: "100",
      replaces: old?.id ?? "",
    });
    expect(changed.status).toBe(303);
    const rows = await liveSearches(h, customer.customerId);
    expect(rows.find((row) => row.id === old?.id)?.status).toBe("replaced");
    const now = rows.find((row) => row.id !== old?.id);
    expect(now).toMatchObject({ status: "active", replaces: old?.id, radiusMiles: 100 });
    // The second email carries only cars not shown before, and the cars already shown are carried
    // over as shown, so none is emailed twice.
    const mails = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, customer.customerId)),
    );
    const carsOf = (payload: Record<string, unknown>) => (payload.cars ?? []) as string[];
    const firstMail = mails.find((mail) => mail.payload.searchId === old?.id);
    const secondMail = mails.find((mail) => mail.payload.searchId === now?.id);
    const vinsOf = async (ids: string[]) =>
      (await systemRun(h.ambaron.db, (tx) => tx.select().from(listings)))
        .filter((row) => ids.includes(row.id))
        .map((row) => row.vin);
    const before = await vinsOf(carsOf(firstMail?.payload ?? {}));
    const after = await vinsOf(carsOf(secondMail?.payload ?? {}));
    expect(before.length).toBeGreaterThan(0);
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((vin) => before.includes(vin))).toEqual([]);
    const carried = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ vin: listings.vin })
        .from(listings)
        .where(and(eq(listings.searchId, now?.id ?? ""), eq(listings.status, "shown"))),
    );
    expect(carried.map((row) => row.vin).sort()).toEqual([...before, ...after].sort());
  });

  it("pauses, resumes and stops a search, and refuses a form with another token", async () => {
    const customer = await signedIn();
    const { h } = customer;
    await post(customer, "/account/search/save", CR_V);
    const [search] = await liveSearches(h, customer.customerId);
    const id = search?.id ?? "";

    expect(
      (await post(customer, "/account/search/pause", { search: id }, "0".repeat(64))).status,
    ).toBe(403);
    expect((await post(customer, "/account/search/pause", { search: id })).status).toBe(303);
    expect((await liveSearches(h, customer.customerId))[0]?.status).toBe("paused");
    expect(await (await get(customer, "/account/search")).text()).toContain(
      escapeHtml(SEARCH_WORDS.paused),
    );

    h.clock.advanceMinutes(5);
    expect((await post(customer, "/account/search/resume", { search: id })).status).toBe(303);
    expect((await liveSearches(h, customer.customerId))[0]).toMatchObject({
      status: "active",
      resumedAt: h.clock.now(),
    });

    expect((await post(customer, "/account/search/stop", { search: id })).status).toBe(303);
    expect((await liveSearches(h, customer.customerId))[0]?.status).toBe("ended");
    expect(await (await get(customer, "/account/search")).text()).toContain(SEARCH_WORDS.none);
  });

  it("fills the form from a sentence the provider reads, and stores nothing", async () => {
    const customer = await signedIn();
    const { h } = customer;
    const response = await post(customer, "/account/search/describe", {
      sentence: "a used 2021 Honda CR-V under $30k near 33101",
      zip: "",
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(SEARCH_WORDS.filled);
    expect(html).toContain('name="make" value="Honda"');
    expect(html).toContain('name="model" value="CR-V"');
    expect(html).toContain('name="priceMax" value="30000"');
    expect(html).toContain('name="zip" value="33101"');
    expect(html).toContain('<option value="used" selected>');
    expect(await liveSearches(h, customer.customerId)).toHaveLength(0);

    const unread = await post(customer, "/account/search/describe", { sentence: "x", zip: "" });
    expect(unread.status).toBe(400);
    expect(await unread.text()).toContain(escapeHtml(searchProblemLine("too_short", 1)));
  });

  it("resumes a search from an email's Resume link only by its button, for the customer it names", async () => {
    const customer = await signedIn();
    const { h } = customer;
    await post(customer, "/account/search/save", CR_V);
    const [search] = await liveSearches(h, customer.customerId);
    const link = new URL(await idlePaused(h, customer.customerId, search?.id ?? ""));

    const opened = await h.ambaron.http.request(link.pathname);
    expect(opened.status).toBe(200);
    expect((await liveSearches(h, customer.customerId))[0]?.status).toBe("paused");

    const pressed = await h.ambaron.http.request(link.pathname, {
      method: "POST",
      headers: { origin: h.ambaron.config.PUBLIC_BASE_URL, "sec-fetch-site": "same-origin" },
    });
    expect(pressed.status).toBe(200);
    expect(await pressed.text()).toContain(MAIL_PAGE_WORDS.resumedHeading);
    expect((await liveSearches(h, customer.customerId))[0]?.status).toBe("active");

    const dead = await h.ambaron.http.request(`${link.pathname}x`);
    expect(dead.status).toBe(404);
  });

  it("resumes only the one idle pause its link was made for, and never turns a stopped email back on", async () => {
    const customer = await signedIn();
    const { h } = customer;
    await post(customer, "/account/search/save", CR_V);
    const [search] = await liveSearches(h, customer.customerId);
    const id = search?.id ?? "";
    const press = (link: string) =>
      h.ambaron.http.request(new URL(link).pathname, {
        method: "POST",
        headers: { origin: h.ambaron.config.PUBLIC_BASE_URL, "sec-fetch-site": "same-origin" },
      });
    const row = async () => {
      const [stored] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(searches).where(eq(searches.id, id)),
      );
      return stored;
    };

    // An old idle pause's link, after the customer resumed and later paused the search themself.
    const old = await idlePaused(h, customer.customerId, id);
    await post(customer, "/account/search/resume", { search: id });
    expect((await row())?.idlePausedAt).toBeNull();
    await post(customer, "/account/search/pause", { search: id });
    // Refused, as a search that is no longer the one paused (MAIL_PAGE_WORDS.notResumedEnded).
    const refused = await press(old);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(escapeHtml(MAIL_PAGE_WORDS.notResumedEnded));
    expect((await row())?.status).toBe("paused");

    // A link made for this pause resumes it, and leaves the search's stopped email stopped.
    h.clock.advanceMinutes(60);
    await post(customer, "/account/search/resume", { search: id });
    const current = await idlePaused(h, customer.customerId, id);
    await stopSearchMail(h.ambaron.db, {
      customerId: customer.customerId,
      searchId: id,
      now: h.clock.now(),
    });
    expect(await (await press(current)).text()).toContain(MAIL_PAGE_WORDS.resumedHeading);
    const resumed = await row();
    expect(resumed?.status).toBe("active");
    expect(resumed?.mailOffAt).not.toBeNull();
    expect(resumed?.idlePausedAt).toBeNull();
  });
});
