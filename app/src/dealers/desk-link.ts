// The Desk link: the address in code's emails to a dealer where the dealership can type its
// itemized out-the-door price into a form instead of writing it in a reply (docs/desk.md).
//
// The link names one thread and nothing else: /desk/<thread id>.<mac>, where the mac is the first
// 128 bits of the vault's keyed hash of the thread's id under its own purpose, as the stop link's
// is of a dealer's (src/dealers/stop-link.ts). Nothing is stored when an email is sent. The token
// is stateless: it says which thread, and the thread's own rows say whether the link still works.
// So it works only while the thread is open, its Buying Pass is live and neither the dealer nor
// the thread's dealer address said no, asked each time the page is opened or posted (DeskStore in
// src/dealers/desk-store.ts): the link expires with its thread. Django's password-reset token is
// the pattern (an HMAC tied to the object's state, read 2026-12-08). The check is made in
// constant time. Whoever holds the link can type a quote for that one car: the link is written
// into the dealership's own email only, never logged, never written into a page, and removed from
// anything a person pastes back into a conversation (redactInbound).

import { timingSafeEqual } from "node:crypto";
import type { Vault } from "../secrets/vault.js";

/** The path of the Desk page, before its token. */
export const DESK_PATH = "/desk/";

/** The keyed hash's purpose: a mac made for anything else (a stop link's) never checks here. */
const PURPOSE = "dealer-desk-link";
/** 128 bits, as hexadecimal (RFC 6749, section 10.10: at most 2^-128 to guess). */
const MAC_HEX = 32;
const TOKEN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{32})$/;

function macOf(vault: Vault, threadId: string): string {
  return vault.keyedHash(PURPOSE, threadId.toLowerCase()).slice(0, MAC_HEX);
}

/** The token of a thread's Desk link: the thread's id, a dot, and its mac. */
export function deskToken(vault: Vault, threadId: string): string {
  return `${threadId.toLowerCase()}.${macOf(vault, threadId)}`;
}

/**
 * The whole Desk link of a thread on the site's own base address, built by the URL parser as the
 * stop link's is: the page's path replaces whatever path, query or fragment the base has. Never
 * built from a request's Host header (OWASP's Forgot Password cheat sheet).
 */
export function deskUrl(baseUrl: string, vault: Vault, threadId: string): string {
  return new URL(`${DESK_PATH}${deskToken(vault, threadId)}`, baseUrl).href;
}

/**
 * What of a Desk link a provider's error must not keep: the whole link and its token, for the
 * outbox's scrub of the error (safeErrorText). Empty for no link.
 */
export function deskLinkSecrets(link: string | undefined): string[] {
  if (link === undefined) {
    return [];
  }
  const at = link.indexOf(DESK_PATH);
  return at < 0 ? [link] : [link, link.slice(at + DESK_PATH.length)];
}

/**
 * The thread a Desk token names, when its mac checks, compared in constant time; else undefined.
 * Says nothing of whether the thread exists or is still open: the caller asks that.
 */
export function threadOfDeskToken(vault: Vault, token: string): string | undefined {
  const match = TOKEN.exec(token);
  if (!match) {
    return undefined;
  }
  const [, threadId, given] = match as unknown as [string, string, string];
  const expected = Buffer.from(macOf(vault, threadId), "utf8");
  const offered = Buffer.from(given, "utf8");
  return expected.length === offered.length && timingSafeEqual(expected, offered)
    ? threadId
    : undefined;
}
