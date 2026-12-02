// The pricing page: the plans, the Buying Pass, the table, the way to the calculator and the
// questions, with the closing's email field at the end. Its one form of its own posts a price and a
// ZIP code to the calculator. It holds nothing of anyone's and is built once, when the server starts,
// from the settings the server runs with (src/site/settings.ts): every price and every plan's
// number is filled in from them, and while payments are off the Plus card says it is not on sale
// and the page does not say how to move to it.

import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";
import { chooseBlocks, fillWords } from "./policies.js";
import {
  aboutTexts,
  defaultSiteSettings,
  dollars,
  inWords,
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

/** Every word the part takes from code, by the name it writes as {{name}}. */
export function pricingWords(settings: SiteSettings): Readonly<Record<string, string>> {
  const freeChecks = settings.CHECK_TIMES_FREE.length;
  const plusChecks = settings.CHECK_TIMES_PLUS.length;
  return {
    "plus-price": dollars(settings.PLUS_PRICE_DOLLARS),
    "pass-price": dollars(settings.PASS_PRICE_DOLLARS),
    "pass-days": `${settings.PASS_DAYS.toLocaleString("en-US")} ${settings.PASS_DAYS === 1 ? "day" : "days"}`,
    "free-searches": searchesLine(settings.SEARCHES_MAX_FREE),
    "plus-searches": searchesLine(settings.SEARCHES_MAX_PLUS),
    "free-searches-cell": searchesCell(settings.SEARCHES_MAX_FREE),
    "plus-searches-cell": searchesCell(settings.SEARCHES_MAX_PLUS),
    "free-checks": timesADay(freeChecks),
    "plus-checks": timesADay(plusChecks),
    "free-checks-cell": timesCell(freeChecks),
    "plus-checks-cell": timesCell(plusChecks),
    "free-texts": aboutTexts(settings.TEXTS_PER_MONTH_FREE),
    "plus-texts": aboutTexts(settings.TEXTS_PER_MONTH_PLUS),
    "free-texts-cell": aboutCell(settings.TEXTS_PER_MONTH_FREE),
    "plus-texts-cell": aboutCell(settings.TEXTS_PER_MONTH_PLUS),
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
      chooseBlocks(PART, filled, { payments: paymentsOn(settings) }),
      pricingWords(settings),
    ),
    styles: ["css/pricing.css"],
  });
}
