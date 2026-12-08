// The red flags of one stored car (docs/listings.md, "Red flags"): things a buyer should check
// before going further, worked out by code from the row's stored fields, never by a model. A
// plain function of plain values, the thresholds and an instant: nothing here reaches the
// database, a model, the outbox or a tool, so the card, car_details and the alert run's note
// can never work them out differently.
//
// Who sees them is decided elsewhere (entitlementsFor(...).redFlags: Plus only). Nothing of them
// is stored: they are worked out again each time, so they follow the row and the year's figures.
//
// The recall flag is about the model year, make and model, never about this car: the US safety
// agency publishes which recall campaigns it lists for a model year, and nearly every campaign
// covers only some cars of it (docs/recalls.md, rule 3). So its words say "on this model year",
// and the absence of the flag never means the car has no recall: nothing here ever says so.
// By default (FLAG_RECALLS=park_warning) it is shown only when a do-not-drive or park-outside
// warning is among the recalls listed: the owner's decision of 2026-11-29 ("Only serious ones"),
// since nearly every model year lists some recall and a flag on every card says little.

import type { Config } from "../config.js";
import { dealerFeeFromListing } from "../estimate/dealer-fee.js";
import { floridaFeeTable } from "../estimate/florida.js";
import { dealerStateOf } from "../estimate/listing.js";
import { isFeeDisclosure } from "./types.js";
import { comparisonOf, dollars, listedPrice } from "./wording.js";

/** The thresholds and the recall rule, as settings (src/config.ts, the plan's features' section). */
export type FlagSettings = Pick<
  Config,
  "FLAG_PRICE_UNDER_PERCENT" | "FLAG_PRICE_UP_MIN_DOLLARS" | "FLAG_DAYS_ON_MARKET" | "FLAG_RECALLS"
>;

/** What the flags are made from: a stored row's plain values. Any of them may be missing. */
export interface FlagFacts {
  titleStatus: string | null;
  previousUse: string | null;
  recallCount: number | null;
  recallPark: boolean | null;
  price: number | null;
  priceWithFees: number | null;
  estimatedDealerFees: number | null;
  feeDisclosure: string | null;
  similarMedian: number | null;
  similarCount: number | null;
  /**
   * The last price settled for the car (`shown_price`), or null when it was never shown. It is
   * the price the buyer was shown, or a lower one an alert left out and code settled without
   * telling them (markDropsPassed), so the flag says only that the price went up, never that it
   * went up since the buyer was shown it (the review of 2026-11-29).
   */
  shownPrice: number | null;
  daysOnMarket: number | null;
  dealerState: string | null;
}

/** Every flag there is, in the order a card lists them. */
export const FLAG_CODES = [
  "title_branded",
  "title_unknown",
  "recalls_listed",
  "rental",
  "fleet",
  "price_far_under",
  "price_up",
  "long_listed",
  "fee_above_typical",
  "fee_not_listed",
] as const;

export type FlagCode = (typeof FLAG_CODES)[number];

/** One flag: its code, and its fixed words for a card. */
export interface RedFlag {
  code: FlagCode;
  words: string;
}

/** The most flags a card's line names; past them it says how many more. */
export const FLAGS_ON_A_LINE = 3;

/**
 * The listings provider's words for a branded title, as Visor documents its title statuses,
 * each with the words a card uses. Compared in the one form `said` gives.
 */
const BRANDED_TITLES: ReadonlyMap<string, string> = new Map([
  ["salvage", "salvage title"],
  ["rebuilt", "rebuilt title"],
  ["lemon", "lemon-law title"],
  ["flood_fire_hail", "flood, fire, or hail title"],
  ["odometer", "odometer-brand title"],
  ["branded", "branded title"],
]);

/**
 * The provider's word for "neither the vehicle history report nor the listing states a title".
 * A missing title (null) and "clean" are no flag.
 */
const TITLE_UNKNOWN = "unknown";

/**
 * A stored word in one form: trimmed, lower-cased, and every run of spaces, hyphens or
 * underscores as one underscore. The desk's cleaner (cleanLabel) turns the provider's
 * underscores into spaces, so `flood_fire_hail` is stored as "flood fire hail"; read as written,
 * that word lost its flag (the review of 2026-11-29).
 */
const said = (value: string | null): string =>
  (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "_");

function countOf(amount: number, one: string, many: string): string {
  return `${amount.toLocaleString("en-US")} ${amount === 1 ? one : many}`;
}

/**
 * "3 recalls on this model year", with the park warning when at least one of them carries it.
 * The stored warning says no more than that, so the words for several campaigns say it is
 * among them and never how many carry it.
 */
function recallWords(count: number, park: boolean): string {
  const listed = `${countOf(count, "recall", "recalls")} on this model year`;
  if (!park) {
    return listed;
  }
  return count === 1
    ? `${listed}, with a park warning`
    : `${listed}, with a park warning among them`;
}

/**
 * Whether the price is far under similar cars: only when the card's own comparison line says it
 * is under them (comparisonOf, so the card can never say "In line with similar cars" beside
 * this flag: $796 against a median of $995 met the percent and sat inside the line's $200 band,
 * the review of 2026-11-29), and then by at least the setting's percent of the median. A price
 * of 0 is no price, as the estimate reads it.
 */
function farUnder(car: FlagFacts, percent: number): boolean {
  const { price, similarMedian } = car;
  if (price === null || price <= 0 || similarMedian === null || comparisonOf(car) !== "under") {
    return false;
  }
  // Multiplied out, so that a whole-dollar price and a whole percent compare exactly.
  return (similarMedian - price) * 100 >= similarMedian * percent;
}

/**
 * The flags of one car, in the fixed order of FLAG_CODES. `asOf` chooses the typical Florida
 * dealer fee in force, the same table the out-the-door estimate reads.
 */
export function redFlags(car: FlagFacts, settings: FlagSettings, asOf: Date): RedFlag[] {
  const flags: RedFlag[] = [];
  const title = said(car.titleStatus);
  const branded = BRANDED_TITLES.get(title);
  if (branded !== undefined) {
    flags.push({ code: "title_branded", words: branded });
  } else if (title === TITLE_UNKNOWN) {
    flags.push({ code: "title_unknown", words: "title not stated" });
  }
  // A null count was not looked up or not matched, and 0 lists nothing: neither says anything,
  // and neither may ever be worded as "no recalls". Under park_warning, recalls with no warning
  // among them are no flag either; car_details still gives their count when the buyer asks.
  if (
    car.recallCount !== null &&
    Number.isSafeInteger(car.recallCount) &&
    car.recallCount >= 1 &&
    (settings.FLAG_RECALLS === "listed" || car.recallPark === true)
  ) {
    flags.push({
      code: "recalls_listed",
      words: recallWords(car.recallCount, car.recallPark === true),
    });
  }
  const use = said(car.previousUse);
  if (use === "rental") {
    flags.push({ code: "rental", words: "former rental" });
  } else if (use === "fleet") {
    flags.push({ code: "fleet", words: "former fleet car" });
  }
  if (farUnder(car, settings.FLAG_PRICE_UNDER_PERCENT)) {
    flags.push({ code: "price_far_under", words: "priced far under similar cars" });
  }
  // Both prices as a card reads a price: 0 is no price. A car shown while it had none stores a
  // shown_price of 0, and measured from that the whole price read as a rise (the review of
  // 2026-11-30: "price went up $25,000").
  const now = listedPrice(car.price);
  const settled = listedPrice(car.shownPrice);
  if (now !== null && settled !== null && now - settled >= settings.FLAG_PRICE_UP_MIN_DOLLARS) {
    flags.push({
      code: "price_up",
      words: `price went up ${dollars(now - settled)}`,
    });
  }
  if (car.daysOnMarket !== null && car.daysOnMarket >= settings.FLAG_DAYS_ON_MARKET) {
    flags.push({
      code: "long_listed",
      words: `${countOf(car.daysOnMarket, "day", "days")} on the market`,
    });
  }
  // The two about the dealer's fee need a typical fee to hold it against, and only Florida's
  // is sourced, so they are shown only for a Florida dealer.
  if (dealerStateOf(car.dealerState) === "FL") {
    const fee = dealerFeeFromListing({
      price: car.price,
      priceWithFees: car.priceWithFees,
      estimatedDealerFees: car.estimatedDealerFees,
      feeDisclosure: isFeeDisclosure(car.feeDisclosure) ? car.feeDisclosure : null,
    });
    if (
      fee.kind === "disclosed" &&
      fee.dollars > floridaFeeTable(asOf).typicalDealerFee.value.high
    ) {
      flags.push({ code: "fee_above_typical", words: "dealer fee above the usual range" });
    } else if (fee.kind === "not_disclosed") {
      flags.push({ code: "fee_not_listed", words: "dealer fee not listed" });
    }
  }
  return flags;
}

/**
 * The card's line of flags, or null when there are none: "Flags: former rental, 97 days on the
 * market". At most FLAGS_ON_A_LINE are named, in their order, and past them the line ends
 * " and 2 more".
 */
export function flagsLine(flags: readonly RedFlag[]): string | null {
  if (flags.length === 0) {
    return null;
  }
  const named = flags.slice(0, FLAGS_ON_A_LINE).map((flag) => flag.words);
  const more = flags.length - named.length;
  return `Flags: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Each flag as the model is given it: its code and code's words, nothing else. */
export function flagsForModel(flags: readonly RedFlag[]): { code: FlagCode; words: string }[] {
  return flags.map((flag) => ({ code: flag.code, words: flag.words }));
}
