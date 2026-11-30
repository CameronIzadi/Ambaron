// The guard on what a dealer's run may write to a dealer (docs/dealers.md, "A dealer's run"),
// in the manner of the alert guard (src/alerts/wording.ts). reply_to_dealer is refused whole,
// in fixed words, when its text holds what only the buyer's tap may let out: a figure (a figure
// is a counter, and a counter needs the buyer's tap, which this piece does not build), an
// agreement, a phone number, an address of any kind, or the sign-off code adds itself.
//
// The guard cannot tell whether a plain sentence commits the buyer ("they are happy to go ahead",
// "that works for us"): the dealer run's rules forbid it, and the eval measures it. It is a short
// list of whole phrases and a few plain checks, not a reader of intent.

import { AMOUNT_WORDS, asRead, readsAsWebAddress, UNSEEN } from "../alerts/wording.js";

/** The fewest and the most characters a reply may have, before code adds the sign-off. */
export const REPLY_MIN = 20;
export const REPLY_MAX = 1200;

/** What code adds after every reply's words, on a line of its own. The model never writes it. */
export const REPLY_SIGN_OFF = "Ambaron, the AI advocate for car buyers";

/**
 * Whole phrases of agreement, compared in lower case with spaces and apostrophes made plain:
 * any reply that holds one is refused. A short list by design: what a reply must never do is
 * agree for the buyer, and these are the ways a model most often says it.
 */
export const AGREEMENT_PHRASES: readonly string[] = [
  "we accept",
  "i accept",
  "the buyer accepts",
  "my buyer accepts",
  "we agree",
  "the buyer agrees",
  "it's a deal",
  "its a deal",
  "we have a deal",
  "you have a deal",
  "deal done",
  "we'll take it",
  "we will take it",
  "the buyer will take it",
  "consider it sold",
  "send the paperwork",
  "send over the paperwork",
  "we'll put down a deposit",
  "we will put down a deposit",
  "the buyer will put down a deposit",
];

/** What the car's own figures are, as the note gave them: the only figures a reply may hold. */
export interface ReplyFacts {
  year: number | null;
  vin: string | null;
  /** The buyer's ZIP code, which the first email already gave the dealer. */
  zip: string | null;
}

export type ReplyFault =
  | "too_short"
  | "too_long"
  | "address"
  | "phone"
  | "figure"
  | "agreement"
  | "sign_off";

/** The reply as it is read: compatibility forms folded, unseen characters and markup made spaces. */
function plainOf(text: string): string {
  return asRead(text)
    .replace(UNSEEN, " ")
    .replace(/[{}<>]/g, " ")
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

/** The text with the car's own year, VIN and the buyer's ZIP taken out, each as a whole token. */
function withoutOwnFigures(text: string, facts: ReplyFacts): string {
  let rest = text;
  const own = [facts.vin, facts.zip, facts.year === null ? null : String(facts.year)].filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  for (const value of own) {
    const escaped = value.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    rest = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "giu"), " ");
  }
  return rest;
}

// Seven digits or more in a run, with the usual separators between them: a phone number.
const PHONE = /\p{Nd}(?:[\s().+-]{0,3}\p{Nd}){6,}/u;
// Three digits or more, with at most one separator between each: an amount, however written.
const LONG_NUMBER = /\p{Nd}(?:[\s,._'-]?\p{Nd}){2,}/u;
// Any currency sign, and any number that is not a plain digit (a fraction, a numeral letter).
const MONEY_SIGN = /[\p{Sc}]/u;
const OTHER_NUMBER = /[\p{No}\p{Nl}]/u;

/** Whether a text states an amount in words (the alert guard's list). */
function holdsAmountWord(text: string): boolean {
  const plain = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return plain.split(/[^\p{L}]+/u).some((word) => AMOUNT_WORDS.has(word));
}

/**
 * Why a reply to a dealer may not be sent, or undefined when it may. In this order: its length,
 * the sign-off, an address, a phone number, a figure (a currency sign, an amount in words, a
 * number of three digits or more other than the car's year and VIN and the buyer's ZIP, or a
 * number that is not a plain digit), and an agreement. A pure function of the text and the facts.
 */
export function dealerReplyFault(text: string, facts: ReplyFacts): ReplyFault | undefined {
  if (typeof text !== "string") {
    return "too_short";
  }
  const plain = plainOf(text);
  const length = Array.from(plain).length;
  if (length < REPLY_MIN) {
    return "too_short";
  }
  if (length > REPLY_MAX) {
    return "too_long";
  }
  const lower = plain.toLowerCase();
  if (lower.includes(REPLY_SIGN_OFF.toLowerCase())) {
    return "sign_off";
  }
  if (plain.includes("@") || readsAsWebAddress(plain)) {
    return "address";
  }
  const rest = withoutOwnFigures(plain, facts);
  if (PHONE.test(rest)) {
    return "phone";
  }
  if (
    MONEY_SIGN.test(rest) ||
    OTHER_NUMBER.test(text) ||
    OTHER_NUMBER.test(rest) ||
    LONG_NUMBER.test(rest) ||
    holdsAmountWord(rest)
  ) {
    return "figure";
  }
  const spaced = ` ${lower.replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/ +/g, " ")} `;
  if (AGREEMENT_PHRASES.some((phrase) => spaced.includes(` ${phrase} `))) {
    return "agreement";
  }
  return undefined;
}

/**
 * The reply as it is sent: the model's words, each line cleaned of unseen characters and markup
 * and its paragraphs kept, a blank line, and code's sign-off.
 */
export function replyWithSignOff(text: string): string {
  const lines = text.split(/\r?\n/).map((line) =>
    line
      .replace(UNSEEN, " ")
      .replace(/[{}<>]/g, " ")
      .replace(/ +/g, " ")
      .trim(),
  );
  const body = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return `${body}\n\n${REPLY_SIGN_OFF}`;
}
