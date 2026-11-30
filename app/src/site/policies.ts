// The privacy policy (/privacy) and the terms (/terms): two public pages, drafts until the owner and
// counsel approve them (docs/policies.md). Their words are in site/parts/policies/. What a setting
// decides (the prices, the plans' numbers, the quiet hours) is filled in here from the settings'
// defaults, so the pages are never typed with a figure the code does not use; the sentences the
// product already says in fixed words (an estimate is not a quote, the account page's switch) are
// taken from the code that says them. Built once, when the server starts.

import { IMPROVE_SENTENCE } from "../account/account-page.js";
import { loadConfig } from "../config.js";
import { FULL_NOT_A_QUOTE, TAX_ONLY_NOT_A_QUOTE } from "../estimate/wording.js";
import { SiteFileError } from "./assets.js";
import { escapeHtml } from "./html.js";
import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";

/**
 * Whether both pages are still drafts. While true, each opens with the draft notice and is sent
 * with `X-Robots-Tag: noindex`. When the owner approves the final words, set this to false and
 * change POLICIES_CHANGED: that is the one place that takes both the notice and noindex away.
 */
export const POLICIES_DRAFT = true;

/** The date the pages' words last changed, as the notice at the top of each states it. */
export const POLICIES_CHANGED = "30 November 2026";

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

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** "one", "five"; ten and more in digits. */
function inWords(count: number): string {
  return NUMBER_WORDS[count] ?? count.toLocaleString("en-US");
}

/** "one saved search", "five saved searches". */
function counted(count: number, one: string, many: string): string {
  return `${inWords(count)} ${count === 1 ? one : many}`;
}

/** An hour of the day as the pages write it: "8 a.m.", "9 p.m.", "noon", "midnight". */
function hourText(hour: number): string {
  if (hour === 0) {
    return "midnight";
  }
  if (hour === 12) {
    return "noon";
  }
  return hour < 12 ? `${hour} a.m.` : `${hour - 12} p.m.`;
}

/** A whole-dollar price as the pages write it: "$20", "$1,200". */
function dollars(amount: number): string {
  return `$${amount.toLocaleString("en-US")}`;
}

/**
 * Every word the two parts take from code, by the name a part writes as {{name}}. The figures are
 * the settings' defaults: the pages hold no setting of the running server, as the pricing page
 * does not.
 */
export function policyWords(): Readonly<Record<string, string>> {
  // An empty environment gives every setting its default and reads nothing from this process.
  const defaults = loadConfig({});
  return {
    notice: policyNotice(),
    "improve-sentence": IMPROVE_SENTENCE,
    "full-not-a-quote": FULL_NOT_A_QUOTE,
    "tax-only-not-a-quote": TAX_ONLY_NOT_A_QUOTE,
    "plus-price": dollars(defaults.PLUS_PRICE_DOLLARS),
    "pass-price": dollars(defaults.PASS_PRICE_DOLLARS),
    "pass-days": counted(defaults.PASS_DAYS, "day", "days"),
    "free-searches": counted(defaults.SEARCHES_MAX_FREE, "saved search", "saved searches"),
    "plus-searches": counted(defaults.SEARCHES_MAX_PLUS, "saved search", "saved searches"),
    "free-checks": `${counted(defaults.CHECK_TIMES_FREE.length, "check", "checks")} a day`,
    "plus-checks": `${counted(defaults.CHECK_TIMES_PLUS.length, "check", "checks")} a day`,
    "free-texts": `about ${defaults.TEXTS_PER_MONTH_FREE.toLocaleString("en-US")}`,
    "plus-texts": `about ${defaults.TEXTS_PER_MONTH_PLUS.toLocaleString("en-US")}`,
    "quiet-start": hourText(defaults.QUIET_HOURS_START),
    "quiet-end": hourText(defaults.QUIET_HOURS_END),
    unasked: inWords(defaults.UNASKED_TEXTS_PER_DAY),
  };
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

function policyPage(name: "privacy" | "terms", title: string): PolicyPage {
  const part = `policies/${name}.html`;
  const body = fillWords(
    part,
    fillPart(part, { page: name, closing: false, signedIn: false }),
    policyWords(),
  );
  return {
    path: `/${name}`,
    // No closing email field: a page of policy is not a page that sells.
    html: sitePage({ title, kind: "public", current: name, body, styles: ["css/policies.css"] }),
    headers: policyHeaders(),
  };
}

/** Both pages, whole. Throws for a part, a word or a stylesheet the site does not have. */
export function policyPages(): readonly PolicyPage[] {
  return [
    policyPage("privacy", "Privacy policy | Ambaron"),
    policyPage("terms", "Terms of service | Ambaron"),
  ];
}
