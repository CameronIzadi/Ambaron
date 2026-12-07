// The three links in an email to a customer (docs/alerts.md, "Alerts by email"), each a token whose
// mac is its authority. Nothing is stored when an email is sent, and no link needs a cookie or a
// sign-in: the email's own reader presses them, from any mail program.
//
// - A car's link, /go/<action id>.<listing id>.<mac>: the email (its mail.send action) and the car
//   it showed. The page sends the reader on to the stored listing's own page, and only that.
// - The stop link, /mail-stop/<customer id>.<search id or "all">.<mac>: one search's alert email,
//   or (for an email that belongs to no search) all email but sign-in codes. It is also the
//   List-Unsubscribe header's address, so it takes a one-click POST from a mail program.
// - The resume link, /mail-resume/<customer id>.<search id>.<paused at>.<mac>: a search the idle
//   pause paused, and the moment of that one pause (searches.idle_paused_at, in milliseconds), which
//   the mac covers: the link resumes that pause and no later one (finding M8 of step 1's review).
//
// Each mac is the first 128 bits of the vault's keyed hash of the link's parts under a purpose of
// its own, so a mac made for one kind of link never checks as another, and is compared in
// constant time. A link stops working only if the vault key is changed.

import { timingSafeEqual } from "node:crypto";
import type { Vault } from "../secrets/vault.js";

export const GO_PATH = "/go/";
export const MAIL_STOP_PATH = "/mail-stop/";
export const MAIL_RESUME_PATH = "/mail-resume/";

const PURPOSES = {
  go: "customer-mail-car-link",
  stop: "customer-mail-stop-link",
  resume: "customer-mail-resume-link",
} as const;

type LinkKind = keyof typeof PURPOSES;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MAC_HEX = 32;
const GO_TOKEN = new RegExp(`^(${UUID})\\.(${UUID})\\.([0-9a-f]{${MAC_HEX}})$`);
const STOP_TOKEN = new RegExp(`^(${UUID})\\.(${UUID}|all)\\.([0-9a-f]{${MAC_HEX}})$`);
const RESUME_TOKEN = new RegExp(`^(${UUID})\\.(${UUID})\\.([0-9]{1,15})\\.([0-9a-f]{${MAC_HEX}})$`);

function macOf(vault: Vault, kind: LinkKind, first: string, second: string): string {
  return vault
    .keyedHash(PURPOSES[kind], `${first.toLowerCase()}:${second.toLowerCase()}`)
    .slice(0, MAC_HEX);
}

function tokenOf(vault: Vault, kind: LinkKind, first: string, second: string): string {
  return `${first.toLowerCase()}.${second.toLowerCase()}.${macOf(vault, kind, first, second)}`;
}

function readToken(
  vault: Vault,
  kind: LinkKind,
  pattern: RegExp,
  token: string,
): [string, string] | undefined {
  const match = pattern.exec(token);
  if (!match) {
    return undefined;
  }
  const [, first, second, given] = match as unknown as [string, string, string, string];
  const expected = Buffer.from(macOf(vault, kind, first, second), "utf8");
  const offered = Buffer.from(given, "utf8");
  return expected.length === offered.length && timingSafeEqual(expected, offered)
    ? [first, second]
    : undefined;
}

/** A whole link on the site's own base address: the path replaces whatever the base has. */
function linkOn(baseUrl: string, path: string, token: string): string {
  return new URL(`${path}${token}`, baseUrl).href;
}

/** The link to a car an email showed. */
export function carLink(baseUrl: string, vault: Vault, actionId: string, listingId: string) {
  return linkOn(baseUrl, GO_PATH, tokenOf(vault, "go", actionId, listingId));
}

/** The email and the car a car's link names, when its mac checks; else undefined. */
export function readCarToken(
  vault: Vault,
  token: string,
): { actionId: string; listingId: string } | undefined {
  const read = readToken(vault, "go", GO_TOKEN, token);
  return read ? { actionId: read[0], listingId: read[1] } : undefined;
}

/** The stop link of a search's alert email, or, with no search, of all email but sign-in codes. */
export function stopLink(
  baseUrl: string,
  vault: Vault,
  customerId: string,
  searchId: string | null,
): string {
  return linkOn(baseUrl, MAIL_STOP_PATH, tokenOf(vault, "stop", customerId, searchId ?? "all"));
}

/** The customer and the search (null for all email) a stop link names, when its mac checks. */
export function readStopToken(
  vault: Vault,
  token: string,
): { customerId: string; searchId: string | null } | undefined {
  const read = readToken(vault, "stop", STOP_TOKEN, token);
  return read ? { customerId: read[0], searchId: read[1] === "all" ? null : read[1] } : undefined;
}

/** The link that resumes a search the idle pause paused, at the moment it paused it. */
export function resumeLink(
  baseUrl: string,
  vault: Vault,
  customerId: string,
  searchId: string,
  pausedAt: Date,
): string {
  const at = String(pausedAt.getTime());
  const mac = macOf(vault, "resume", customerId, `${searchId.toLowerCase()}:${at}`);
  return linkOn(
    baseUrl,
    MAIL_RESUME_PATH,
    `${customerId.toLowerCase()}.${searchId.toLowerCase()}.${at}.${mac}`,
  );
}

/** The customer, the search and the pause a resume link names, when its mac checks. */
export function readResumeToken(
  vault: Vault,
  token: string,
): { customerId: string; searchId: string; pausedAt: Date } | undefined {
  const match = RESUME_TOKEN.exec(token);
  if (!match) {
    return undefined;
  }
  const [, customerId, searchId, at, given] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  const expected = Buffer.from(macOf(vault, "resume", customerId, `${searchId}:${at}`), "utf8");
  const offered = Buffer.from(given, "utf8");
  return expected.length === offered.length && timingSafeEqual(expected, offered)
    ? { customerId, searchId, pausedAt: new Date(Number(at)) }
    : undefined;
}

/**
 * The user agents of the mail scanners and link previewers known to fetch every link in an email
 * before a person sees it, so that their GET is not counted as the customer's press (docs/alerts.md,
 * "Alerts by email"). A scanner that presents itself as a browser cannot be told from one; that is
 * why an open is never counted and a press only resets the idle pause, which a scanner's press
 * cannot do more than delay.
 */
const SCANNERS: readonly RegExp[] = [
  /BingPreview/i, // Microsoft's link preview, which Outlook's Safe Links also uses
  /Microsoft Office/i, // Outlook and Office fetching a link to show it
  /ms-office/i,
  /GoogleImageProxy/i, // Gmail's image proxy
  /Google-Safety/i, // Gmail's link check
  /Barracuda/i, // Barracuda's mail gateway
  /Proofpoint/i, // Proofpoint's URL Defense
  /Mimecast/i, // Mimecast's URL protection
  /YahooMailProxy/i, // Yahoo Mail's proxy
  /Slackbot|Twitterbot|facebookexternalhit|WhatsApp|LinkedInBot|Discordbot|TelegramBot/i,
  /\b(bot|crawler|spider|preview|scanner)\b/i,
  /^(curl|wget|python-requests|Go-http-client|okhttp|Java)\b/i,
];

/** Whether a request's user agent is one of the known scanners, or missing. */
export function isScanner(userAgent: string | undefined): boolean {
  if (userAgent === undefined || userAgent.trim() === "") {
    return true;
  }
  return SCANNERS.some((pattern) => pattern.test(userAgent));
}
