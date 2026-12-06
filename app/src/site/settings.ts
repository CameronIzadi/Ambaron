// The settings the public pages state (docs/site.md): the prices, each plan's numbers, the quiet
// hours, the pass's days and whether Plus can be paid for. The pages are built once at start from
// the settings the server is running with, so a figure on a page is never a default the server
// does not use, and never typed. A test that builds the website by hand without them gets the
// loader's defaults.

import { type Config, loadConfig } from "../config.js";

/** Only what the pages show, so the website is handed nothing else of the settings. */
export type SiteSettings = Pick<
  Config,
  | "AMBARON_ENV"
  | "PAYMENTS"
  | "PLUS_PRICE_DOLLARS"
  | "PASS_PRICE_DOLLARS"
  | "PASS_DAYS"
  | "PASS_WAITLIST_KEEP_DAYS"
  | "SEARCHES_MAX_FREE"
  | "SEARCHES_MAX_PLUS"
  | "CHECK_TIMES_FREE"
  | "CHECK_TIMES_PLUS"
  | "TEXTS_PER_MONTH_FREE"
  | "TEXTS_PER_MONTH_PLUS"
  | "QUIET_HOURS_START"
  | "QUIET_HOURS_END"
  | "UNASKED_TEXTS_PER_DAY"
  | "CHECK_KEEP_DAYS"
  | "CHECK_LINES_KEEP_DAYS"
>;

/** The loader's defaults. An empty environment reads nothing from this process. */
export function defaultSiteSettings(): SiteSettings {
  return loadConfig({});
}

/**
 * Whether a buyer can pay for Plus: false exactly when paymentsFrom (src/config.ts) says "off",
 * which is PAYMENTS unset in production. Written out here because paymentsFrom takes the whole
 * Config; test/site-words.test.ts holds the two to the same answer for every case.
 */
export function paymentsOn(settings: Pick<SiteSettings, "PAYMENTS" | "AMBARON_ENV">): boolean {
  return settings.PAYMENTS !== undefined || settings.AMBARON_ENV !== "production";
}

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** "one", "five"; ten and more in digits. */
export function inWords(count: number): string {
  return NUMBER_WORDS[count] ?? count.toLocaleString("en-US");
}

/** "one saved search", "five saved searches". */
export function counted(count: number, one: string, many: string): string {
  return `${inWords(count)} ${count === 1 ? one : many}`;
}

/** "once a day", "twice a day", "3 times a day". */
export function timesADay(count: number): string {
  if (count === 1) {
    return "once a day";
  }
  return count === 2 ? "twice a day" : `${count.toLocaleString("en-US")} times a day`;
}

/** An hour of the day as the pages write it: "8 a.m.", "9 p.m.", "noon", "midnight". */
export function hourText(hour: number): string {
  if (hour === 0) {
    return "midnight";
  }
  if (hour === 12) {
    return "noon";
  }
  return hour < 12 ? `${hour} a.m.` : `${hour - 12} p.m.`;
}

/** A whole-dollar price as the pages write it: "$20", "$1,200". */
export function dollars(amount: number): string {
  return `$${amount.toLocaleString("en-US")}`;
}

/** A plan's texts a month as the pages write them: "about 30". */
export function aboutTexts(count: number): string {
  return `about ${count.toLocaleString("en-US")}`;
}
