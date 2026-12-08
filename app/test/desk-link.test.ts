// The Desk link's token (docs/desk.md, "The link"): its shape, its round trip through the vault's
// keyed hash, that a mac made for anything else never checks, and that it is removed from anything
// a person pastes or quotes back. Nothing reaches the network.

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DESK_PATH,
  deskLinkSecrets,
  deskToken,
  deskUrl,
  threadOfDeskToken,
} from "../src/dealers/desk-link.js";
import { dealerStopToken } from "../src/dealers/stop-link.js";
import { redactInbound, safeErrorText } from "../src/secrets/redact.js";
import { Vault } from "../src/secrets/vault.js";

const vault = new Vault(Buffer.alloc(32, 3));
const BASE = "https://ambaron.test";

describe("the Desk link's token", () => {
  it("is the thread's id, a dot and 32 hexadecimal characters, and names the thread back", () => {
    const threadId = randomUUID();
    const token = deskToken(vault, threadId);
    expect(token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[0-9a-f]{32}$/,
    );
    expect(token.startsWith(`${threadId}.`)).toBe(true);
    expect(threadOfDeskToken(vault, token)).toBe(threadId);
    // An id written in upper case makes the same token.
    expect(deskToken(vault, threadId.toUpperCase())).toBe(token);
  });

  it("checks nothing with a changed mac, another vault's key, or another thread's id", () => {
    const threadId = randomUUID();
    const token = deskToken(vault, threadId);
    const flipped = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
    expect(threadOfDeskToken(vault, flipped)).toBeUndefined();
    expect(threadOfDeskToken(new Vault(Buffer.alloc(32, 9)), token)).toBeUndefined();
    const mac = token.split(".")[1];
    expect(threadOfDeskToken(vault, `${randomUUID()}.${mac}`)).toBeUndefined();
  });

  it("never checks a mac made for the stop link, the same id under another purpose", () => {
    const id = randomUUID();
    expect(threadOfDeskToken(vault, dealerStopToken(vault, id))).toBeUndefined();
    expect(dealerStopToken(vault, id)).not.toBe(deskToken(vault, id));
  });

  it("refuses anything not of the one shape", () => {
    const token = deskToken(vault, randomUUID());
    for (const bad of [
      "",
      "x".repeat(43),
      token.toUpperCase(),
      `${token}0`,
      token.slice(0, -1),
      ` ${token}`,
      token.replace(".", "-"),
    ]) {
      expect(threadOfDeskToken(vault, bad), bad).toBeUndefined();
    }
  });

  it("is written on the site's own base address, whatever path or query the base has", () => {
    const threadId = randomUUID();
    const token = deskToken(vault, threadId);
    expect(deskUrl(BASE, vault, threadId)).toBe(`${BASE}${DESK_PATH}${token}`);
    expect(deskUrl("HTTPS://Ambaron.test/some/path?x=1#y", vault, threadId)).toBe(
      `${BASE}${DESK_PATH}${token}`,
    );
  });
});

describe("keeping the link out of what is stored", () => {
  it("is removed from a pasted or quoted text, whole and as its token alone", () => {
    const link = deskUrl(BASE, vault, randomUUID());
    const token = link.slice(link.indexOf(DESK_PATH) + DESK_PATH.length);
    expect(redactInbound(`See ${link} for the form.`)).toBe(
      `See ${BASE}/desk/[link removed] for the form.`,
    );
    const rewritten = `https://gateway.example/?url=${encodeURIComponent(link)}`;
    expect(redactInbound(rewritten)).not.toContain(token);
    expect(redactInbound(rewritten)).not.toContain(token.split(".")[1]);
  });

  it("gives the outbox's scrub the whole link and its token, and nothing for no link", () => {
    const link = deskUrl(BASE, vault, randomUUID());
    const secrets = deskLinkSecrets(link);
    expect(secrets).toEqual([link, link.slice(link.indexOf(DESK_PATH) + DESK_PATH.length)]);
    expect(deskLinkSecrets(undefined)).toEqual([]);
    const error = new Error(`provider said: bad header ${secrets[1]} in body`);
    expect(safeErrorText(error, secrets)).not.toContain(secrets[1]?.split(".")[1] ?? "");
  });
});
