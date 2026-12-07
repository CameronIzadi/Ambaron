// The settings the public pages state (docs/site.md): the prices, each plan's numbers, the quiet
// hours, the pass's days, whether the owner and fleet plans are on sale, and the support address
// the pricing page's "Contact us" writes to. The pages are built once at start from
// the settings the server is running with, so a figure on a page is never a default the server
// does not use, and never typed. A test that builds the website by hand without them gets the
// loader's defaults.

import { type Config, loadConfig } from "../config.js";

/** Only what the pages show, so the website is handed nothing else of the settings. */
export type SiteSettings = Pick<
  Config,
  | "AMBARON_ENV"
  | "PAYMENTS"
  | "OWNER_SALES"
  | "OWNER_SMALL_QUARTER_DOLLARS"
  | "OWNER_SMALL_YEAR_DOLLARS"
  | "OWNER_HOUSEHOLD_QUARTER_DOLLARS"
  | "OWNER_HOUSEHOLD_YEAR_DOLLARS"
  | "FLEET_SALES"
  | "FLEET_VEHICLE_MONTH_DOLLARS"
  | "FLEET_VEHICLES_MIN"
  | "FLEET_VEHICLES_MAX"
  | "SUPPORT_EMAIL"
  | "CARS_MAX_FREE"
  | "CARS_MAX_OWNER_SMALL"
  | "CARS_MAX_OWNER_HOUSEHOLD"
  | "PASS_PRICE_DOLLARS"
  | "PASS_DAYS"
  | "PASS_CREDIT_DAYS"
  | "PASS_CREDIT_MONTHS"
  | "PASS_WAITLIST_KEEP_DAYS"
  | "SEARCHES_MAX_FREE"
  | "SEARCHES_MAX_PAID"
  | "CHECK_TIMES_FREE"
  | "CHECK_TIMES_PAID"
  | "TEXTS_PER_MONTH_PAID"
  | "TEXTS_GRACE_PAID"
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
 * Whether a buyer can pay at all: false exactly when paymentsFrom (src/config.ts) says "off",
 * which is PAYMENTS unset in production. Written out here because paymentsFrom takes the whole
 * Config; test/site-words.test.ts holds the two to the same answer for every case.
 */
export function paymentsOn(settings: Pick<SiteSettings, "PAYMENTS" | "AMBARON_ENV">): boolean {
  return settings.PAYMENTS !== undefined || settings.AMBARON_ENV !== "production";
}

/**
 * Whether the owner plan is on sale: OWNER_SALES on, with payments. Off, no page draws a button
 * that buys it, and no page says why (docs/site.md).
 */
export function ownerSalesOn(
  settings: Pick<SiteSettings, "PAYMENTS" | "AMBARON_ENV" | "OWNER_SALES">,
): boolean {
  return settings.OWNER_SALES === "on" && paymentsOn(settings);
}

const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** "one", "five"; ten and more in digits. */
export function inWords(count: number): string {
  return NUMBER_WORDS[count] ?? count.toLocaleString("en-US");
}

/**
 * "up to five vehicles", "one vehicle". The words a person reads for the cars they own, and how
 * many, say vehicles (Cameron, 2026-12-07: "Vehicles is better sounding"); code keeps "cars".
 */
export function carsWords(count: number): string {
  return count === 1 ? "one vehicle" : `up to ${inWords(count)} vehicles`;
}

/**
 * The vehicles a plan is for, from the first it covers to the most: "one or two vehicles", "three
 * to five vehicles"; "up to five vehicles" when the plan before it already covers as many.
 */
export function carsRange(from: number, to: number): string {
  if (from >= to) {
    return carsWords(to);
  }
  return `${inWords(from)} ${to === from + 1 ? "or" : "to"} ${inWords(to)} vehicles`;
}

/** "one saved search", "five saved searches". */
export function counted(count: number, one: string, many: string): string {
  return `${inWords(count)} ${count === 1 ? one : many}`;
}

/** "one saved search", "up to five saved searches": the pricing page's words and the terms'. */
export function savedSearches(count: number): string {
  return count === 1
    ? "one saved search"
    : `up to ${counted(count, "saved search", "saved searches")}`;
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

/**
 * Whether the fleet plan is on sale: FLEET_SALES on, with payments. Off, the pricing page's Business
 * card offers "Contact us" in place of "Get started", and nothing says why (docs/site.md).
 */
export function fleetSalesOn(
  settings: Pick<SiteSettings, "PAYMENTS" | "AMBARON_ENV" | "FLEET_SALES">,
): boolean {
  return settings.FLEET_SALES === "on" && paymentsOn(settings);
}

/** A whole-dollar price as the pages write it: "$29", "$1,200". */
export function dollars(amount: number): string {
  return `$${amount.toLocaleString("en-US")}`;
}

/** A plan's texts a month as the pages write them: "150 texts a month", the setting exactly. */
export function textsAMonth(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "text" : "texts"} a month`;
}
