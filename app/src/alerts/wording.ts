// Every word of an alert that code writes, and the opt-out words (docs/alerts.md). None of it is
// model output. The model writes only the short message of an alert, and code replaces it
// whole with a line from here when it holds what only code may write.

import type { AlertItem } from "./types.js";

/** The line that stands in for a message that held a figure, a currency sign or an address. */
export const REPLACEMENT_LINES = {
  new: "A new match for your search. Want to know more about it?",
  price_drop: "The price dropped on a car I showed you.",
  gone: "A car I showed you is no longer listed.",
  mixed: "An update on your search.",
} as const;

/** The replacement line for the kinds of news an alert carries. */
export function replacementLine(kinds: readonly AlertItem["kind"][]): string {
  const distinct = [...new Set(kinds)];
  const only = distinct.length === 1 ? distinct[0] : undefined;
  return only ? REPLACEMENT_LINES[only] : REPLACEMENT_LINES.mixed;
}

/** The longest message an alert may carry, and the longest reason for sending nothing. */
export const ALERT_MESSAGE_MAX = 320;
export const NOTHING_REASON_MAX = 200;

// Control and invisible characters, line breaks among them, become plain spaces. Braces and
// angle brackets go too: they are what secret placeholders and markup are made of.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const MARKUP = /[{}<>]/g;
// Any number at all (a digit in any script, a fraction, a numeral letter), and any currency sign.
const FIGURE = /[\p{N}\p{Sc}]/u;
const WWW = /(?:^|[^\p{L}\p{N}])www\./iu;
const DOMAIN = /[\p{L}\p{M}\p{N}-]\.(?:\p{L}\p{M}*){2,}/u;

function readsAsAddress(word: string): boolean {
  return word.includes("://") || word.includes("@") || WWW.test(word) || DOMAIN.test(word);
}

/**
 * The message of an alert as it is sent: cleaned, and replaced whole by the fixed line for
 * its kinds of news when it holds a number, a currency sign or anything that reads as a web
 * address, or nothing is left. Code writes every figure on the cards (rule 3), so a message
 * that states one could contradict them. Returns whether it was replaced, for the trace.
 */
export function alertMessage(
  written: string,
  kinds: readonly AlertItem["kind"][],
): { body: string; replaced: boolean } {
  const clean = written.replace(UNSEEN, " ").replace(MARKUP, " ").replace(/ +/g, " ").trim();
  const unsafe =
    clean === "" ||
    FIGURE.test(clean) ||
    clean.split(" ").some(readsAsAddress) ||
    Array.from(clean).length > ALERT_MESSAGE_MAX;
  return unsafe
    ? { body: replacementLine(kinds), replaced: true }
    : { body: clean, replaced: false };
}

/**
 * The whole messages that turn unasked texts off, compared trimmed and lower-cased. They are
 * the words texting carriers treat as an opt-out.
 */
export const OPT_OUT_WORDS: readonly string[] = [
  "stop",
  "stop all",
  "stopall",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
];

/** The whole messages that turn them back on. */
export const OPT_IN_WORDS: readonly string[] = ["start", "unstop"];

/** What the buyer is told when unasked texts are turned off. */
export const ALERTS_OFF_TEXT =
  "Done. I won't text you first anymore. You can still text me anytime, and START turns alerts back on.";

/** What the buyer is told when they are turned back on. */
export const ALERTS_ON_TEXT =
  "Alerts are back on. I'll text you when a check finds something worth a look.";
