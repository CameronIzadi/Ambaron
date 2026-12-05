// Making a dealer's email fit to store, whichever provider delivered it. An email is outside
// content (docs/dealers.md): its words are kept as they arrived, with only what the database
// cannot hold and what a reader cannot see taken out, and never cut. The router then removes
// card numbers and our own links (redactInbound in src/secrets/redact.ts), as for a text.
//
// src/core/clean.ts is for names: it drops punctuation and anything that looks like a link, so
// it would wipe a file name such as "quote.pdf" and spoil a quote's figures. These keep them.

import { DEALER_TEXT_MAX } from "../events/types.js";

/** What stands in for an email's words that were too long to keep whole. They are never cut. */
export const DEALER_TOO_LONG_TEXT = "[an email too long to be read here. Its words were not kept]";
/** What stands in for a subject too long to keep whole. */
export const DEALER_TOO_LONG_SUBJECT = "[a subject too long to be kept]";
/** The longest subject kept: the event's own cap. */
export const DEALER_SUBJECT_MAX = 200;
/** What stands in for a sender whose address could not be read. */
export const DEALER_NO_SENDER = "[no sender address]";
/**
 * What stands in for an email's words when its only words were HTML that could not be turned
 * into text within the limits (too long, nested too deep, or broken). The HTML is not kept.
 */
export const DEALER_UNREADABLE_TEXT =
  "[an email whose words could not be read here. They were not kept]";

const NUL = String.fromCharCode(0);
/** A class range of char codes, written from numbers so that this file stays plain ASCII. */
function range(from: number, to: number): string {
  const hex = (code: number) => `\\u${code.toString(16).padStart(4, "0")}`;
  return `${hex(from)}-${hex(to)}`;
}
const REPLACEMENT = String.fromCharCode(0xfffd);
// Format characters (zero-width ones and the direction overrides among them) and every control
// character but the tab and the line feed: none can be seen, and some reorder what is seen.
const UNSEEN = new RegExp(`[\\p{Cf}${range(0, 8)}${range(0x0b, 0x1f)}${range(0x7f, 0x9f)}]`, "gu");
// Line and paragraph separators read as line breaks.
const SEPARATORS = new RegExp(`[${range(0x2028, 0x2029)}]`, "g");
// Every kind of line break, for a value that must stay on one line.
const LINE_BREAKS = new RegExp(`[\\r\\n\\t${range(0x2028, 0x2029)}]+`, "g");

/** A string the database can hold: a NUL and half of a surrogate pair each become U+FFFD. */
export function storable(text: string): string {
  // toWellFormed is in Node 20 and newer than this project's TypeScript library setting.
  const whole = (text as string & { toWellFormed(): string }).toWellFormed();
  return whole.replaceAll(NUL, REPLACEMENT);
}

/** An email's words, fit to store: line breaks kept as line feeds, nothing unseen, never cut. */
export function cleanMailText(text: string | undefined): string {
  const kept = storable(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(SEPARATORS, "\n")
    .replace(UNSEEN, "");
  return kept.length > DEALER_TEXT_MAX ? DEALER_TOO_LONG_TEXT : kept;
}

/** A subject, fit to store: one line, nothing unseen, and replaced whole when too long. */
export function cleanSubject(subject: string | undefined): string {
  const kept = storable(subject ?? "")
    .replace(LINE_BREAKS, " ")
    .replace(UNSEEN, "")
    .trim();
  return kept.length > DEALER_SUBJECT_MAX ? DEALER_TOO_LONG_SUBJECT : kept;
}

/**
 * An attachment's file name as the dealer gave it, fit to store and show: no folder before it,
 * nothing unseen, at most 200 characters. A name is a label and not a message, so a long one is
 * shortened, at a whole character.
 */
export function cleanFileName(name: string | undefined): string {
  const base = storable(name ?? "")
    .replace(UNSEEN, "")
    .replace(LINE_BREAKS, " ")
    .split(/[\\/]/)
    .at(-1)
    ?.trim();
  return cutWhole(base ?? "", FILE_NAME_MAX).trim();
}

/** The longest file name kept, in UTF-16 code units: the unit the event's schema counts in. */
export const FILE_NAME_MAX = 200;

/**
 * The first `max` UTF-16 code units of a text, one fewer when the cut would split a surrogate
 * pair. Every cap here counts code units, as zod's checks of the event do, so a value that
 * passes a cap here passes the schema, whatever characters it holds.
 */
function cutWhole(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** A media type as a provider gives it, lower case, or the generic one when it is not in form. */
export function cleanContentType(type: string | undefined): string {
  const lower = (type ?? "").trim().toLowerCase();
  return lower.length <= 100 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(lower)
    ? lower
    : "application/octet-stream";
}

// An address as a mail system writes one for a sender: one @, no spaces, quotes, angle brackets
// or control characters. Only used to keep a sender's address, never to send to it.
const SENDER = new RegExp(
  `^[^\\s@"<>()\\\\,;:[\\]${range(0, 0x1f)}${range(0x7f, 0x7f)}]{1,64}@[A-Za-z0-9.-]{1,253}$`,
);

/** The sender's address in lower case, or the fixed marker when it is not one. */
export function cleanSender(address: string | undefined): string {
  const lower = (address ?? "").trim().toLowerCase();
  return lower.length <= 254 && SENDER.test(lower) ? lower : DEALER_NO_SENDER;
}

// A domain name as DNS writes one, in lower case: two labels or more of letters, digits and inner
// hyphens, each at most 63 long, joined by single dots. No leading or trailing dot, no underscore,
// no space. The database's copy of the sender rule holds the same pattern (DOMAIN_NAME_SQL).
const DOMAIN_NAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** DOMAIN_NAME as the database's regular expression writes it, for the test that holds the two. */
export const DOMAIN_NAME_SQL = DOMAIN_NAME.source.replaceAll("(?:", "(");

/** True for a domain name in DNS's own lower-case form, as written, with nothing trimmed. */
export function isDomainName(domain: string | null | undefined): domain is string {
  return typeof domain === "string" && domain.length <= 253 && DOMAIN_NAME.test(domain);
}

/**
 * An authenticated domain (an envelope sender's, a DKIM signature's) in lower case, or undefined
 * when it is not a domain name in DNS's own form. Only compared with a From address's domain
 * (src/dealers/sender.ts), never sent to or looked up.
 */
export function cleanDomainName(domain: string | undefined): string | undefined {
  const lower = (domain ?? "").trim().toLowerCase();
  return isDomainName(lower) ? lower : undefined;
}
