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
import { planName } from "./plan-names.js";

/** The settings the pass's texts are made from. */
export type PassSettings = Pick<Config, "PASS_PRICE_DOLLARS" | "PASS_DAYS">;

/** The settings the pass's refunds are decided by, beside its texts'. */
export type PassRefundSettings = PassSettings;

/**
 * Sent once, PASS_ENDING_NOTICE_DAYS before a live pass ends, as an unasked text (the
 * pass_ending timer). With a pass ending on 27 February: "Your Buying Pass ends on February 27.
 * I'll keep working with dealers for you until then." It offers no new pass and no refund.
 */
export function passEndingText(endsAt: Date, timezone: string, settings: PassSettings): string {
  return `Your Buying Pass ends on ${passEndDate(endsAt, timezone, settings)}. I'll keep working with dealers for you until then.`;
}

/**
 * A pass's price as the texts write an amount paid: "$199", or "$99.50" when it has cents. The
 * amount is what the provider said was paid, so a promotion code's discount is never stated as
 * the full price.
 */
export function dollarsText(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString("en-US")}`
    : `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Why the buyer asked end_buying_pass to end their pass. */
export type EndAsk = "cancel" | "bought_a_car";

/**
 * The one question end_buying_pass texts, chosen by code from stored rows (docs/pass.md, "Ending
 * on the buyer's word"). It says exactly what ending now would mean, and asks for a YES; nothing
 * changes until the buyer gives one. With $199 paid:
 * - cancel, no dealer email gone out: "I can cancel your Buying Pass and refund your $199 in full,
 *   because no dealer has been contacted yet. Reply YES to cancel it."
 * - cancel, outreach begun: "I can end your Buying Pass and stop writing to dealers for you.
 *   Dealers have already been contacted, so the $199 isn't refunded. Reply YES to end it."
 * - bought a car: "Did you buy the car? Reply YES and I'll close your Buying Pass and stop writing
 *   to dealers for you. Reply NO if you're still looking." Worded so that keeping the pass means
 *   saying they did not buy (Cameron, 2026-11-29).
 * A pass a code made free took no money, so its two cancel questions say nothing of a refund.
 */
export function endQuestionText(reason: EndAsk, outreachBegun: boolean, paidCents: number): string {
  if (reason === "bought_a_car") {
    return "Did you buy the car? Reply YES and I'll close your Buying Pass and stop writing to dealers for you. Reply NO if you're still looking.";
  }
  if (!outreachBegun) {
    return paidCents > 0
      ? `I can cancel your Buying Pass and refund your ${dollarsText(paidCents)} in full, because no dealer has been contacted yet. Reply YES to cancel it.`
      : "I can cancel your Buying Pass, since no dealer has been contacted yet. Reply YES to cancel it.";
  }
  return paidCents > 0
    ? `I can end your Buying Pass and stop writing to dealers for you. Dealers have already been contacted, so the ${dollarsText(paidCents)} isn't refunded. Reply YES to end it.`
    : "I can end your Buying Pass and stop writing to dealers for you. Reply YES to end it.";
}

/**
 * The answer to a YES that cancels a pass before any dealer email went out, with its refund
 * recorded. "Banks usually take 5 to 10 business days to show it" rests on Stripe's guide
 * "Refund and cancel payments" (docs.stripe.com/refunds, "Trace a refund", read 2026-11-29): the
 * customer sees the refund as a credit approximately 5 to 10 business days later, depending on
 * the bank. Sent only when code has decided the refund and recorded it (the brief's rule that a
 * text states a refund only then).
 */
export function cancelledWithRefundText(paidCents: number, saidStop: boolean): string {
  // A buyer who said STOP is promised no later text: Ambaron does not text them first.
  return saidStop
    ? `Your Buying Pass is cancelled, and I've started your ${dollarsText(paidCents)} refund. Ask me anytime and I'll tell you where it stands.`
    : `Your Buying Pass is cancelled. I've started your ${dollarsText(paidCents)} refund and will text you when it has gone through.`;
}

/**
 * A money notice, sent when Stripe's own record shows the refund succeeded. "Banks usually take
 * 5 to 10 business days to show it" rests on Stripe's "Trace a refund" (docs.stripe.com/refunds,
 * read 2026-11-29 and 2026-11-30): the customer sees the credit approximately 5 to 10 business
 * days later, depending on the bank.
 */
export function refundGoneThroughText(refundedCents: number): string {
  return `Your ${dollarsText(refundedCents)} refund has gone through. Banks usually take 5 to 10 business days to show it.`;
}

/**
 * The answer to a YES or NO about a pass that had already run out by its time when the answer
 * came: nothing is cancelled and nothing is refunded (Sol's finding 2). With a pass that ended on
 * 27 February: "Your Buying Pass had already ended on February 27, so there's nothing left to
 * cancel."
 */
export function passAlreadyEndedText(
  endsAt: Date,
  timezone: string,
  settings: PassSettings,
): string {
  return `Your Buying Pass had already ended on ${passEndDate(endsAt, timezone, settings)}, so there's nothing left to cancel.`;
}

/** The answer to a YES that cancels a pass a code made free: there is nothing to refund. */
export const PASS_CANCELLED_TEXT = "Your Buying Pass is cancelled.";

/** The answer to a YES that ends a pass after outreach began, or because the buyer bought a car. */
export const PASS_ENDED_ON_WORD_TEXT =
  "Your Buying Pass has ended, and I've stopped writing to dealers for you.";

/**
 * The answer to a YES to cancel when the question offered a refund and a dealer has been emailed
 * since: the outcome is decided at the YES, from the rows as they are then.
 */
export const PASS_ENDED_SINCE_CONTACTED_TEXT =
  "Your Buying Pass has ended, and I've stopped writing to dealers for you. It isn't refunded, because a dealer has been contacted since I asked.";

/**
 * Sent once when housekeeping cancels a live pass because a failure of ours kept every dealer
 * email from going out, with its refund recorded (docs/pass.md, "When a failure of ours prevents
 * outreach"). With $199 paid: "I couldn't reach dealers for you because of a problem on my side,
 * so I've cancelled your Buying Pass and refunded your $199 in full. I'm sorry about that." A pass
 * a code made free took no money, so its text says nothing of a refund.
 */
export function outreachFailureText(paidCents: number, saidStop: boolean): string {
  if (paidCents === 0) {
    return "I couldn't reach dealers for you because of a problem on my side, so I've cancelled your Buying Pass. I'm sorry about that.";
  }
  const started = `I couldn't reach dealers for you because of a problem on my side, so I've cancelled your Buying Pass and started a full refund of your ${dollarsText(paidCents)}.`;
  // Told to a buyer who said STOP only when they next text: no promise of a later text.
  return saidStop ? started : `${started} I'll text you when it has gone through.`;
}

/**
 * Sent once when the provider says a pass's payment was refunded in full and no refund of ours
 * was decided: one made by hand in Stripe (docs/pass.md, rule 13).
 */
export const PASS_REFUNDED_AT_PROVIDER_TEXT =
  "Your Buying Pass has been refunded in full and is now closed.";

/** Sent once when the provider says a live pass's payment was disputed with the buyer's bank. */
export const PASS_DISPUTED_TEXT =
  "Your Buying Pass has been closed because the payment was disputed with your bank. If that wasn't you, reply here and I'll help.";

/** Where the buyer stands under the refund rule, as refundNow in pass-store.ts reads it. */
export type RefundStanding =
  | { kind: "live"; outreachBegun: boolean; paidCents: number }
  | { kind: "ended"; refund: string; amountCents: number; paidCents: number; stopped: boolean };

/**
 * WAITS FOR CAMERON'S APPROVAL, AND NOTHING SENDS IT: the draft text for a buyer whose bank sent
 * their refund back (a refund Stripe marks failed, with a reason such as a lost or closed card).
 * Stripe's page says that when a refund fails the business is to "arrange an alternative way" to
 * pay ("Refund and cancel payments", read 2026-11-30); whether Ambaron can promise that is his to
 * say. Until he approves the words, the case is listed for him by `npm run passes -- owed`, with
 * the buyer's customer id, and no text goes to the buyer.
 */
export function refundReturnedDraftText(cents: number): string {
  return `Your bank sent back your ${dollarsText(cents)} refund, which can happen when a card has been closed. You're still owed it, and it will be sent another way. You won't be asked for a card or bank number here.`;
}

/**
 * For a refund that is the owner's to act on, when the buyer asks where it stands: true, and
 * nothing of why (no words for a bank's return are approved). The second sentence is left out
 * for a buyer who said STOP.
 */
export function refundNotThroughYetText(cents: number, saidStop: boolean): string {
  return saidStop
    ? `Your ${dollarsText(cents)} refund hasn't gone through yet.`
    : `Your ${dollarsText(cents)} refund hasn't gone through yet. I'll text you when it has.`;
}

/** The one sentence about a bank, only after a refund has gone through (Cameron, 2026-11-30). */
export const ASK_YOUR_BANK_TEXT =
  "If you can't see it after 10 business days, ask your bank: it can usually find it, even for a closed card.";

/**
 * The refund rule, as explain_pass_refund texts it (docs/pass.md, rule 12), with the amount the
 * buyer paid when they have a pass (the settings' price for a buyer with none, or whose pass a
 * code made free). With the default price: "Here's how refunds work for the Buying Pass: if you
 * cancel before I've emailed any dealer, you get your $199 back in full. If a problem on my side
 * keeps me from reaching dealers, you get it back too. Once I've emailed a dealer, it isn't
 * refunded. I can't promise a lower price or a set number of quotes." Then, for a live pass,
 * which of the two cases it is in now, from the same reading of stored rows the cancel question
 * uses: "No dealer has been emailed yet, so you can still cancel for a full refund." or "Dealers
 * have already been emailed for you." (a free pass: "No dealer has been emailed yet."). For a pass
 * that ended with a refund, where it stands, only when that is a refund Stripe took: "Your $199
 * refund has been started." or "Your $199 refund has gone through." and then, last, the sentence
 * about asking one's bank.
 */
export function passRefundRuleText(settings: PassSettings, now?: RefundStanding): string {
  // A pass a code made free names no sum: there is nothing to give back (Sol's finding 13).
  const free = now !== undefined && now.paidCents <= 0;
  const back = free
    ? "what you paid"
    : `your ${dollarsText(now ? now.paidCents : settings.PASS_PRICE_DOLLARS * 100)}`;
  const rule = `Here's how refunds work for the Buying Pass: if you cancel before I've emailed any dealer, you get ${back} back in full. If a problem on my side keeps me from reaching dealers, you get it back too. Once I've emailed a dealer, it isn't refunded. I can't promise a lower price or a set number of quotes.`;
  if (!now) {
    return rule;
  }
  if (now.kind === "live") {
    const where = now.outreachBegun
      ? "Dealers have already been emailed for you."
      : now.paidCents > 0
        ? "No dealer has been emailed yet, so you can still cancel for a full refund."
        : "No dealer has been emailed yet.";
    return `${rule} ${where}`;
  }
  const amount = dollarsText(now.amountCents);
  if (now.amountCents > 0 && now.refund === "refund started") {
    return `${rule} Your ${amount} refund has been started.`;
  }
  if (now.amountCents > 0 && now.refund === "refund gone through") {
    return `${rule} Your ${amount} refund has gone through. ${ASK_YOUR_BANK_TEXT}`;
  }
  if (now.amountCents > 0 && now.refund === "refund not gone through yet") {
    return `${rule} ${refundNotThroughYetText(now.amountCents, now.stopped)}`;
  }
  return rule;
}

/**
 * The line that opens the one text telling a buyer, at their next text, what about their pass they
 * were not told at the time (kept for STOP, or waiting for the morning); each notice follows in
 * its own words, written then.
 */
export const HELD_NOTICES_OPENING = "While I wasn't texting you:";

/** The answer to a NO to the question: nothing changes. */
export const PASS_STAYS_OPEN_TEXT = "Okay, your Buying Pass stays open.";

/**
 * Sent once after a pass has ended at its time, as an unasked text (the pass_ended timer). It
 * offers no new pass and no refund.
 */
export const PASS_ENDED_TEXT =
  "Your Buying Pass has ended, so I've stopped writing to dealers for you. Your searches and alerts carry on as before.";

/**
 * The last day the pass's free quarter can be started, on the buyer's clock: "June 4". With the
 * months set past ten the year is added, as the pass's own end date does.
 */
export function creditLapseDate(lapsesAt: Date, timezone: string, months: number): string {
  const write = (zone: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      month: "long",
      day: "numeric",
      ...(months > 10 ? { year: "numeric" } : {}),
    }).format(lapsesAt);
  try {
    return write(timezone);
  } catch {
    return write(FALLBACK_TIMEZONE);
  }
}

/**
 * The sentence that offers the pass's free quarter (docs/billing.md, "The free quarter with a
 * Buying Pass"), added to the text that ends a pass while its credit is open: "for your new car"
 * when the buyer bought one, "for the car you drive" otherwise. With a credit open to June 4:
 * "Your Buying Pass also comes with a free quarter of Garage Individual for your new car. Start it
 * on your account page any time until June 4."
 */
export function creditOfferText(
  input: { lapsesAt: Date; timezone: string; months: number },
  bought: boolean,
): string {
  const car = bought ? "your new car" : "the car you drive";
  return `Your Buying Pass also comes with a free quarter of ${planName("owner_small")} for ${car}. Start it on your account page any time until ${creditLapseDate(input.lapsesAt, input.timezone, input.months)}.`;
}

/** The name of the sealed value the pass's checkout link is kept under in a text's payload. */
export const PASS_LINK = "pass_link";

const LINK = secretPlaceholder(PASS_LINK);

/** The clock a date is written on when the buyer's own cannot be read. */
const FALLBACK_TIMEZONE = "America/New_York";

/**
 * The offer start_buying_pass texts, with the checkout link: the reach first (passReachText),
 * then what the buyer gets, then the price and how long it lasts, then the link. There is no form
 * of the offer without the reach. With the default settings and a reach of 6 dealers, 3 of them
 * reachable: "I found 6 Florida dealers with a car that matches your search. I can email 3 of
 * them, because they publish a sales email. I can't email the other 3 of the 6. With a Buying Pass
 * I email dealers I can reach for you, ask for their out-the-door prices in writing, and
 * negotiate. Dealers don't get your name or number until you accept a quote. It's $199 once and
 * lasts 90 days or until you buy a car. Start here: {{link}}"
 *
 * Each claim is one the pass's design makes true: only dealers Ambaron can email are written to
 * (email only: until 2026-11-30 the first sentence read "I email Florida dealers for you", which
 * the reach made false, since most Florida dealers cannot be emailed), and they are asked for a
 * written out-the-door price; a dealer is told the buyer's name and phone only with a fresh tap
 * when the buyer accepts a quote, and never their email (Cameron's decision of 2026-11-29). "Ask
 * for", not "get": what a dealer sends is the dealer's. (Until 2026-11-29 the second sentence read
 * "Dealers never get your number or email.", which that decision made false.)
 */
export function passOfferText(settings: PassSettings, reach: ReachCounts): string {
  return `${passReachText(reach)} With a Buying Pass I email dealers I can reach for you, ask for their out-the-door prices in writing, and negotiate. Dealers don't get your name or number until you accept a quote. It's $${settings.PASS_PRICE_DOLLARS.toLocaleString("en-US")} once and lasts ${days(settings.PASS_DAYS)} or until you buy a car. Start here: ${LINK}`;
}

/**
 * The reach, in words a buyer understands (docs/pass.md, "The reach shown before paying"): how
 * many Florida dealers have a car matching the search, how many of them Ambaron checked, how many
 * of those it can email and why (a store that has agreed to take price requests from Ambaron's
 * buyers, or one that publishes a sales email), and plainly how many it cannot. Every number is
 * code's, and each says what it is a number of:
 *
 * - The first is "at least" when the provider's answer was cut at its page limit.
 * - "Checked" counts only the dealers settled before the deadline. Those not settled ("couldn't
 *   check ... just now") and those never started ("farther away") are said apart.
 * - "The other" always names what it is the other of.
 *
 * Examples, each the whole of what it writes:
 *
 * - "I found 6 Florida dealers with a car that matches your search. I can email 3 of them: 1 has
 *   agreed to take price requests from Ambaron's buyers, and 2 publish a sales email. I can't
 *   email the other 3 of the 6."
 * - "I found 25 Florida dealers with a car that matches your search. I checked 18 of them. I can
 *   email 4 of those 18, because they publish a sales email. I can't email the other 14 of the
 *   18. I couldn't check 2 of the 20 nearest just now. I didn't check the 5 farther away."
 * - "I found at least 40 Florida dealers with a car that matches your search. I checked the 20
 *   nearest. I can email 5 of those 20, because they publish a sales email. I can't email the
 *   other 15 of the 20."
 * - "I found 1 Florida dealer with a car that matches your search. I can email it, because it has
 *   agreed to take price requests from Ambaron's buyers."
 * - "I found 2 Florida dealers with a car that matches your search. I can't email either of them."
 * - "I found 3 Florida dealers with a car that matches your search. I couldn't check any of them
 *   just now."
 * - "I found no Florida dealer with a car that matches your search."
 */
export function passReachText(reach: ReachCounts): string {
  const found = reach.dealersWithCar;
  const looked = reach.dealersLooked;
  const unknown = reach.notKnown;
  const checked = looked - unknown;
  const farther = found - looked;
  const floor = reach.dealersWithCarFloor;
  if (found === 0 || looked === 0) {
    return floor
      ? "I found no Florida dealer with a car that matches your search among the nearest cars I looked at."
      : "I found no Florida dealer with a car that matches your search.";
  }
  const atLeast = floor ? "at least " : "";
  const sentences = [
    found === 1 && !floor
      ? "I found 1 Florida dealer with a car that matches your search."
      : `I found ${atLeast}${found} Florida dealers with a car that matches your search.`,
  ];
  if (checked === 0) {
    sentences.push(
      found === 1 && !floor
        ? "I couldn't check it just now."
        : "I couldn't check any of them just now.",
    );
    if (farther > 0) {
      sentences.push(farAway(farther, floor));
    }
    return sentences.join(" ");
  }
  const all = checked === found && !floor;
  if (!all) {
    sentences.push(
      unknown > 0
        ? `I checked ${checked} of them.`
        : checked === 1
          ? "I checked the nearest one."
          : `I checked the ${checked} nearest.`,
    );
  }
  // The dealers checked, as each sentence below names them.
  const ofThose = all ? "of them" : `of those ${checked}`;
  const reachable = reach.reachable;
  const cannot = reach.notReachable + reach.saidNo;
  const agreed = (count: number) =>
    count === 1
      ? "has agreed to take price requests from Ambaron's buyers"
      : "have agreed to take price requests from Ambaron's buyers";
  const publishes = (count: number) =>
    count === 1 ? "publishes a sales email" : "publish a sales email";
  if (reachable === 0) {
    sentences.push(
      checked === 1
        ? all
          ? "I can't email it."
          : "I can't email that one."
        : checked === 2
          ? `I can't email either ${ofThose}.`
          : `I can't email any ${ofThose}.`,
    );
  } else if (checked === 1) {
    const why = reach.byAgreed === 1 ? agreed(1) : publishes(1);
    sentences.push(
      all ? `I can email it, because it ${why}.` : `I can email that one, because it ${why}.`,
    );
  } else if (reach.byAgreed > 0 && reach.byPublished > 0) {
    sentences.push(
      `I can email ${reachable} ${ofThose}: ${reach.byAgreed} ${agreed(reach.byAgreed)}, and ${reach.byPublished} ${publishes(reach.byPublished)}.`,
    );
  } else {
    const they = reachable === 1 ? "it" : "they";
    const why = reach.byAgreed > 0 ? agreed(reachable) : publishes(reachable);
    sentences.push(`I can email ${reachable} ${ofThose}, because ${they} ${why}.`);
  }
  if (reachable > 0 && cannot > 0) {
    sentences.push(
      cannot === 1
        ? `I can't email the other one of the ${checked}.`
        : `I can't email the other ${cannot} of the ${checked}.`,
    );
  }
  if (unknown > 0) {
    sentences.push(
      farther > 0 || floor
        ? `I couldn't check ${unknown} of the ${looked} nearest just now.`
        : `I couldn't check ${unknown} of the ${found} just now.`,
    );
    if (farther > 0) {
      sentences.push(farAway(farther, floor));
    }
  }
  return sentences.join(" ");
}

/** The dealers a reach never started on, beyond PASS_REACH_DEALERS: said apart from the rest. */
function farAway(farther: number, floor: boolean): string {
  return floor
    ? "I didn't check the others, which are farther away."
    : farther === 1
      ? "I didn't check the 1 farther away."
      : `I didn't check the ${farther} farther away.`;
}

/**
 * Sent instead of the offer when Ambaron can email fewer dealers than PASS_REACH_MIN: the reach,
 * that it is too few to compare, and that nothing was charged (no checkout is made). With 4
 * dealers, 1 reachable: "I found 4 Florida dealers with a car that matches your search. I can
 * email 1 of them, because it publishes a sales email. I can't email the other 3 of the 4. That's
 * too few to compare prices, so I haven't offered you the Buying Pass, and nothing was charged."
 * When no dealer was found or none could be checked, "So I haven't offered...": nothing was
 * found to be too few. It says nothing of the list growing or of a later text: nothing in code
 * makes either true.
 */
export function passTooFewText(reach: ReachCounts): string {
  const lead = passReachText(reach);
  return reach.dealersWithCar === 0 ||
    reach.dealersLooked === 0 ||
    reach.dealersLooked === reach.notKnown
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
 * The live text as the catch-up tells it to a buyer who was not told at the time (docs/pass.md,
 * rule 14): without the promise of a later text, which a buyer who said STOP is not owed.
 */
export function passLiveCatchUpText(
  endsAt: Date,
  timezone: string,
  settings: PassSettings,
): string {
  return `Your Buying Pass is live until ${passEndDate(endsAt, timezone, settings)}.`;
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
