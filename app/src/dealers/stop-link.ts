// The link in every email of code's to a dealer that stops all email from Ambaron to that
// dealership, for every buyer (docs/dealers.md, "The stop link"). The owner's decision of
// 2026-12-05: a link in the email, a page with one button, one press, done.
//
// The link names the dealer on Ambaron's list and nothing else: /dealer-stop/<dealer id>.<mac>,
// where the mac is the first 128 bits of the vault's keyed hash of the dealer's id under its own
// purpose. Nothing is stored when an email is sent, the link never expires (CAN-SPAM asks that an
// opt-out work for at least 30 days, and a dealer may press months later), and it works after a
// buyer's rows are gone, since a dealer is never deleted. It stops working only if the vault key
// is changed. The check is made in constant time.

import { timingSafeEqual } from "node:crypto";
import type { Vault } from "../secrets/vault.js";

/** The path of the stop link's page, before its token. */
export const DEALER_STOP_PATH = "/dealer-stop/";

/** The keyed hash's purpose: a mac made for anything else never checks here. */
const PURPOSE = "dealer-stop-link";
/** 128 bits, as hexadecimal. */
const MAC_HEX = 32;
const TOKEN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{32})$/;

function macOf(vault: Vault, dealerId: string): string {
  return vault.keyedHash(PURPOSE, dealerId.toLowerCase()).slice(0, MAC_HEX);
}

/** The token of a dealer's stop link: its id, a dot, and its mac. */
export function dealerStopToken(vault: Vault, dealerId: string): string {
  return `${dealerId.toLowerCase()}.${macOf(vault, dealerId)}`;
}

/**
 * The whole stop link of a dealer, on the site's own base address, built by the URL parser: the
 * page's path replaces whatever path, query or fragment the base address has (the route is at the
 * site's root), and the scheme and host come out in the parser's lower case. The settings loader
 * holds PUBLIC_BASE_URL to an http or https address and not to a bare origin, so this is where a
 * query or an upper-case scheme is dealt with.
 */
export function dealerStopUrl(baseUrl: string, vault: Vault, dealerId: string): string {
  return new URL(`${DEALER_STOP_PATH}${dealerStopToken(vault, dealerId)}`, baseUrl).href;
}

/**
 * What of a stop link a provider's error must not keep: the whole link and its token, for the
 * outbox's scrub of the error (safeErrorText), beside redactInbound's shape. Empty for no link.
 */
export function stopLinkSecrets(link: string | undefined): string[] {
  if (link === undefined) {
    return [];
  }
  const at = link.indexOf(DEALER_STOP_PATH);
  return at < 0 ? [link] : [link, link.slice(at + DEALER_STOP_PATH.length)];
}

/**
 * The dealer a stop link's token names, when its mac checks, compared in constant time; else
 * undefined. Says nothing of whether the dealer is on the list: the caller asks that.
 */
export function dealerOfStopToken(vault: Vault, token: string): string | undefined {
  const match = TOKEN.exec(token);
  if (!match) {
    return undefined;
  }
  const [, dealerId, given] = match as unknown as [string, string, string];
  const expected = Buffer.from(macOf(vault, dealerId), "utf8");
  const offered = Buffer.from(given, "utf8");
  return expected.length === offered.length && timingSafeEqual(expected, offered)
    ? dealerId
    : undefined;
}
