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
// angle brackets go too: they are what secret placeholders and markup are made of. Shared with
// the reply's reader (src/agent/reply-addresses.ts), which reads a word with them taken out.
export const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
const MARKUP = /[{}<>]/g;
// Any number at all (a digit in any script, a fraction, a numeral letter), and any currency sign.
const FIGURE = /[\p{N}\p{Sc}]/u;
const WWW = /(?:^|[^\p{L}\p{N}])www\./iu;
const DOMAIN = /[\p{L}\p{M}\p{N}-]\.(?:\p{L}\p{M}*){2,}/u;
// What else a full stop can be written as: the ideographic one, the fullwidth and halfwidth
// ones, the one dot leader and the small full stop. Read as "." after NFKC, which turns most
// of them into one already, so that "example。com" reads as the address it is.
const OTHER_STOPS = /[。．｡․﹒]/g;

/**
 * Words that state an amount without a digit, in English and in Spanish, compared whole, in
 * any case and with accents removed. The tens are here, because "under twenty K" is a price;
 * the units are not: "this one looks like a fit" is ordinary speech. A "k" standing alone is
 * the thousand of "twenty K". "por ciento" is caught by "ciento".
 */
export const AMOUNT_WORDS: ReadonlySet<string> = new Set([
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
  "k",
  "veinte",
  "treinta",
  "cuarenta",
  "cincuenta",
  "sesenta",
  "setenta",
  "ochenta",
  "noventa",
  "hundred",
  "hundreds",
  "thousand",
  "thousands",
  "million",
  "millions",
  "billion",
  "billions",
  "grand",
  "dollar",
  "dollars",
  "buck",
  "bucks",
  "cent",
  "cents",
  "percent",
  "cien",
  "ciento",
  "mil",
  "millon",
  "millones",
  "dolar",
  "dolares",
  "peso",
  "pesos",
]);

/** The longest word a message may hold: past it, a word is a string of something, not a word. */
export const LONGEST_WORD = 30;

/** Text as compatibility forms and other full stops would make it read. */
export function asRead(text: string): string {
  return text.normalize("NFKC").replace(OTHER_STOPS, ".");
}

function wordReadsAsAddress(word: string): boolean {
  return word.includes("://") || WWW.test(word) || DOMAIN.test(word);
}

/**
 * Whether a text holds anything that reads as a web address once compatibility forms and
 * other full stops are read as plain ones: a scheme, "www." or a dotted name such as
 * "example.com". Shared with the reply path, which may not put an address in the first text
 * of a buyer's thread.
 */
export function readsAsWebAddress(text: string): boolean {
  return asRead(text).split(/\s+/u).some(wordReadsAsAddress);
}

/** Whether a message states an amount in words. */
function holdsAmountWord(text: string): boolean {
  const plain = asRead(text).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return plain.split(/[^\p{L}]+/u).some((word) => AMOUNT_WORDS.has(word));
}

/**
 * The message of an alert as it is sent: cleaned, and replaced whole by the fixed line for
 * its kinds of news when it holds a number, a currency sign, an amount in words, a word
 * longer than LONGEST_WORD, or anything that reads as a web address or an email address, or
 * nothing is left. Code writes every figure on the cards (rule 3), so a message that states
 * one could contradict them. Returns whether it was replaced, for the trace. It cannot tell a
 * plain sentence that states a false fact: the alert rules forbid that, and the eval measures it.
 */
export function alertMessage(
  written: string,
  kinds: readonly AlertItem["kind"][],
): { body: string; replaced: boolean } {
  const clean = written.replace(UNSEEN, " ").replace(MARKUP, " ").replace(/ +/g, " ").trim();
  const read = asRead(clean);
  const words = read.split(/\s+/u);
  const unsafe =
    clean === "" ||
    FIGURE.test(read) ||
    holdsAmountWord(clean) ||
    words.some((word) => Array.from(word).length > LONGEST_WORD) ||
    words.some((word) => word.includes("@") || wordReadsAsAddress(word)) ||
    Array.from(clean).length > ALERT_MESSAGE_MAX;
  return unsafe
    ? { body: replacementLine(kinds), replaced: true }
    : { body: clean, replaced: false };
}

/**
 * The whole messages that turn unasked texts off, compared trimmed and lower-cased. They are
 * the words texting carriers treat as an opt-out, among them the seven the federal rule on
 * revoking consent names (47 CFR 64.1200(a)(10): stop, quit, end, revoke, opt out, cancel,
 * unsubscribe), and every keyword after which the texting
 * provider blocks the number (isLinqOptOutKeyword in src/channels/linq.ts, which counts five
 * only in exact upper case and "opt out" in any casing): a keyword our code processes must turn
 * our switch off as the provider's block goes on.
 */
export const OPT_OUT_WORDS: readonly string[] = [
  "stop",
  "stop all",
  "stopall",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
  "revoke",
  "optout",
  "opt out",
  "opt-out",
];

/**
 * A whole message made plain, for the opt-out reader's second look and nothing else:
 * lower-cased; an apostrophe (the straight one, or U+2019, which an iPhone types) taken out
 * where it stands between two letters, so "don't" reads "dont"; runs of white space made one
 * space; trimmed; then the full stops and exclamation marks at the end taken off (with any
 * spaces among them), and trimmed again. That is all it does. A comma, a question mark, an
 * apostrophe anywhere else, an emoji, a name or any other word is left as it is, and leaves a
 * different message: "Don't, text me." means the opposite of a stop, and "'STOP'?" or
 * "optout?" asks about the word. A stop must be read from the whole message and never
 * searched for inside a longer one.
 */
export function plainMessage(body: string): string {
  return body
    .toLowerCase()
    .replace(/(?<=\p{L})['\u2019](?=\p{L})/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.!\s]+$/u, "")
    .trim();
}

/**
 * The cores of a stop in ordinary words, already made plain: the opt-out words themselves, so
 * that "Stop." and "please unsubscribe" count, and the ways a buyer asks for no more texts from
 * Ambaron at all. Nothing about some cars or one search is here ("stop sending me white cars",
 * "stop looking", "pause alerts"), nothing that answers a car ("not interested", "no thanks"),
 * nothing about the plan ("cancel my plan"), and not "stop it", which can be about anything.
 * Nor "stop sending me these", "stop sending these" or "can you stop": after an alert or a
 * question they can mean one car or one search. Those reach the model.
 */
export const OPT_OUT_CORES: readonly string[] = [
  ...OPT_OUT_WORDS,
  "stop texting me",
  "stop texting",
  "stop messaging me",
  "stop messaging",
  "stop texts",
  "stop the texts",
  "stop all texts",
  "stop sending me texts",
  "stop sending me messages",
  "stop sending texts",
  "stop sending messages",
  "stop sending me these texts",
  "stop sending me these messages",
  "stop contacting me",
  "stop alerts",
  "stop the alerts",
  "stop sending alerts",
  "stop sending me alerts",
  "no more alerts",
  "turn off alerts",
  "turn alerts off",
  "turn off the alerts",
  "cancel alerts",
  "cancel my alerts",
  "cancel the alerts",
  "no more texts",
  "no more messages",
  "dont text me",
  "dont text me anymore",
  "dont text me again",
  "dont message me",
  "do not text me",
  "do not text me anymore",
  "do not text me again",
  "do not message me",
  "dont contact me",
  "do not contact me",
  "quit texting me",
  "quit messaging me",
  "can you stop texting me",
  "could you stop texting me",
  "unsubscribe me",
  "remove me",
  "opt me out",
  "take me off your list",
  "take me off the list",
  "leave me alone",
  "i want to unsubscribe",
  "i want to opt out",
];

/**
 * The two cores that are questions. Each is in the set with and without a closing "?", alone
 * and in each polite form ("can you stop texting me please?"). No other member of the set has
 * a question mark: "stop?" asks about the word.
 */
export const OPT_OUT_QUESTIONS: readonly string[] = [
  "can you stop texting me",
  "could you stop texting me",
];

/** One polite word a buyer may put in front of a core ("please stop texting me")... */
export const POLITE_BEFORE: readonly string[] = ["please", "pls", "plz"];

/** ...or one behind it ("stop thanks"), never both. */
export const POLITE_AFTER: readonly string[] = ["please", "pls", "thanks", "thank you"];

/**
 * Every whole message, made plain, that turns unasked texts off as "stop" does: each core
 * alone, with one polite word in front, or with one behind, the polite word joined by a space
 * or by a comma and a space ("please, stop texting me", "stop texting me, thanks"), the one
 * place a comma may stand; and each form of a question core also with a closing "?". Built
 * once from the lists above, so that the lists are what a reader checks.
 */
export const OPT_OUT_PHRASES: ReadonlySet<string> = new Set(
  OPT_OUT_CORES.flatMap((core) => {
    const forms = [
      core,
      ...POLITE_BEFORE.flatMap((word) => [`${word} ${core}`, `${word}, ${core}`]),
      ...POLITE_AFTER.flatMap((word) => [`${core} ${word}`, `${core}, ${word}`]),
    ];
    return OPT_OUT_QUESTIONS.includes(core)
      ? [...forms, ...forms.map((form) => `${form}?`)]
      : forms;
  }),
);

/**
 * The whole messages that turn them back on, compared trimmed and lower-cased, exactly: not
 * made plain, so "start." is an ordinary message. A wrong "on" sends texts the buyer did not
 * ask for, where a missed one costs the buyer one more word.
 */
export const OPT_IN_WORDS: readonly string[] = ["start", "unstop", "optin", "opt in", "opt-in"];

/** What the buyer is told when unasked texts are turned off. */
export const ALERTS_OFF_TEXT =
  "Done. I won't text you first anymore. You can still text me anytime, and START turns alerts back on.";

/**
 * Added to that text for a buyer on a paid plan. A bare "cancel" turns alerts off, on purpose, and
 * a buyer who meant their plan is told the whole message that does that (docs/billing.md).
 */
export const CANCEL_PLAN_LINE = 'To cancel your plan, text "cancel my plan".';

/** What the buyer is told when they are turned back on. */
export const ALERTS_ON_TEXT =
  "Alerts are back on. I'll text you when a check finds something worth a look.";
