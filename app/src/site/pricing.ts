// The pricing page: the plans, the Buying Pass, the table, the way to the calculator and the
// questions, with the closing's email field at the end. Its one form of its own posts a price and a
// ZIP code to the calculator. It holds nothing of anyone's and is built once, when the server starts,
// from the settings the server runs with (src/site/settings.ts): every price and every plan's
// number is filled in from them, and every plan's name from the one wording constant
// (src/billing/plan-names.ts), whose names are placeholders until Cameron names the plans. While the
// owner plan is not on sale (OWNER_SALES), its cards draw no button and nothing says why.

import { PLAN_NAMES } from "../billing/plan-names.js";
import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";
import { chooseBlocks, fillWords } from "./policies.js";
import {
  aboutTexts,
  defaultSiteSettings,
  dollars,
  inWords,
  ownerSalesOn,
  paymentsOn,
  type SiteSettings,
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

/** "About 30": the table's cell, which starts a line. */
function aboutCell(count: number): string {
  const words = aboutTexts(count);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** "Once a day": the table's cell. */
function timesCell(count: number): string {
  const words = timesADay(count);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** "up to two cars", "one car". */
function carsWords(count: number): string {
  return count === 1 ? "one car" : `up to ${inWords(count)} cars`;
}

/** A number of days as the page says it: "90 days". */
function daysWords(days: number): string {
  return `${days.toLocaleString("en-US")} ${days === 1 ? "day" : "days"}`;
}

/** A number of months as the page says it: "6 months". */
function monthsWords(months: number): string {
  return `${months.toLocaleString("en-US")} ${months === 1 ? "month" : "months"}`;
}

/** Every word the part takes from code, by the name it writes as {{name}}. */
export function pricingWords(settings: SiteSettings): Readonly<Record<string, string>> {
  const freeChecks = settings.CHECK_TIMES_FREE.length;
  const paidChecks = settings.CHECK_TIMES_PAID.length;
  return {
    "owner-name": PLAN_NAMES.owner,
    "small-name": PLAN_NAMES.plans.owner_small,
    "household-name": PLAN_NAMES.plans.owner_household,
    "small-quarter": dollars(settings.OWNER_SMALL_QUARTER_DOLLARS),
    "small-year": dollars(settings.OWNER_SMALL_YEAR_DOLLARS),
    "household-quarter": dollars(settings.OWNER_HOUSEHOLD_QUARTER_DOLLARS),
    "household-year": dollars(settings.OWNER_HOUSEHOLD_YEAR_DOLLARS),
    "small-cars": carsWords(settings.CARS_MAX_OWNER_SMALL),
    "household-cars": carsWords(settings.CARS_MAX_OWNER_HOUSEHOLD),
    "small-cars-cell": settings.CARS_MAX_OWNER_SMALL.toLocaleString("en-US"),
    "household-cars-cell": settings.CARS_MAX_OWNER_HOUSEHOLD.toLocaleString("en-US"),
    "free-cars-cell": `Up to ${settings.CARS_MAX_FREE.toLocaleString("en-US")}`,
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
    "paid-texts": aboutTexts(settings.TEXTS_PER_MONTH_PAID),
    "paid-texts-cell": aboutCell(settings.TEXTS_PER_MONTH_PAID),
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
      chooseBlocks(PART, filled, {
        payments: paymentsOn(settings),
        "owner-sales": ownerSalesOn(settings),
      }),
      pricingWords(settings),
    ),
    styles: ["css/pricing.css"],
  });
}
