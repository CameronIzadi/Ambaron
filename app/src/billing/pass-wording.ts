// The texts about the Buying Pass that code writes (docs/pass.md, "Fixed wording"). None of
// them is model output. The link goes in only as a placeholder: the address is sealed and put
// in by the outbox at send time, so it is never stored in a message or seen by the model.
//
// The price and the length come from the settings (PASS_PRICE_DOLLARS, PASS_DAYS), so a changed
// setting cannot make a text false. Nothing here promises a refund, a saving, a number of
// quotes or how fast dealers answer: the pass has no guarantee (Cameron, 2026-11-29), and what
// dealers do is theirs.

import type { Config } from "../config.js";
import { secretPlaceholder } from "../secrets/vault.js";
import type { ReachCounts } from "./pass-asks.js";

/** The settings the pass's texts are made from. */
export type PassSettings = Pick<Config, "PASS_PRICE_DOLLARS" | "PASS_DAYS">;

/** The name of the sealed value the pass's checkout link is kept under in a text's payload. */
export const PASS_LINK = "pass_link";

const LINK = secretPlaceholder(PASS_LINK);

/** The clock a date is written on when the buyer's own cannot be read. */
const FALLBACK_TIMEZONE = "America/New_York";

/**
 * The offer start_buying_pass texts, with the checkout link: the reach first (passReachText),
 * then what the buyer gets, then the price and how long it lasts, then the link. With the default
 * settings and a reach of 6 dealers, 3 of them reachable: "I found 6 Florida dealers with a car
 * that matches your search. I can email 3 of them, because they publish a sales email. I can't
 * email the other 3. With a Buying Pass I email dealers I can reach for you, ask for their
 * out-the-door prices in writing, and negotiate. Dealers don't get your name or number until you
 * accept a quote. It's $199 once and lasts 90 days or until you buy a car. Start here: {{link}}"
 *
 * Each claim is one the pass's design makes true: only dealers Ambaron can email are written to
 * (email only: until 2026-11-30 the first sentence read "I email Florida dealers for you", which
 * the reach made false, since most Florida dealers cannot be emailed), and they are asked for a
 * written out-the-door price; a dealer is told the buyer's name and phone only with a fresh tap
 * when the buyer accepts a quote, and never their email (Cameron's decision of 2026-11-29). "Ask
 * for", not "get": what a dealer sends is the dealer's. (Until 2026-11-29 the second sentence read
 * "Dealers never get your number or email.", which that decision made false.)
 */
export function passOfferText(settings: PassSettings, reach?: ReachCounts): string {
  const lead = reach ? `${passReachText(reach)} ` : "";
  return `${lead}With a Buying Pass I email dealers I can reach for you, ask for their out-the-door prices in writing, and negotiate. Dealers don't get your name or number until you accept a quote. It's $${settings.PASS_PRICE_DOLLARS.toLocaleString("en-US")} once and lasts ${days(settings.PASS_DAYS)} or until you buy a car. Start here: ${LINK}`;
}

/**
 * The reach, in words a buyer understands (docs/pass.md, "The reach shown before paying"): how
 * many Florida dealers have a car matching the search, how many of them Ambaron can email and
 * why (a store that has agreed to take price requests from Ambaron's buyers, or one that publishes
 * a sales email), and plainly how many it cannot. Every number is code's. When a dealer could not
 * be settled in time, the number reachable is a floor and says "at least". Examples, each the
 * whole of what it writes:
 *
 * - "I found 6 Florida dealers with a car that matches your search. I can email 3 of them: 1 has
 *   agreed to take price requests from Ambaron's buyers, and 2 publish a sales email. I can't
 *   email the other 3."
 * - "I found 25 Florida dealers with a car that matches your search. I checked the 20 nearest. I
 *   can email at least 4 of them, because they publish a sales email. I can't email 14 of the
 *   others, and couldn't check 2 just now."
 * - "I found 1 Florida dealer with a car that matches your search. I can email it, because it has
 *   agreed to take price requests from Ambaron's buyers."
 * - "I found 2 Florida dealers with a car that matches your search. I can't email either of them."
 * - "I found no Florida dealer with a car that matches your search."
 */
export function passReachText(reach: ReachCounts): string {
  if (reach.dealersWithCar === 0 || reach.dealersLooked === 0) {
    return "I found no Florida dealer with a car that matches your search.";
  }
  const sentences = [
    reach.dealersWithCar === 1
      ? "I found 1 Florida dealer with a car that matches your search."
      : `I found ${reach.dealersWithCar} Florida dealers with a car that matches your search.`,
  ];
  if (reach.dealersLooked < reach.dealersWithCar) {
    sentences.push(
      reach.dealersLooked === 1
        ? "I checked the nearest one."
        : `I checked the ${reach.dealersLooked} nearest.`,
    );
  }
  const one = reach.dealersLooked === 1;
  const atLeast = reach.notKnown > 0 ? "at least " : "";
  if (reach.reachable === 0) {
    const them = one ? "it" : reach.dealersLooked === 2 ? "either of them" : "any of them";
    sentences.push(
      reach.notKnown > 0
        ? `I couldn't confirm that I can email ${them}.`
        : `I can't email ${them}.`,
    );
    return sentences.join(" ");
  }
  const agreed = (count: number) =>
    count === 1
      ? "has agreed to take price requests from Ambaron's buyers"
      : "have agreed to take price requests from Ambaron's buyers";
  const publishes = (count: number) =>
    count === 1 ? "publishes a sales email" : "publish a sales email";
  if (one) {
    sentences.push(
      `I can email it, because it ${reach.byAgreed === 1 ? agreed(1) : publishes(1)}.`,
    );
    return sentences.join(" ");
  }
  if (reach.byAgreed > 0 && reach.byPublished > 0) {
    sentences.push(
      `I can email ${atLeast}${reach.reachable} of them: ${reach.byAgreed} ${agreed(reach.byAgreed)}, and ${reach.byPublished} ${publishes(reach.byPublished)}.`,
    );
  } else {
    const they = reach.reachable === 1 ? "it" : "they";
    const why = reach.byAgreed > 0 ? agreed(reach.reachable) : publishes(reach.reachable);
    sentences.push(`I can email ${atLeast}${reach.reachable} of them, because ${they} ${why}.`);
  }
  const cannot = reach.notReachable + reach.saidNo;
  const unknown = reach.notKnown;
  const other = (count: number) => (count === 1 ? "the other one" : `the other ${count}`);
  if (cannot > 0 && unknown === 0) {
    sentences.push(`I can't email ${other(cannot)}.`);
  } else if (cannot > 0) {
    sentences.push(
      `I can't email ${cannot} of the others, and couldn't check ${unknown} just now.`,
    );
  } else if (unknown > 0) {
    sentences.push(`I couldn't check ${other(unknown)} just now.`);
  }
  return sentences.join(" ");
}

/**
 * Sent instead of the offer when Ambaron can email fewer dealers than PASS_REACH_MIN: the reach,
 * that it is too few to compare, and that nothing was charged (no checkout is made). With 4
 * dealers, 1 reachable: "I found 4 Florida dealers with a car that matches your search. I can
 * email 1 of them, because it publishes a sales email. I can't email the other 3. That's too few
 * to compare prices, so I haven't offered you the Buying Pass, and nothing was charged."
 * It says nothing of the list growing or of a later text: nothing in code makes either true.
 */
export function passTooFewText(reach: ReachCounts): string {
  const lead = passReachText(reach);
  return reach.dealersWithCar === 0 || reach.dealersLooked === 0
    ? `${lead} So I haven't offered you the Buying Pass, and nothing was charged.`
    : `${lead} That's too few to compare prices, so I haven't offered you the Buying Pass, and nothing was charged.`;
}

/**
 * Sent to a buyer whose search's ZIP code is not in Florida, once their ask is recorded: the pass
 * is not in their state yet, and they are on the list for it, which the stored row makes true.
 * Nothing promises a later text. With a Georgia ZIP code: "The Buying Pass isn't available in
 * Georgia yet: for now it's only for buyers in Florida. I've put you on the list for it." With a
 * ZIP code the package does not know: "...isn't available where you are yet: ...".
 */
export function passNotInStateText(state: string | null | undefined): string {
  const name = state ? STATE_NAMES[state] : undefined;
  const where = name ? `in ${name}` : "where you are";
  return `The Buying Pass isn't available ${where} yet: for now it's only for buyers in Florida. I've put you on the list for it.`;
}

/**
 * Sent to a Florida buyer while the pass is not on sale, once their ask is recorded. No date and
 * no promise: "The Buying Pass isn't available yet, so I can't contact dealers for you. I've put
 * you on the list for it."
 */
export function passNotOnSaleText(): string {
  return "The Buying Pass isn't available yet, so I can't contact dealers for you. I've put you on the list for it.";
}

/** The states and places the `zipcodes` package names, by their two-letter postal codes. */
const STATE_NAMES: Readonly<Record<string, string>> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "Washington, D.C.",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
  PR: "Puerto Rico",
  VI: "the U.S. Virgin Islands",
  GU: "Guam",
  AS: "American Samoa",
  MP: "the Northern Mariana Islands",
};

/** For tests: whether the wording names this state. */
export function stateNameOf(state: string): string | undefined {
  return STATE_NAMES[state];
}

/**
 * Sent once, when the provider's answer that the pass was paid is applied. The date is the
 * pass's end on the buyer's own clock. With a pass ending on 27 February: "Your Buying Pass is
 * live until February 27. Before I email any dealer, I'll text you the first email to approve."
 * "Until" and not "through": the pass ends on that day at the hour it began, so "through" would
 * promise part of a day it does not have. The second sentence is the decision of 2026-11-29 that the buyer approves the first
 * email: the dealer channel that sends it is built in later pieces.
 */
export function passLiveText(endsAt: Date, timezone: string, settings: PassSettings): string {
  return `Your Buying Pass is live until ${passEndDate(endsAt, timezone, settings)}. Before I email any dealer, I'll text you the first email to approve.`;
}

/**
 * The last day of a pass, as the texts and the tool write it: "February 27", on the buyer's
 * clock. With a pass longer than ten months the year is added, so the day cannot be read as
 * this year's.
 */
export function passEndDate(endsAt: Date, timezone: string, settings: PassSettings): string {
  const withYear = settings.PASS_DAYS > 300;
  const write = (zone: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      month: "long",
      day: "numeric",
      ...(withYear ? { year: "numeric" } : {}),
    }).format(endsAt);
  try {
    return write(timezone);
  } catch {
    // A timezone the runtime cannot read: the default clock, as the cards use.
    return write(FALLBACK_TIMEZONE);
  }
}

function days(count: number): string {
  return count === 1 ? "1 day" : `${count} days`;
}
