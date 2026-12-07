// The pricing page: two panels under a Personal | Business tab toggle. Personal holds Free, Plus and
// Family, the Buying Pass, the table, the way to the calculator and the questions; Business holds the
// fleet plan and Enterprise. The closing's email field follows both. Its one form of its own posts a
// price and a ZIP code to the calculator. It holds nothing of anyone's and is built once, when the
// server starts, from the settings the server runs with (src/site/settings.ts): every price and every
// plan's number is filled in from them, and every plan's name from the one wording constant
// (src/billing/plan-names.ts). While the owner plan is not on sale (OWNER_SALES), its cards draw no
// button and nothing says why; while the fleet plan is not (FLEET_SALES), its card offers "Contact
// us", as Enterprise's does, to the support address (SUPPORT_EMAIL), and with no address neither
// card draws a button.
//
// The toggle is the site's one script's (site/js/site.js); with no script both panels show one after
// the other, each under its own heading (site/css/pricing.css). The Personal panel's billing switch,
// Every 3 months | Yearly, is the same script's: each paid card carries both billed figures, and the
// switch shows one; with no script the switch is not drawn and both figures show.

import { ownerPlanNames, PLAN_NAMES } from "../billing/plan-names.js";
import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";
import { chooseBlocks, fillWords } from "./policies.js";
import {
  carsRange,
  carsWords,
  defaultSiteSettings,
  dollars,
  fleetSalesOn,
  inWords,
  ownerSalesOn,
  paymentsOn,
  type SiteSettings,
  textsAMonth,
  timesADay,
} from "./settings.js";

const PART = "pricing/10-pricing.html";

/** "One saved search", "Up to five saved searches". */
function searchesLine(count: number): string {
  return count === 1 ? "One saved search" : `Up to ${inWords(count)} saved searches`;
}

/** The table's cell: "1", "Up to 5". */
function searchesCell(count: number): string {
  return count === 1 ? "1" : `Up to ${count.toLocaleString("en-US")}`;
}

/** "Once a day": the table's cell. */
function timesCell(count: number): string {
  const words = timesADay(count);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** A sentence's start: "Up to five vehicles". */
function sentenceStart(words: string): string {
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** A table cell's most: "Up to 5". */
function upTo(count: number): string {
  return `Up to ${count.toLocaleString("en-US")}`;
}

/** A number of days as the page says it: "90 days". */
function daysWords(days: number): string {
  return `${days.toLocaleString("en-US")} ${days === 1 ? "day" : "days"}`;
}

/** A number of months as the page says it: "6 months". */
function monthsWords(months: number): string {
  return `${months.toLocaleString("en-US")} ${months === 1 ? "month" : "months"}`;
}

/**
 * What a year saves against four quarters, as a whole percentage, or 0 when it saves nothing:
 * $90 against 4 x $30 is 25.
 */
export function yearSavingPercent(quarter: number, year: number): number {
  const saved = Math.round((1 - year / (4 * quarter)) * 100);
  return Math.max(saved, 0);
}

/**
 * The quiet words inside the switch's "Yearly": "save 25%" when both plans save the same, "save up
 * to 27%" when they differ (Google One's "Save up to 16%"), and nothing when neither saves.
 */
export function yearSaveWords(settings: SiteSettings): string {
  const small = yearSavingPercent(
    settings.OWNER_SMALL_QUARTER_DOLLARS,
    settings.OWNER_SMALL_YEAR_DOLLARS,
  );
  const household = yearSavingPercent(
    settings.OWNER_HOUSEHOLD_QUARTER_DOLLARS,
    settings.OWNER_HOUSEHOLD_YEAR_DOLLARS,
  );
  const most = Math.max(small, household);
  if (most === 0) {
    return "";
  }
  return small === household ? `save ${most}%` : `save up to ${most}%`;
}
/** The fleets the Business card is for: "5–40". */
function fleetRange(min: number, max: number): string {
  return min === max ? max.toLocaleString("en-US") : `${min}–${max}`;
}

/** A mailto: link to the support address, with a subject that names the card it came from. */
function contactLink(address: string, subject: string): string {
  return `mailto:${address}?subject=${encodeURIComponent(subject)}`;
}

/** Every word the part takes from code, by the name it writes as {{name}}. */
export function pricingWords(settings: SiteSettings): Readonly<Record<string, string>> {
  const freeChecks = settings.CHECK_TIMES_FREE.length;
  const paidChecks = settings.CHECK_TIMES_PAID.length;
  const fleetName = PLAN_NAMES.plans.fleet;
  const support = settings.SUPPORT_EMAIL ?? "";
  return {
    "owner-names": ownerPlanNames("and"),
    "small-name": PLAN_NAMES.plans.owner_small,
    "household-name": PLAN_NAMES.plans.owner_household,
    "fleet-name": fleetName,
    // The billed figures with their period, both in the page; the billing switch (site/js/site.js)
    // shows one with script on. No figure a month.
    "small-quarter": dollars(settings.OWNER_SMALL_QUARTER_DOLLARS),
    "household-quarter": dollars(settings.OWNER_HOUSEHOLD_QUARTER_DOLLARS),
    "small-year": dollars(settings.OWNER_SMALL_YEAR_DOLLARS),
    "household-year": dollars(settings.OWNER_HOUSEHOLD_YEAR_DOLLARS),
    "year-save": yearSaveWords(settings),
    "free-cars": sentenceStart(carsWords(settings.CARS_MAX_FREE)),
    "small-cars": carsRange(1, settings.CARS_MAX_OWNER_SMALL),
    "household-cars": carsRange(
      settings.CARS_MAX_OWNER_SMALL + 1,
      settings.CARS_MAX_OWNER_HOUSEHOLD,
    ),
    "small-cars-cell": settings.CARS_MAX_OWNER_SMALL.toLocaleString("en-US"),
    "household-cars-cell": settings.CARS_MAX_OWNER_HOUSEHOLD.toLocaleString("en-US"),
    // The vehicles kept are every plan's (CARS_MAX_FREE, or the plan's own covered count when that is
    // higher, as entitlementsFor keeps it); the covered count is the paid plan's car work
    // (docs/vehicles.md). The keys keep the older word "garage", which no reader sees.
    "free-garage-cell": upTo(settings.CARS_MAX_FREE),
    "small-garage-cell": upTo(Math.max(settings.CARS_MAX_FREE, settings.CARS_MAX_OWNER_SMALL)),
    "household-garage-cell": upTo(
      Math.max(settings.CARS_MAX_FREE, settings.CARS_MAX_OWNER_HOUSEHOLD),
    ),
    "pass-price": dollars(settings.PASS_PRICE_DOLLARS),
    "pass-days": daysWords(settings.PASS_DAYS),
    "credit-days": daysWords(settings.PASS_CREDIT_DAYS),
    "credit-months": monthsWords(settings.PASS_CREDIT_MONTHS),
    "free-searches": searchesLine(settings.SEARCHES_MAX_FREE),
    "paid-searches": searchesLine(settings.SEARCHES_MAX_PAID),
    "free-searches-cell": searchesCell(settings.SEARCHES_MAX_FREE),
    "paid-searches-cell": searchesCell(settings.SEARCHES_MAX_PAID),
    "free-checks": timesADay(freeChecks),
    "paid-checks": timesADay(paidChecks),
    "free-checks-cell": timesCell(freeChecks),
    "paid-checks-cell": timesCell(paidChecks),
    "paid-texts": textsAMonth(settings.TEXTS_PER_MONTH_PAID),
    "paid-texts-cell": settings.TEXTS_PER_MONTH_PAID.toLocaleString("en-US"),
    "paid-grace": settings.TEXTS_GRACE_PAID.toLocaleString("en-US"),
    "fleet-vehicle": dollars(settings.FLEET_VEHICLE_MONTH_DOLLARS),
    "fleet-min": settings.FLEET_VEHICLES_MIN.toLocaleString("en-US"),
    "fleet-max": settings.FLEET_VEHICLES_MAX.toLocaleString("en-US"),
    "fleet-range": fleetRange(settings.FLEET_VEHICLES_MIN, settings.FLEET_VEHICLES_MAX),
    "contact-fleet": support === "" ? "" : contactLink(support, `Ambaron ${fleetName}`),
    "contact-enterprise": support === "" ? "" : contactLink(support, "Ambaron Enterprise"),
  };
}

/** The blocks the part keeps or drops, by the settings. */
export function pricingFlags(settings: SiteSettings): Readonly<Record<string, boolean>> {
  const contact = settings.SUPPORT_EMAIL !== undefined;
  const fleetSales = fleetSalesOn(settings);
  return {
    payments: paymentsOn(settings),
    "owner-sales": ownerSalesOn(settings),
    "fleet-sales": fleetSales,
    "fleet-contact": !fleetSales && contact,
    contact,
    "free-garage": settings.CARS_MAX_FREE > 0,
    "year-saves": yearSaveWords(settings) !== "",
  };
}

/**
 * The whole page, with the settings' defaults when none are given. Throws for a part, a word, a
 * picture or a stylesheet the site does not have.
 */
export function pricingPage(settings: SiteSettings = defaultSiteSettings()): string {
  const filled = fillPart(PART, { page: "pricing", closing: true, signedIn: false });
  return sitePage({
    title: "Pricing | Ambaron",
    kind: "public",
    current: "pricing",
    closing: true,
    body: fillWords(
      PART,
      chooseBlocks(PART, filled, pricingFlags(settings)),
      pricingWords(settings),
    ),
    styles: ["css/pricing.css"],
  });
}
