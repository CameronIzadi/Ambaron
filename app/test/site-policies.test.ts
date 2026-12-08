// The privacy policy and the terms (docs/policies.md) as the app serves them: drafts in the public
// class, with their notice and noindex; every section the list at the top names is there; neither
// page holds an address, a put-off feature, a promise of a result or a figure the settings do not
// give; and every period the privacy page states is the period the code keeps things for, so a
// change in code fails here until the page is changed with it.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMPROVE_SENTENCE } from "../src/account/account-page.js";
import { GOOGLE_COOKIE_LIFE_MS } from "../src/account/google.js";
import { CONSENT_LINE } from "../src/account/pages.js";
import { LINK_LIFE_MINUTES, SESSION_IDLE_MS, SESSION_LIFE_MS } from "../src/account/service.js";
import { SIGNUP_LIFE_MS } from "../src/account/signups.js";
import { NOTIFIED_KEEP_DAYS } from "../src/billing/pass-waitlist.js";
import { planName } from "../src/billing/plan-names.js";
import { ATTEMPTS_KEEP_MS } from "../src/check/store.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { signinLinks } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { FULL_NOT_A_QUOTE, TAX_ONLY_NOT_A_QUOTE } from "../src/estimate/wording.js";
import { TURNED_AWAY_KEPT_MS } from "../src/events/router.js";
import { DELETE_FRESH_MS } from "../src/http/account.js";
import { CONSIDERED_LIFE_MS, ENDED_SEARCH_LIFE_MS, SHOWN_LIFE_MS } from "../src/listings/store.js";
import { escapeHtml } from "../src/site/html.js";
import {
  fillWords,
  keptFor,
  POLICIES_DRAFT,
  policyNotice,
  policyWords,
} from "../src/site/policies.js";
import { PUBLIC_CSP } from "../src/site/policy.js";
import { carsRange, counted } from "../src/site/settings.js";
import { freshDatabase, type Harness, harness, replyOnce } from "./helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  h = harness(database);
});
afterAll(async () => {
  await database.close();
});

const PATHS = ["/privacy", "/terms"];
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

async function page(path: string): Promise<string> {
  const response = await h.ambaron.http.request(path);
  expect(response.status, path).toBe(200);
  return response.text();
}

/** What a reader sees: the markup without its tags. */
function words(html: string): string {
  return html
    .replace(/<head>[\s\S]*?<\/head>/, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
};

/** "a day", "two days", "10 minutes", "45 days" in milliseconds. Anything else fails the test. */
function periodMs(text: string): number {
  const match = /^(a|one|two|three|four|five|six|seven|eight|nine|\d+) (minute|hour|day)s?$/.exec(
    text,
  );
  expect(match, `a period the test cannot read: "${text}"`).not.toBe(null);
  const [, count = "", unit = ""] = match ?? [];
  const n = NUMBER_WORDS[count] ?? Number(count);
  return n * { minute: MINUTE_MS, hour: 60 * MINUTE_MS, day: DAY_MS }[unit as "minute"];
}

/** Every period the page marks, by its name, with what it says. */
function periods(html: string): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const m of html.matchAll(/<span data-period="([a-z-]+)">([^<]+)<\/span>/g)) {
    const name = String(m[1]);
    found.set(name, [...(found.get(name) ?? []), periodMs(String(m[2]))]);
  }
  return found;
}

describe("the two policy pages", () => {
  it("are public pages, sent with noindex while they are drafts", async () => {
    for (const path of PATHS) {
      const response = await h.ambaron.http.request(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toBe(PUBLIC_CSP);
      expect(response.headers.get("cache-control"), path).toBe(null);
      expect(response.headers.get("x-robots-tag"), path).toBe(POLICIES_DRAFT ? "noindex" : null);
    }
  });

  it("open with the draft notice, and mark their own link in the footer", async () => {
    expect(POLICIES_DRAFT).toBe(true);
    expect(policyNotice()).toBe("Draft. Not yet in force. Last changed 1 December 2026.");
    for (const path of PATHS) {
      const html = await page(path);
      expect(html, path).toContain(`<p class="kt-legal__notice">${escapeHtml(policyNotice())}</p>`);
      expect(html, path).toContain(`<a href="${path}" aria-current="page">`);
    }
  });

  it("list the two documents beside the text, each page marking itself and linking to the other", async () => {
    const DOCUMENTS: [string, string][] = [
      ["/terms", "Terms of service"],
      ["/privacy", "Privacy policy"],
    ];
    for (const path of PATHS) {
      const html = await page(path);
      const list = /<nav class="kt-legal__docs" aria-label="Policies">[\s\S]*?<\/nav>/.exec(
        html,
      )?.[0];
      expect(list, path).toBeDefined();
      const links = [
        ...(list ?? "").matchAll(
          /<a class="kt-legal__doc" href="([^"]+)"( aria-current="page")?>([^<]+)<\/a>/g,
        ),
      ];
      expect(
        links.map((m) => [m[1], m[3]]),
        path,
      ).toEqual(DOCUMENTS);
      // The open document is the one marked, and the only one.
      expect(
        links.filter((m) => m[2] !== undefined).map((m) => m[1]),
        path,
      ).toEqual([path]);
      // The list comes before the title in the page's order, as it is first on a phone.
      expect(html.indexOf("kt-legal__docs"), path).toBeLessThan(html.indexOf('id="legal-h"'));
    }
  });

  it("have every section their list names, and nothing the list leaves out", async () => {
    for (const path of PATHS) {
      const html = await page(path);
      const toc = /<nav class="kt-legal__toc"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
      const named = [...toc.matchAll(/href="#([a-z-]+)"/g)].map((m) => String(m[1]));
      const sections = [...html.matchAll(/<section class="kt-legal__sec" id="([a-z-]+)"/g)].map(
        (m) => String(m[1]),
      );
      expect(named.length, path).toBeGreaterThan(5);
      expect(named, path).toEqual(sections);
      for (const anchor of html.matchAll(/href="#([a-z-]+)"/g)) {
        expect(html, `${path}: #${anchor[1]}`).toContain(`id="${anchor[1]}"`);
      }
    }
  });

  it("end with no email field and post nowhere", async () => {
    for (const path of PATHS) {
      const html = await page(path);
      expect(html, path).not.toMatch(/<form\b/);
      expect(html, path).not.toContain('id="close"');
    }
  });
});

describe("what the pages may not say", () => {
  const defaults = loadConfig({});
  const prices = [
    defaults.OWNER_SMALL_QUARTER_DOLLARS,
    defaults.OWNER_SMALL_YEAR_DOLLARS,
    defaults.OWNER_HOUSEHOLD_QUARTER_DOLLARS,
    defaults.OWNER_HOUSEHOLD_YEAR_DOLLARS,
    defaults.PASS_PRICE_DOLLARS,
  ].map((amount) => `$${amount.toLocaleString("en-US")}`);

  it("holds no email address, no address on the web, and never ambaron.com", async () => {
    for (const path of PATHS) {
      const html = await page(path);
      expect(html, path).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]/);
      expect(html, path).not.toMatch(/(?:https?:)?\/\/[a-z0-9]|www\./i);
      expect(html, path).not.toMatch(/ambaron\.com/i);
      expect(words(html), path).not.toMatch(/\b[a-z0-9-]+\.(?:com|ai|org|net|io|gov|app|co|us)\b/i);
    }
  });

  it("never says the Buying Pass is not on sale yet, planned or to come", async () => {
    // The owner, 2 December 2026, for every page a visitor reads, and on 4 December for these two:
    // the pass is written as a product, in the present tense.
    for (const path of PATHS) {
      const text = words(await page(path));
      expect(text, path).not.toMatch(
        /not on sale|on sale yet|when it is on sale|once the Buying Pass|opens first|as planned|is planned for|would then|It would be|contacts no dealer today/i,
      );
    }
    const terms = words(await page("/terms"));
    expect(terms).toContain(`The Buying Pass is one payment of $${defaults.PASS_PRICE_DOLLARS}`);
    expect(terms).toContain("The Buying Pass is for buyers whose ZIP code is in Florida.");
  });

  it("names none of the pass's put-off parts: a financing comparison, contract review, pickup or delivery", async () => {
    const PUT_OFF: Record<string, RegExp> = {
      "a financing comparison": /financ|\bloans?\b|lender|\bAPR\b/i,
      "contract review": /contract|paperwork|e-signature|before you sign/i,
      "pickup or delivery": /deliver|\bpick ?up\b|\bpickup\b|shipp/i,
    };
    for (const path of PATHS) {
      // Plus's own loan and insurance checks (Cameron, 2026-12-07) are not the pass's financing
      // comparison, which stays put off: their phrase is taken out before the pattern is asked.
      const text = words(await page(path)).replace(/\bloan and insurance\b/gi, "");
      for (const [what, pattern] of Object.entries(PUT_OFF)) {
        expect(text, `${path}: ${what}`).not.toMatch(pattern);
      }
    }
  });

  it('says "guarantee" only as "no guarantee"', async () => {
    for (const path of PATHS) {
      const text = words(await page(path));
      for (const m of text.matchAll(/guarant/gi)) {
        expect(text.slice(Math.max(0, (m.index ?? 0) - 3), m.index), path).toBe("no ");
      }
    }
  });

  it("states no dollar figure but the plans' prices, which are the settings' defaults", async () => {
    for (const path of PATHS) {
      const text = words(await page(path));
      for (const figure of text.match(/\$\s?\d[\d,.]*/g) ?? []) {
        expect(prices, `${path}: ${figure}`).toContain(figure.replace(/[.,]$/, ""));
      }
    }
    const terms = await page("/terms");
    expect(terms).toContain(
      `<strong>${planName("owner_small")}, ${prices[0]} every 3 months or ${prices[1]} a year, for ${carsRange(1, defaults.CARS_MAX_OWNER_SMALL)}:</strong>`,
    );
    expect(terms).toContain(
      `<strong>${planName("owner_household")}, ${prices[2]} every 3 months or ${prices[3]} a year, for ${carsRange(defaults.CARS_MAX_OWNER_SMALL + 1, defaults.CARS_MAX_OWNER_HOUSEHOLD)}:</strong>`,
    );
    expect(terms).toContain(`<strong>The Buying Pass, ${prices[4]} once:</strong>`);
    expect(terms).toContain(`It lasts ${defaults.PASS_DAYS} days, or until you buy a car.`);
    expect(terms).toContain(
      `texting Ambaron from any phone, ${defaults.TEXTS_PER_MONTH_PAID} texts a month`,
    );
    // Free does not text: no count of its texts is stated.
    expect(words(terms)).not.toMatch(/Free:[^.]*texts a month/);
    // The pass's free quarter, from its settings.
    expect(words(terms)).toContain(
      `Every Buying Pass includes ${counted(defaults.PASS_CREDIT_DAYS, "day", "days")} of ${planName("owner_small")}, whether or not you buy a car.`,
    );
    expect(words(terms)).toContain(
      `anytime within ${counted(defaults.PASS_CREDIT_MONTHS, "month", "months")} of buying the pass`,
    );
  });
});

describe("the words taken from the code", () => {
  it("quote the account page's switch and the estimate's own sentences, as the code has them", async () => {
    expect(await page("/privacy")).toContain(escapeHtml(IMPROVE_SENTENCE));
    const terms = await page("/terms");
    expect(terms).toContain(escapeHtml(FULL_NOT_A_QUOTE));
    expect(terms).toContain(escapeHtml(TAX_ONLY_NOT_A_QUOTE));
  });

  it("give the texting consent in the sign-up page's own words", async () => {
    const consent =
      "By texting Ambaron you agree to get texts about your car search, your account, and your plan. Message frequency varies. Message and data rates may apply. Reply STOP to stop alerts, HELP for help.";
    expect(CONSENT_LINE).toContain(consent);
    expect(await page("/terms")).toContain(consent);
  });

  it("stop the start for a word the code does not give", () => {
    expect(() => fillWords("policies/x.html", "<p>{{nobody}}</p>", {})).toThrow(/nobody/);
    expect(fillWords("policies/x.html", "<p>{{a}}</p>", { a: "<b>" })).toBe("<p>&lt;b&gt;</p>");
  });
});

describe("the periods the privacy page states", () => {
  it("are the periods in code", async () => {
    const found = periods(await page("/privacy"));
    const inCode: Record<string, number> = {
      signup: SIGNUP_LIFE_MS,
      "link-life": LINK_LIFE_MINUTES * MINUTE_MS,
      "session-life": SESSION_LIFE_MS,
      "session-idle": SESSION_IDLE_MS,
      "turned-away": TURNED_AWAY_KEPT_MS,
      considered: CONSIDERED_LIFE_MS,
      shown: SHOWN_LIFE_MS,
      "ended-search": ENDED_SEARCH_LIFE_MS,
      "google-cookie": GOOGLE_COOKIE_LIFE_MS,
      // How recent a sign-in "Delete my data" asks for (docs/account.md, "Delete my data").
      "delete-fresh": DELETE_FRESH_MS,
      // How long the free check keeps a network address's hash for its limits (docs/check.md).
      "check-attempt": ATTEMPTS_KEEP_MS,
    };
    // The one period no constant names, a sign-in link's record, is held by the next test.
    expect([...found.keys()].sort()).toEqual([...Object.keys(inCode), "link-kept"].sort());
    for (const [name, ms] of Object.entries(inCode)) {
      for (const stated of found.get(name) ?? []) {
        expect(stated, name).toBe(ms);
      }
    }
  });

  it("include the life of a sign-in link's record, as housekeeping deletes it", async () => {
    const [kept = 0] = periods(await page("/privacy")).get("link-kept") ?? [];
    const own = harness(database, { script: replyOnce("Hi!") });
    const phone = "+12015559871";
    await own.text(phone, "hello");
    const { customerId } = await own.scopeFor(phone);
    const count = () =>
      systemRun(own.ambaron.db, (tx) =>
        tx.$count(signinLinks, eq(signinLinks.customerId, customerId)),
      );
    own.ambaron.account.requestLink(phone);
    await own.ambaron.account.settled();
    expect(await count()).toBe(1);

    own.clock.advanceMinutes(kept / MINUTE_MS - 1);
    await own.ambaron.account.sweep();
    expect(await count()).toBe(1);
    own.clock.advanceMinutes(2);
    await own.ambaron.account.sweep();
    expect(await count()).toBe(0);
  });
});

describe("what the two pages say of the Buying Pass's waitlist", () => {
  it("states how long an entry is kept from the settings and the sweep's own constant", async () => {
    const privacy = await page("/privacy");
    expect(privacy).toContain("<strong>An entry on the Buying Pass waitlist</strong>");
    // The harness runs with the loader's default, 730 days.
    // Said as the other periods are: housekeeping deletes it at its next pass after that age.
    expect(privacy).toContain("or two years after you joined.");
    expect(privacy).not.toContain("two years at the latest");
    expect(privacy).toContain(`It is deleted ${NOTIFIED_KEEP_DAYS} days after that email`);
    expect(privacy).toContain('<a class="kt-link" href="/waitlist">waitlist page</a>');
    expect(await page("/terms")).toContain('<a class="kt-link" href="/waitlist">waitlist</a>');
  });

  it("writes whole years as years and anything else as days", () => {
    expect(keptFor(730)).toBe("two years");
    expect(keptFor(365)).toBe("one year");
    expect(keptFor(400)).toBe("400 days");
    const words = policyWords({ ...loadConfig({}), PASS_WAITLIST_KEEP_DAYS: 90 });
    expect(words["pass-waitlist-kept"]).toBe("90 days");
  });
});
