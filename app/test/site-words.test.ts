// The website's words that the settings decide, and the words the review of 30 November took out
// or put in: the pricing and policy pages state the settings the server runs with, not the
// defaults; the Plus card says it is not on sale while payments are off; the home page labels the
// Buying Pass's work wherever it shows it, and none of the lines that said the product does what it
// cannot is back.

import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Config, loadConfig, paymentsFrom } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { registerSite } from "../src/http/site.js";
import { chooseBlocks } from "../src/site/policies.js";
import { defaultSiteSettings, paymentsOn, type SiteSettings } from "../src/site/settings.js";
import { freshDatabase, harness } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** What a reader sees: the markup without its tags. */
function words(html: string): string {
  return html
    .replace(/<head>[\s\S]*?<\/head>/, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

/** The website alone, on a bare app, built from these settings. */
async function siteWith(settings: SiteSettings | undefined) {
  const app = new Hono();
  registerSite(app, { baseUrl: "https://ambaron.test", settings });
  const read = async (path: string) => {
    const response = await app.request(path);
    expect(response.status, path).toBe(200);
    return response.text();
  };
  return { read };
}

const CHANGED: Record<string, string> = {
  PLUS_PRICE_DOLLARS: "25",
  PASS_PRICE_DOLLARS: "149",
  PASS_DAYS: "60",
  SEARCHES_MAX_FREE: "2",
  SEARCHES_MAX_PLUS: "4",
  CHECK_TIMES_FREE: "09:00,15:00",
  CHECK_TIMES_PLUS: "08:00,13:00,18:00",
  TEXTS_PER_MONTH_FREE: "12",
  TEXTS_PER_MONTH_PLUS: "90",
  QUIET_HOURS_START: "22",
  QUIET_HOURS_END: "7",
  UNASKED_TEXTS_PER_DAY: "2",
};

describe("the figures a setting decides", () => {
  it("are the running server's settings on the pricing and policy pages, through the whole app", async () => {
    const h = harness(database, { settings: CHANGED });
    const read = async (path: string) => {
      const response = await h.ambaron.http.request(path);
      expect(response.status, path).toBe(200);
      return words(await response.text());
    };

    const pricing = await read("/pricing");
    for (const figure of [
      "$25 per month",
      "$149 once",
      "It lasts 60 days or until you buy",
      "The pass then lasts 60 days",
      "Up to two saved searches",
      "Up to four saved searches",
      "Listings checked twice a day",
      "Listings checked 3 times a day",
      "Answers to about 12 of your texts a month",
      "Answers to about 90 of your texts a month",
      "Saved searches Up to 2 Up to 4",
      "Listing checks Twice a day 3 times a day",
      "Your texts answered a month About 12 About 90",
      "Free answers about 12 of your texts a month, and Plus about 90.",
    ]) {
      expect(pricing, figure).toContain(figure);
    }
    for (const stale of [
      "$20",
      "$199",
      "90 days",
      "about 30",
      "about 150",
      "five saved",
      "once a day",
    ]) {
      expect(pricing, stale).not.toContain(stale);
    }

    // The home page's one price is the pass's, from the same setting.
    const home = await read("/");
    expect(home).toContain("$149 once.");
    expect(home).not.toContain("$199");

    const terms = await read("/terms");
    for (const figure of [
      "Free: two saved searches, two checks a day, answers to about 12 of your texts a month",
      "Plus, $25 a month: up to four saved searches, three checks a day, answers to about 90",
      "The Buying Pass, $149 once:",
      "It lasts 60 days, or until you buy a car.",
      "only between 7 a.m. and 10 p.m.",
      "no more than two of them a day",
      "Plus is billed at $25 a month",
    ]) {
      expect(terms, figure).toContain(figure);
    }
    expect(terms).not.toMatch(/\$20\b|\$199\b|90 days|about 30\b|about 150\b|9 p\.m\./);
  });

  it("are the loader's defaults when the website is built without settings", async () => {
    const defaults = defaultSiteSettings();
    const site = await siteWith(undefined);
    const pricing = words(await site.read("/pricing"));
    expect(pricing).toContain(`$${defaults.PLUS_PRICE_DOLLARS} per month`);
    expect(pricing).toContain(`$${defaults.PASS_PRICE_DOLLARS} once`);
    expect(pricing).toContain(`about ${defaults.TEXTS_PER_MONTH_FREE} of your texts`);
  });
});

describe("Plus while payments are off", () => {
  // Inside the price's own paragraph: the card is a grid of exactly four rows, and a fifth child
  // broke it (the button then lay over the list).
  const PLUS_SOON = '<span class="kt-pricing__soon">Not on sale yet.</span></p>';
  const MOVE = "To move to Plus, ask Ambaron in a text.";

  it("is marked not on sale, and the page does not say how to move to it or manage it", async () => {
    const off: SiteSettings = { ...defaultSiteSettings(), AMBARON_ENV: "production" };
    delete (off as Partial<SiteSettings>).PAYMENTS;
    expect(paymentsOn(off)).toBe(false);
    const html = await (await siteWith(off)).read("/pricing");
    expect(html).toContain(PLUS_SOON);
    expect(html).not.toContain(MOVE);
    expect(html).not.toContain("manage plan");
    expect(html).not.toContain("offers you Plus");
    expect(html).toContain('<p class="kt-pricing__note">Every account starts on Free.</p>');
    // The pass is presented as a product whatever the payments setting: it has no such line.
    expect(html).not.toContain("opens first in Florida");
    expect(html.match(/Not on sale yet/g)).toHaveLength(1);
  });

  it("is on sale when payments are on, and the page says how to move to it and manage it", async () => {
    const on: SiteSettings = {
      ...defaultSiteSettings(),
      AMBARON_ENV: "production",
      PAYMENTS: "stripe",
    };
    expect(paymentsOn(on)).toBe(true);
    const html = await (await siteWith(on)).read("/pricing");
    expect(html).not.toContain(PLUS_SOON);
    expect(html).toContain(MOVE);
    expect(html).toContain("manage plan");
    expect(html).toContain("On Free, it offers you Plus when you reach it.");
  });

  it("is decided as paymentsFrom decides it, for every environment and every PAYMENTS", () => {
    for (const env of ["development", "test", "production"] as const) {
      for (const payments of [undefined, "stripe", "stand-in"] as const) {
        const config = { ...loadConfig({}), AMBARON_ENV: env, PAYMENTS: payments } as Config;
        expect(paymentsOn(config), `${env} ${payments}`).toBe(paymentsFrom(config) !== "off");
      }
    }
  });
});

describe("the blocks a page's code chooses", () => {
  it("keeps a block by its flag, and stops the start for an unknown flag or an open block", () => {
    const text = "a{{#on}} b{{/on}}{{^on}} c{{/on}}";
    expect(chooseBlocks("part", text, { on: true })).toBe("a b");
    expect(chooseBlocks("part", text, { on: false })).toBe("a c");
    expect(() => chooseBlocks("part", "{{#other}}x{{/other}}", { on: true })).toThrow(/other/);
    expect(() => chooseBlocks("part", "{{#on}}x", { on: true })).toThrow(/not closed/);
  });
});

describe("the home page and the Buying Pass", () => {
  // The owner, 2 December 2026, on a home page held to what is built today: "You are too honest
  // and literal about things and it doesnt match the wording study." The pass is presented as
  // part of the product, on the home page and (the same day, of the pricing page: "It is doing the
  // mistake before of being too honest/literal of right now") on the pricing page too.
  const LABEL = "The Buying Pass is not on sale yet. It opens first in Florida.";

  it("presents the pass in the dark panel under its own name, with no not-on-sale label on the page", async () => {
    const html = await (await siteWith(undefined)).read("/");
    expect(html).not.toContain(LABEL);
    expect(words(html)).not.toMatch(/not on sale/i);
    const sections = [...html.matchAll(/<section class="([^"]*)"[\s\S]*?<\/section>/g)];
    const named = sections
      .filter((section) => section[0].includes(">Buying Pass<"))
      .map((section) => String(section[1]));
    expect(named).toEqual(["kt-sheet"]);
    const hero = sections.find((section) => String(section[1]) === "kt-hero")?.[0] ?? "";
    expect(hero).not.toBe("");
    expect(words(hero)).not.toMatch(/dealers?\b[^.]*\b(?:asked|quote)|written quotes|counter/i);
  });

  it("holds none of the lines that said the product does what it cannot, or promised a result", async () => {
    const site = await siteWith(undefined);
    const home = words(await site.read("/"));
    const pricing = words(await site.read("/pricing"));
    for (const [text, gone] of [
      [home, /under market|out the door, not white|Want written quotes|Asked three dealers/],
      [home, /comparable listings attached|exact with every number|answerable only to you/],
      [home, /Listing radar|one-word reply|one you can trust|across marketplaces/],
      [home, /To lock it in|before any deal or deposit|Ambaron understands the rest|6:42 AM/],
      [pricing, /Free until you send|join the waitlist for theirs|at any time|Keep coming/],
      [pricing, /keep coming|5x|Photo cards|ready to buy\./],
    ] as const) {
      expect(text).not.toMatch(gone);
    }
  });
});
