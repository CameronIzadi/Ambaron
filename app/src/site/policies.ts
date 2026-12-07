// The privacy policy (/privacy) and the terms (/terms): two public pages, drafts until the owner and
// counsel approve them (docs/policies.md). Their words are in site/parts/policies/. What a setting
// decides (the prices, the plans' numbers, the quiet hours) is filled in here from the settings the
// server runs with (src/site/settings.ts), so the pages are never typed with a figure the code does
// not use; the sentences the product already says in fixed words (an estimate is not a quote, the
// account page's switch) are taken from the code that says them. Built once, when the server starts.

import { viewPath } from "../account/account-frame.js";
import { IMPROVE_SENTENCE } from "../account/account-page.js";
import { NOTIFIED_KEEP_DAYS } from "../billing/pass-waitlist.js";
import { ownerPlanNames, PLAN_NAMES } from "../billing/plan-names.js";
import { FULL_NOT_A_QUOTE, TAX_ONLY_NOT_A_QUOTE } from "../estimate/wording.js";
import { SiteFileError } from "./assets.js";
import { escapeHtml } from "./html.js";
import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";
import {
  carsRange,
  counted,
  defaultSiteSettings,
  dollars,
  hourText,
  inWords,
  paymentsOn,
  type SiteSettings,
  savedSearches,
  textsAMonth,
  timesADay,
} from "./settings.js";

/**
 * Whether both pages are still drafts. While true, each opens with the draft notice and is sent
 * with `X-Robots-Tag: noindex`. When the owner approves the final words, set this to false and
 * change POLICIES_CHANGED: that is the one place that takes both the notice and noindex away.
 */
export const POLICIES_DRAFT = true;

/** The date the pages' words last changed, as the notice at the top of each states it. */
export const POLICIES_CHANGED = "1 December 2026";

/** The notice at the top of both pages. */
export function policyNotice(): string {
  return POLICIES_DRAFT
    ? `Draft. Not yet in force. Last changed ${POLICIES_CHANGED}.`
    : `Last changed ${POLICIES_CHANGED}.`;
}

/** The headers each page is sent with, besides its class's. */
export function policyHeaders(): Record<string, string> {
  return POLICIES_DRAFT ? { "X-Robots-Tag": "noindex" } : {};
}

/**
 * Every word the two parts take from code, by the name a part writes as {{name}}. The figures are
 * the settings the server runs with.
 */
export function policyWords(settings: SiteSettings): Readonly<Record<string, string>> {
  return {
    notice: policyNotice(),
    "improve-sentence": IMPROVE_SENTENCE,
    // Where the switch is: the account's Privacy view.
    "switch-page": viewPath("privacy"),
    "full-not-a-quote": FULL_NOT_A_QUOTE,
    "tax-only-not-a-quote": TAX_ONLY_NOT_A_QUOTE,
    "owner-names": ownerPlanNames("and"),
    "small-name": PLAN_NAMES.plans.owner_small,
    "household-name": PLAN_NAMES.plans.owner_household,
    "small-quarter": dollars(settings.OWNER_SMALL_QUARTER_DOLLARS),
    "small-year": dollars(settings.OWNER_SMALL_YEAR_DOLLARS),
    "household-quarter": dollars(settings.OWNER_HOUSEHOLD_QUARTER_DOLLARS),
    "household-year": dollars(settings.OWNER_HOUSEHOLD_YEAR_DOLLARS),
    "pass-price": dollars(settings.PASS_PRICE_DOLLARS),
    "pass-days": counted(settings.PASS_DAYS, "day", "days"),
    "credit-days": counted(settings.PASS_CREDIT_DAYS, "day", "days"),
    "credit-months": counted(settings.PASS_CREDIT_MONTHS, "month", "months"),
    "credit-size": PLAN_NAMES.plans.owner_small,
    // Said as the pricing page says them: "one saved search", "up to five saved searches", "checked twice a day".
    "free-searches": savedSearches(settings.SEARCHES_MAX_FREE),
    "paid-searches": savedSearches(settings.SEARCHES_MAX_PAID),
    "free-checks": `checked ${timesADay(settings.CHECK_TIMES_FREE.length)}`,
    "paid-checks": `checked ${timesADay(settings.CHECK_TIMES_PAID.length)}`,
    "paid-texts": textsAMonth(settings.TEXTS_PER_MONTH_PAID),
    "paid-grace": settings.TEXTS_GRACE_PAID.toLocaleString("en-US"),
    "cars-max": counted(settings.CARS_MAX_FREE, "vehicle", "vehicles"),
    "small-covers": carsRange(1, settings.CARS_MAX_OWNER_SMALL),
    "household-covers": carsRange(
      settings.CARS_MAX_OWNER_SMALL + 1,
      settings.CARS_MAX_OWNER_HOUSEHOLD,
    ),
    "quiet-start": hourText(settings.QUIET_HOURS_START),
    "quiet-end": hourText(settings.QUIET_HOURS_END),
    unasked: inWords(settings.UNASKED_TEXTS_PER_DAY),
    "pass-waitlist-kept": keptFor(settings.PASS_WAITLIST_KEEP_DAYS),
    "pass-waitlist-after-notice": counted(NOTIFIED_KEEP_DAYS, "day", "days"),
    "check-kept": keptFor(settings.CHECK_KEEP_DAYS),
    "check-lines-kept": keptFor(settings.CHECK_LINES_KEEP_DAYS),
  };
}

/** A number of days as the page says it: whole years in years, anything else in days. */
export function keptFor(days: number): string {
  return days % 365 === 0 ? counted(days / 365, "year", "years") : counted(days, "day", "days");
}

/**
 * A part's blocks kept or dropped by a flag the page's code decides: `{{#name}}...{{/name}}` is
 * kept when the flag is true, and `{{^name}}...{{/name}}` when it is false. A flag the code does
 * not give, or a block left open, stops the start by the part's name. Blocks do not nest.
 */
export function chooseBlocks(
  part: string,
  text: string,
  flags: Readonly<Record<string, boolean>>,
): string {
  const chosen = text.replace(
    /\{\{([#^])([a-z-]+)\}\}([\s\S]*?)\{\{\/\2\}\}/g,
    (_whole, mark: string, name: string, inside: string) => {
      if (!Object.hasOwn(flags, name)) {
        throw new SiteFileError(
          `site: ${part} has a block for a flag the code does not give: ${name}`,
        );
      }
      return (mark === "#") === flags[name] ? inside : "";
    },
  );
  if (/\{\{[#^/]/.test(chosen)) {
    throw new SiteFileError(`site: ${part} has a block that is not closed`);
  }
  return chosen;
}

const WORD = /\{\{([a-z-]+)\}\}/g;

/** The part's {{name}} tokens filled, each escaped. A name the code does not give stops the start. */
export function fillWords(
  part: string,
  text: string,
  words: Readonly<Record<string, string>>,
): string {
  const filled = text.replace(WORD, (_whole, name: string) => {
    if (!Object.hasOwn(words, name)) {
      throw new SiteFileError(`site: ${part} names a word the code does not give: ${name}`);
    }
    return escapeHtml(String(words[name]));
  });
  if (filled.includes("{{") || filled.includes("}}")) {
    throw new SiteFileError(`site: ${part} has a token the site cannot fill`);
  }
  return filled;
}

export interface PolicyPage {
  path: "/privacy" | "/terms";
  html: string;
  headers: Record<string, string>;
}

function policyPage(name: "privacy" | "terms", title: string, settings: SiteSettings): PolicyPage {
  const part = `policies/${name}.html`;
  const body = fillWords(
    part,
    chooseBlocks(part, fillPart(part, { page: name, closing: false, signedIn: false }), {
      payments: paymentsOn(settings),
    }),
    policyWords(settings),
  );
  return {
    path: `/${name}`,
    // No closing email field: a page of policy is not a page that sells.
    html: sitePage({ title, kind: "public", current: name, body, styles: ["css/policies.css"] }),
    headers: policyHeaders(),
  };
}

/** Both pages, whole. Throws for a part, a word or a stylesheet the site does not have. */
export function policyPages(settings: SiteSettings = defaultSiteSettings()): readonly PolicyPage[] {
  return [
    policyPage("privacy", "Privacy policy | Ambaron", settings),
    policyPage("terms", "Terms of service | Ambaron", settings),
  ];
}
