// The website's words that the settings decide, and the words the review of 30 November took out
// or put in: the pricing and policy pages state the settings the server runs with, not the
// defaults; the owner plan's cards draw no button while it is not on sale, and say nothing of why;
// the home page labels the
// Buying Pass's work wherever it shows it, and none of the lines that said the product does what it
// cannot is back.

import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLAN_NAMES, planName } from "../src/billing/plan-names.js";
import { type Config, loadConfig, paymentsFrom } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { registerSite } from "../src/http/site.js";
import { chooseBlocks } from "../src/site/policies.js";
import {
  defaultSiteSettings,
  ownerSalesOn,
  paymentsOn,
  type SiteSettings,
} from "../src/site/settings.js";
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
  OWNER_SMALL_QUARTER_DOLLARS: "31",
  OWNER_SMALL_YEAR_DOLLARS: "95",
  OWNER_HOUSEHOLD_QUARTER_DOLLARS: "55",
  OWNER_HOUSEHOLD_YEAR_DOLLARS: "160",
  CARS_MAX_FREE: "4",
  CARS_MAX_OWNER_SMALL: "3",
  CARS_MAX_OWNER_HOUSEHOLD: "7",
  FLEET_VEHICLE_MONTH_DOLLARS: "23",
  FLEET_VEHICLES_MIN: "6",
  FLEET_VEHICLES_MAX: "35",
  PASS_PRICE_DOLLARS: "129",
  PASS_DAYS: "60",
  PASS_CREDIT_DAYS: "80",
  PASS_CREDIT_MONTHS: "4",
  SEARCHES_MAX_FREE: "2",
  SEARCHES_MAX_PAID: "4",
  CHECK_TIMES_FREE: "09:00,15:00",
  CHECK_TIMES_PAID: "08:00,13:00,18:00",
  TEXTS_PER_MONTH_PAID: "90",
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
      // The month leads, to the nearest dollar, and the saving is worked out: 95 against 4 x 31.
      `${planName("owner_small")} For one to three vehicles $10 /month billed $31 every 3 months, or $95 a year (save 23%)`,
      `${planName("owner_household")} For four to seven vehicles $18 /month billed $55 every 3 months, or $160 a year (save 27%)`,
      `${planName("fleet")} For fleets of 6–35 vehicles $23 /vehicle/month 6-vehicle minimum`,
      "Up to 35 vehicles",
      "Enterprise More than 35 vehicles",
      "$129 once",
      "It lasts 60 days or until you buy",
      "The pass then lasts 60 days",
      "Up to two saved searches, checked twice a day, with alerts by email",
      "Up to four saved searches, checked 3 times a day",
      "Up to four vehicles, with recall and renewal alerts by email",
      `Everything in ${planName("owner_small")}, for four to seven vehicles`,
      "Text Ambaron from any phone, 90 texts a month",
      // The garage is every plan's, the free number or the plan's own when higher; the covered count is the paid plans'.
      "Vehicles Up to 4 Up to 4 Up to 7",
      "Vehicles your plan covers None 3 7",
      "Saved searches Up to 2 Up to 4 Up to 4",
      "Listing checks Twice a day 3 times a day 3 times a day",
      "Texts a month Not included 90 90",
      "Buying Pass, for dealer outreach, written quotes and negotiation $129 once $129 once $129 once",
      `includes 80 days of ${PLAN_NAMES.plans.owner_small}, yours to start within 4 months.`,
      `Every Buying Pass includes 80 days of ${planName("owner_small")}, whether or not you buy a car.`,
      "anytime within 4 months of buying the pass. If you already pay for a plan, $31 comes off your next payment instead.",
      "You can send Ambaron 90 texts a month",
    ]) {
      expect(pricing, figure).toContain(figure);
    }
    for (const stale of [
      "$20",
      "$29",
      "$30",
      "$90",
      "$100",
      "$150",
      "$49",
      "$89",
      "$99",
      "$149",
      "$199",
      "90 days",
      "6 months",
      "about 30",
      "about 150",
      "five saved",
      "once a day",
      "Garage ",
      "5–40",
      "5-vehicle",
      "40 vehicles",
    ]) {
      expect(pricing, stale).not.toContain(stale);
    }

    // The home page's one price is the pass's, from the same setting.
    const home = await read("/");
    expect(home).toContain("$129 once.");
    expect(home).not.toMatch(/\$99\b|\$100\b|\$199\b/);

    const terms = await read("/terms");
    for (const figure of [
      "Free: checks of dealer quotes and repair estimates on the web; up to four vehicles, with recall and renewal alerts by email; two saved searches, two checks a day, with alerts by email",
      `${planName("owner_small")}, $31 every 3 months or $95 a year, for one to three vehicles: everything in Free, plus texting Ambaron from any phone, 90 texts a month`,
      `${planName("owner_household")}, $55 every 3 months or $160 a year, for four to seven vehicles:`,
      "The Buying Pass, $129 once:",
      "The Buying Pass is one payment of $129",
      "It lasts 60 days, or until you buy a car.",
      `Every Buying Pass includes 80 days of ${planName("owner_small")}, whether or not you buy a car.`,
      "anytime within four months of buying the pass",
      "$31 comes off your next payment instead.",
      "only between 7 a.m. and 10 p.m.",
      "no more than two of them a day",
    ]) {
      expect(terms, figure).toContain(figure);
    }
    expect(terms).not.toMatch(
      /\$20\b|\$29\b|\$30\b|\$49\b|\$50\b|\$89\b|\$90\b|\$99\b|\$100\b|\$149\b|\$150\b|\$199\b|90 days|about 30\b|about 150\b|9 p\.m\.|Garage|Individual/,
    );
  });

  it("are the loader's defaults when the website is built without settings", async () => {
    const defaults = defaultSiteSettings();
    const site = await siteWith(undefined);
    const pricing = words(await site.read("/pricing"));
    expect(pricing).toContain(
      `$${Math.round(defaults.OWNER_SMALL_QUARTER_DOLLARS / 3)} /month billed $${defaults.OWNER_SMALL_QUARTER_DOLLARS} every 3 months, or $${defaults.OWNER_SMALL_YEAR_DOLLARS} a year`,
    );
    expect(pricing).toContain(
      `$${Math.round(defaults.OWNER_HOUSEHOLD_QUARTER_DOLLARS / 3)} /month billed $${defaults.OWNER_HOUSEHOLD_QUARTER_DOLLARS} every 3 months, or $${defaults.OWNER_HOUSEHOLD_YEAR_DOLLARS} a year`,
    );
    expect(pricing).toContain(
      `$${defaults.FLEET_VEHICLE_MONTH_DOLLARS} /vehicle/month ${defaults.FLEET_VEHICLES_MIN}-vehicle minimum`,
    );
    expect(pricing).toContain(`More than ${defaults.FLEET_VEHICLES_MAX} vehicles`);
    expect(pricing).toContain(`$${defaults.PASS_PRICE_DOLLARS} once`);
    expect(pricing).toContain(`${defaults.TEXTS_PER_MONTH_PAID} texts a month`);
    expect(pricing).toContain(`yours to start within ${defaults.PASS_CREDIT_MONTHS} months.`);
  });
});

/** One plan's card on the pricing page, by the id of its name. */
function planCard(html: string, id: string): string {
  const start = html.indexOf(`<article class="kt-pricing__plan`);
  const at = html.indexOf(`aria-labelledby="${id}"`, start);
  expect(at, id).toBeGreaterThan(-1);
  return html.slice(at, html.indexOf("</article>", at));
}

/** The card's button cell, where a buy button stands. */
function actCell(card: string): string {
  const match = card.match(/<div class="kt-pricing__act">([\s\S]*?)<\/div>/);
  expect(match).not.toBeNull();
  return String(match?.[1]);
}

describe("the owner plan while it is not on sale", () => {
  // OWNER_SALES (src/site/settings.ts, ownerSalesOn): off by default. Off, the owner plan's cards
  // draw no button, and nothing on the page says why: no "not on sale" hedge (the owner, 2 and 4
  // December 2026, of every page a visitor reads).
  const CHOOSE = "Choose a plan on your account page.";

  it("draws no buy button on the owner plan's cards and says nothing of a sale, with payments off", async () => {
    const off: SiteSettings = { ...defaultSiteSettings(), AMBARON_ENV: "production" };
    delete (off as Partial<SiteSettings>).PAYMENTS;
    expect(paymentsOn(off)).toBe(false);
    expect(ownerSalesOn(off)).toBe(false);
    const html = await (await siteWith(off)).read("/pricing");
    for (const id of ["plan-small", "plan-household"]) {
      expect(actCell(planCard(html, id)), id).toBe("");
    }
    // Free's own button stays: every account starts there.
    expect(actCell(planCard(html, "plan-free"))).toContain("Get started");
    expect(html).toContain('<p class="kt-pricing__note">Every account starts on Free.</p>');
    expect(html).not.toContain(CHOOSE);
    expect(words(html)).not.toMatch(/not on sale|on sale yet|coming soon|opens first in/i);
    // With payments off the page does not say how to cancel a plan.
    expect(html).not.toContain("How do I change or cancel my plan?");
  });

  it("draws no buy button while OWNER_SALES is off, though payments are on", async () => {
    const on: SiteSettings = {
      ...defaultSiteSettings(),
      AMBARON_ENV: "production",
      PAYMENTS: "stripe",
    };
    expect(on.OWNER_SALES).toBe("off");
    expect(paymentsOn(on)).toBe(true);
    expect(ownerSalesOn(on)).toBe(false);
    const html = await (await siteWith(on)).read("/pricing");
    for (const id of ["plan-small", "plan-household"]) {
      expect(actCell(planCard(html, id)), id).toBe("");
    }
    expect(html).not.toContain(CHOOSE);
    expect(words(html)).not.toMatch(/not on sale|on sale yet|coming soon/i);
    // Payments on: how to change or cancel a plan is said.
    expect(html).toContain("How do I change or cancel my plan?");
  });

  it("draws the owner plan's buttons, and says where a plan is chosen, with OWNER_SALES on", async () => {
    const on: SiteSettings = {
      ...defaultSiteSettings(),
      AMBARON_ENV: "development",
      PAYMENTS: "stand-in",
      OWNER_SALES: "on",
    };
    expect(ownerSalesOn(on)).toBe(true);
    const html = await (await siteWith(on)).read("/pricing");
    for (const id of ["plan-small", "plan-household"]) {
      expect(actCell(planCard(html, id)), id).toMatch(
        /^<a class="btn[^"]*" href="\/signup">Get started<\/a>$/,
      );
    }
    expect(html).toContain(
      `<p class="kt-pricing__note">Every account starts on Free. ${CHOOSE}</p>`,
    );
    expect(words(html)).not.toMatch(/not on sale|on sale yet/i);
  });

  it("is on sale only with OWNER_SALES on and payments connected", () => {
    for (const env of ["development", "test", "production"] as const) {
      for (const payments of [undefined, "stripe", "stand-in"] as const) {
        for (const sales of ["off", "on"] as const) {
          const settings = {
            ...defaultSiteSettings(),
            AMBARON_ENV: env,
            PAYMENTS: payments,
            OWNER_SALES: sales,
          } as SiteSettings;
          expect(ownerSalesOn(settings), `${env} ${payments} ${sales}`).toBe(
            sales === "on" && paymentsOn(settings),
          );
        }
      }
    }
  });

  it("decides payments as paymentsFrom decides it, for every environment and every PAYMENTS", () => {
    for (const env of ["development", "test", "production"] as const) {
      for (const payments of [undefined, "stripe", "stand-in"] as const) {
        const config = { ...loadConfig({}), AMBARON_ENV: env, PAYMENTS: payments } as Config;
        expect(paymentsOn(config), `${env} ${payments}`).toBe(paymentsFrom(config) !== "off");
      }
    }
  });
});

describe("the Buying Pass's free quarter on the pricing page", () => {
  it("follows PASS_CREDIT_MONTHS and PASS_CREDIT_DAYS", async () => {
    for (const [months, days] of [
      [1, 30],
      [6, 90],
      [12, 120],
    ] as const) {
      const settings: SiteSettings = {
        ...defaultSiteSettings(),
        PASS_CREDIT_MONTHS: months,
        PASS_CREDIT_DAYS: days,
      };
      const text = words(await (await siteWith(settings)).read("/pricing"));
      const monthWords = `${months} ${months === 1 ? "month" : "months"}`;
      expect(text, monthWords).toContain(
        `includes ${days} days of ${PLAN_NAMES.plans.owner_small}, yours to start within ${monthWords}.`,
      );
      expect(text, monthWords).toContain(
        `Every Buying Pass includes ${days} days of ${planName("owner_small")}`,
      );
      expect(text, monthWords).toContain(`anytime within ${monthWords} of buying the pass`);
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
