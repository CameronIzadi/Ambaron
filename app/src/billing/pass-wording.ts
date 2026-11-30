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

/** The settings the pass's texts are made from. */
export type PassSettings = Pick<Config, "PASS_PRICE_DOLLARS" | "PASS_DAYS">;

/** The settings the pass's refunds are decided by, beside its texts'. */
export type PassRefundSettings = PassSettings & Pick<Config, "PASS_REFUND_ATTEMPTS">;

/**
 * Sent once, PASS_ENDING_NOTICE_DAYS before a live pass ends, as an unasked text (the
 * pass_ending timer). With a pass ending on 27 February: "Your Buying Pass ends on February 27.
 * I'll keep working with dealers for you until then." It offers no new pass and no refund.
 */
export function passEndingText(endsAt: Date, timezone: string, settings: PassSettings): string {
  return `Your Buying Pass ends on ${passEndDate(endsAt, timezone, settings)}. I'll keep working with dealers for you until then.`;
}

/**
 * Sent once after a pass has ended at its time, as an unasked text (the pass_ended timer). It
 * offers no new pass and no refund.
 */
export const PASS_ENDED_TEXT =
  "Your Buying Pass has ended, so I've stopped writing to dealers for you. Your searches and alerts carry on as before.";

/** The name of the sealed value the pass's checkout link is kept under in a text's payload. */
export const PASS_LINK = "pass_link";

const LINK = secretPlaceholder(PASS_LINK);

/** The clock a date is written on when the buyer's own cannot be read. */
const FALLBACK_TIMEZONE = "America/New_York";

/**
 * The offer start_buying_pass texts, with the checkout link. What the buyer gets first, then
 * the price and how long it lasts, then the link. With the default settings: "With a Buying
 * Pass I email Florida dealers for you, ask for their out-the-door prices in writing, and
 * negotiate. Dealers don't get your name or number until you accept a quote. It's $199 once and
 * lasts 90 days or until you buy a car. Start here: {{link}}"
 *
 * Each claim is one the pass's design makes true: dealers are Florida's only, by email only,
 * and asked for a written out-the-door price; a dealer is told the buyer's name and phone only
 * with a fresh tap when the buyer accepts a quote, and never their email (Cameron's decision of
 * 2026-11-29). "Ask for", not "get": what a dealer sends is the dealer's. (Until 2026-11-29 the
 * second sentence read "Dealers never get your number or email.", which that decision made false.)
 */
export function passOfferText(settings: PassSettings): string {
  return `With a Buying Pass I email Florida dealers for you, ask for their out-the-door prices in writing, and negotiate. Dealers don't get your name or number until you accept a quote. It's $${settings.PASS_PRICE_DOLLARS.toLocaleString("en-US")} once and lasts ${days(settings.PASS_DAYS)} or until you buy a car. Start here: ${LINK}`;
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
