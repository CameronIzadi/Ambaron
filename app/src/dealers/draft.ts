// A reply to a dealer in a model's own words (docs/dealers.md, "A dealer's run"; the Buying Pass's
// negotiation, piece 10): the body draft_reply is given, checked and filled by code. Pure
// functions.
//
// The model writes the body; every amount, the car, the VIN, the stock number and the ZIP code come
// in only through slots written {{name}}, which code fills from stored rows. So what the model typed
// may hold no digit of any script, no currency sign, no "@", no web address, no brace, no bracket
// and no control or default-ignorable character, and no stored name of the buyer's and no other
// dealer of the pass by name. Every check reads the NFKC form, names compared in lower case, and
// the draft goes in that form. The address, name and marker checks are run again on the draft as
// filled, so nothing is put together across a slot's edge, and a slot whose stored value holds a
// name, an address, a stop phrase or a marker cannot be used (it is never rewritten). The greeting, the stop line and the sign-off are code's (draftEmailText). A draft is never
// sent by the run that wrote it: it waits for the buyer's whole-message YES to the exact words.
//
// These checks are the floor and not the guard. A number written out in words ("five hundred
// dollars") and a commitment in plain words ("that works for us") pass them by design: code cannot
// soundly tell a commitment from a plain answer in free text (the old guard was removed for that,
// docs/dealers.md), so the buyer's YES on the exact words is what stands between a draft and a
// dealer.

import { cleanLabel } from "../core/clean.js";
import { redactInbound } from "../secrets/redact.js";
import { firstLineOf, holdsOptOutPhrase, OPT_OUT_LINES } from "./no.js";
import { quoteDollars } from "./quote-wording.js";
import { DEALER_STOP_MARKER, optOutLine, REPLY_SIGN_OFF } from "./reply-wording.js";

/** The longest draft, filled, in characters: DEALER_DRAFT_MAX_CHARS's default. */
export const DRAFT_MAX_CHARS_DEFAULT = 900;
/** The shortest draft, filled, in characters: anything shorter says nothing a fixed reply does not. */
export const DRAFT_MIN_CHARS = 20;
/** The most paragraphs a draft may have. */
export const DRAFT_PARAGRAPHS_MAX = 5;

/** The slots every draft may name, besides each line of the thread's current quote. */
export const DRAFT_SLOT_NAMES = [
  "car",
  "vin",
  "stock",
  "zip",
  "quote_total",
  "other_best_total",
] as const;

/** A line of the thread's current quote, by its number in the quote (1-based): label or amount. */
const LINE_SLOT = /^line_([1-9][0-9]{0,1})_(label|amount)$/;

/** Every {{...}} in a body: a slot, or something that is written like one. */
const SLOT = /\{\{([^{}]*)\}\}/g;

/**
 * The slot table: each slot name with the words code prints in its place, holding only the
 * slots whose stored value exists. Built from stored rows by draftSlots.
 */
export type DraftSlots = Readonly<Record<string, string>>;

/** What a draft's slots are filled from: every value a stored row's, none a model's. */
export interface DraftFacts {
  /** The car as carName writes it from the stored listing. */
  car: string | null;
  vin: string | null;
  /** The stored listing's stock number. */
  stock: string | null;
  /** The buyer's ZIP code, as the pass is sold by (passZipOf). */
  zip: string | null;
  /** This thread's current quote's stated total, in cents. */
  quoteTotalCents: number | null;
  /** This thread's current quote's lines, in the stored order. */
  quoteLines: readonly { label: string; cents: number }[];
  /**
   * The lowest current out-the-door total of another dealer of this pass whose quote passes
   * (itemised, adds up, a stated total), in cents. Never that dealer's name.
   */
  otherBestTotalCents: number | null;
  /**
   * The stored quotes those figures are read from, which a draft that names them is held to until
   * the buyer's YES (replyMayStillGo): never slots, never shown to the model.
   */
  quoteId?: string | null | undefined;
  otherBestQuoteId?: string | null | undefined;
}

/** The slot table from stored facts: a slot is in it only when its value is on file. */
export function draftSlots(facts: DraftFacts): DraftSlots {
  const slots: Record<string, string> = {};
  const put = (name: string, value: string | null, max: number) => {
    const clean = value === null ? "" : cleanLabel(value, max);
    if (clean !== "") {
      slots[name] = clean;
    }
  };
  put("car", facts.car, 120);
  put("vin", facts.vin, 20);
  put("stock", facts.stock, 30);
  put("zip", facts.zip, 10);
  if (facts.quoteTotalCents !== null) {
    slots.quote_total = quoteDollars(facts.quoteTotalCents);
  }
  facts.quoteLines.forEach((line, at) => {
    const label = cleanLabel(line.label, 80);
    if (label !== "") {
      slots[`line_${at + 1}_label`] = label;
    }
    slots[`line_${at + 1}_amount`] = quoteDollars(line.cents);
  });
  if (facts.otherBestTotalCents !== null) {
    slots.other_best_total = quoteDollars(facts.otherBestTotalCents);
  }
  return slots;
}

/** Why a draft is refused. Fixed codes, for the fixed words in DRAFT_REFUSALS. */
export type DraftRefusal =
  | "empty"
  | "control"
  | "stop_marker"
  | "unknown_slot"
  | "no_value"
  | "slot_unusable"
  | "brace"
  | "number"
  | "currency"
  | "at_sign"
  | "web_address"
  | "bracket"
  | "name"
  | "stop_phrase"
  | "too_short"
  | "too_long"
  | "too_many_paragraphs"
  | "marker";

/** What the model is told of a refused draft, by its reason, in fixed words. Nothing was stored. */
export const DRAFT_REFUSALS: Record<DraftRefusal, string> = {
  empty: "the draft is empty. Nothing was stored.",
  control: "the draft holds a control or invisible character. Nothing was stored.",
  stop_marker:
    "the draft names the stop link. Code adds the stop line to every email itself. Nothing was stored.",
  unknown_slot:
    "the draft names a slot that does not exist. Use only the slots listed in known.slots. Nothing was stored.",
  no_value:
    "the draft names a slot with no stored value for this thread. Use only the slots listed in known.slots. Nothing was stored.",
  slot_unusable:
    "the draft names a slot whose stored words may not go in an email: a name, an address, a stop phrase or something code would remove. Write the draft without that slot. Nothing was stored.",
  brace:
    "the draft holds a brace outside a slot. Write a slot as two braces, its name and two braces. Nothing was stored.",
  number:
    "the draft holds a digit. Write no number yourself: every amount, the car, the VIN, the stock number and the ZIP code go in only through their slots. Nothing was stored.",
  currency:
    "the draft holds a currency sign. Every amount goes in only through its slot. Nothing was stored.",
  at_sign: "the draft holds an @ sign. Write no email address. Nothing was stored.",
  web_address: "the draft holds what looks like a web address. Write no link. Nothing was stored.",
  bracket: "the draft holds a bracket or an angle bracket. Nothing was stored.",
  name: "the draft names the buyer or another dealer. Name neither. Nothing was stored.",
  stop_phrase:
    "the draft holds words that read as a request to stop email, which a dealer's reply quoting them could be taken for. Nothing was stored.",
  too_short: "the draft is too short to say anything. Nothing was stored.",
  too_long: "the draft is too long. Keep it short. Nothing was stored.",
  too_many_paragraphs: "the draft has too many paragraphs. Nothing was stored.",
  marker: "the draft holds something code would remove from an email. Nothing was stored.",
};

/** What checkDraft gives back: the finished paragraphs, or why not. */
export type DraftCheck =
  | { ok: true; paragraphs: string[] }
  | {
      ok: false;
      reason: DraftRefusal;
      /** The slot's name, for unknown_slot and no_value, when it is written as a name can be. */
      slot?: string;
    };

// Control, format, private-use, surrogate and unassigned characters. Line feeds and tabs are
// taken out before this is applied, as white space.
const CONTROL = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}]/u;
// Every default-ignorable code point (U+034F, the zero-width characters, the soft hyphen, the
// variation selectors and the like): nothing a reader sees, and enough to split a name or an
// address so a check of the text misses it.
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
// Every digit, of any script, and every other number character (a superscript, a fraction, a
// Roman numeral): a figure the model typed is a figure no stored row vouches for.
const NUMBER = /\p{N}/u;
const CURRENCY = /\p{Sc}/u;
const BRACKETS = /[[\]<>]/;
// A dot, after NFKC: the full stop and the ideographic one (the full-width and half-width forms
// become these two under NFKC).
const WWW = /(?:^|[^\p{L}\p{N}])www[.。]/iu;
// A dot inside a word with two letters or more after it: something.tld, as cleanLabel reads one.
// "e.g." and "U.S." pass; "car.Thanks" with no space does not.
const DOMAIN = /[\p{L}\p{M}\p{N}-][.。](?:\p{L}\p{M}*){2,}/u;

/** A text as every check reads it: NFKC, so a full-width "@" or a decomposed letter is the plain one. */
const normal = (text: string) => text.normalize("NFKC");

/** Words as names are compared with them: NFKC, lower case, anything but letters and digits one space. */
function nameWords(text: string): string {
  const words = normal(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
  return ` ${words} `;
}

/**
 * The first reason a text, in NFKC, holds an email address, a web address or a banned name: what
 * neither the words the model typed, nor the draft as filled, nor a slot's stored value may hold.
 */
function addressOrName(
  text: string,
  banned: readonly string[],
): "at_sign" | "web_address" | "name" | undefined {
  if (text.includes("@")) {
    return "at_sign";
  }
  if (text.includes("://") || WWW.test(text) || DOMAIN.test(text)) {
    return "web_address";
  }
  const words = nameWords(text);
  for (const name of banned) {
    const named = nameWords(name);
    if (named.trim().length >= 2 && words.includes(named)) {
      return "name";
    }
  }
  return undefined;
}

/**
 * Whether a slot's stored value may go in a draft: nothing invisible, no address, no banned name,
 * no stop phrase and nothing code would take out of an email. A value that fails makes its slot
 * unusable; it is never rewritten.
 */
function sendable(value: string, banned: readonly string[]): boolean {
  const text = normal(value);
  return !(
    CONTROL.test(value) ||
    IGNORABLE.test(value) ||
    addressOrName(text, banned) !== undefined ||
    holdsOptOutPhrase(text) ||
    OPT_OUT_LINES.includes(firstLineOf(text) ?? "") ||
    redactInbound(text) !== text
  );
}

/** The safe form of a slot name the model wrote, to repeat back to it, or undefined. */
function nameOf(written: string): string | undefined {
  return /^[a-z0-9_]{1,40}$/.test(written) ? written : undefined;
}

/**
 * A draft checked and filled: its paragraphs, each with its slots filled from the table and its
 * white space made single spaces, or the first reason it is refused. `banned` is every name the
 * draft may not hold: the buyer's stored name when there is one, and the name of every other
 * dealer of the pass. `maxChars` is DEALER_DRAFT_MAX_CHARS.
 */
export function checkDraft(
  body: string,
  slots: DraftSlots,
  banned: readonly string[],
  options: { maxChars?: number } = {},
): DraftCheck {
  const maxChars = options.maxChars ?? DRAFT_MAX_CHARS_DEFAULT;
  // Line breaks of every kind as one line feed; a tab as a space.
  const raw = body.replace(/\r\n|[\r\u2028\u2029\u0085]/g, "\n").replace(/\t/g, " ");
  if (raw.trim() === "") {
    return { ok: false, reason: "empty" };
  }
  if (CONTROL.test(raw.replace(/\n/g, " ")) || IGNORABLE.test(raw)) {
    return { ok: false, reason: "control" };
  }
  // Checked, filled and sent in its NFKC form: what the checks read is what goes.
  const text = normal(raw);

  // The slots, each a name code knows and has a value for that may go in an email; what the
  // model typed is the rest.
  for (const match of text.matchAll(SLOT)) {
    const name = match[1] ?? "";
    if (`{{${name}}}` === DEALER_STOP_MARKER) {
      return { ok: false, reason: "stop_marker" };
    }
    const known = (DRAFT_SLOT_NAMES as readonly string[]).includes(name) || LINE_SLOT.test(name);
    const slot = nameOf(name);
    if (!known) {
      return { ok: false, reason: "unknown_slot", ...(slot ? { slot } : {}) };
    }
    const value = slots[name];
    if (!Object.hasOwn(slots, name) || value === undefined) {
      return { ok: false, reason: "no_value", ...(slot ? { slot } : {}) };
    }
    if (!sendable(value, banned)) {
      return { ok: false, reason: "slot_unusable", ...(slot ? { slot } : {}) };
    }
  }
  const typed = text.replace(SLOT, " ");
  if (/[{}]/.test(typed)) {
    return { ok: false, reason: "brace" };
  }
  if (NUMBER.test(typed)) {
    return { ok: false, reason: "number" };
  }
  if (CURRENCY.test(typed)) {
    return { ok: false, reason: "currency" };
  }
  const typedHolds = addressOrName(typed, banned);
  if (typedHolds) {
    return { ok: false, reason: typedHolds };
  }
  if (BRACKETS.test(typed)) {
    return { ok: false, reason: "bracket" };
  }

  // Filled, then cut into paragraphs at blank lines, each one line of single spaces.
  const filled = text.replace(SLOT, (_, name: string) => slots[name] ?? "");
  const paragraphs = filled
    .split(/\n[ \p{Z}]*\n/u)
    .map((paragraph) => paragraph.replace(/[\s\p{Z}]+/gu, " ").trim())
    .filter((paragraph) => paragraph !== "");
  if (paragraphs.length > DRAFT_PARAGRAPHS_MAX) {
    return { ok: false, reason: "too_many_paragraphs" };
  }
  const joined = paragraphs.join("\n\n");
  if (Array.from(joined).length < DRAFT_MIN_CHARS) {
    return { ok: false, reason: "too_short" };
  }
  if (Array.from(joined).length > maxChars) {
    return { ok: false, reason: "too_long" };
  }
  // The draft as it would go, slots filled: no address or name made across a slot's edge. Digits
  // and currency signs are allowed here, since only a slot's text can have put them in.
  const filledHolds = addressOrName(joined, banned);
  if (filledHolds) {
    return { ok: false, reason: filledHolds };
  }
  // Nothing a dealer's reply could quote back and be read as its no by (src/dealers/no.ts).
  if (
    holdsOptOutPhrase(joined) ||
    paragraphs.some((paragraph) => OPT_OUT_LINES.includes(firstLineOf(paragraph) ?? ""))
  ) {
    return { ok: false, reason: "stop_phrase" };
  }
  // Nothing code would take out of an email it received: a draft never looks like code's markers.
  if (paragraphs.some((paragraph) => redactInbound(paragraph) !== paragraph)) {
    return { ok: false, reason: "marker" };
  }
  return { ok: true, paragraphs };
}

/**
 * Every stored quote a checked draft's filled slots read from: this thread's current quote when the
 * body names quote_total or any line slot, and the other dealer's quote when it names
 * other_best_total. The email is held to each until the buyer's YES (replyMayStillGo), so a figure
 * superseded meanwhile never goes.
 */
export function draftQuoteIds(body: string, facts: DraftFacts): string[] {
  const names = new Set([...body.matchAll(SLOT)].map((match) => match[1] ?? ""));
  const ids: string[] = [];
  const ownQuote = [...names].some((name) => name === "quote_total" || LINE_SLOT.test(name));
  if (ownQuote && facts.quoteId) {
    ids.push(facts.quoteId);
  }
  if (names.has("other_best_total") && facts.otherBestQuoteId) {
    ids.push(facts.otherBestQuoteId);
  }
  return ids;
}

/**
 * A checked draft's whole email: the greeting, its paragraphs, the stop line of a "draft" email
 * (with DEALER_STOP_MARKER, which the dealer's own link replaces when it is sent) and the sign-off.
 */
export function draftEmailText(paragraphs: readonly string[]): string {
  return ["Hello,", ...paragraphs, optOutLine("draft"), REPLY_SIGN_OFF].join("\n\n");
}
