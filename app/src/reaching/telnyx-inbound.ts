// Telnyx's webhooks for texts to and from dealers (docs/reaching.md, "The provider: Telnyx"): the
// Ed25519 signature over the raw bytes first, then the body. Nothing of a delivery is parsed,
// logged or kept before its signature and its time have passed.
//
// NEVER RUN AGAINST TELNYX. Written from Telnyx's pages, read on 2026-12-08: "Receiving webhooks"
// (the envelope, the headers, the signed string, "Use the `data.id` field as an idempotency key"),
// "Receive a message" (message.received's payload), "Advanced opt-in/out" (autoresponse_type)
// and its Node SDK's src/lib/webhooks.ts (a 32-byte raw key, a 64-byte signature, 300 seconds
// either way). Its tests sign their own deliveries with a key of their own.

import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { storable } from "../dealers/clean-mail.js";
import { DEALER_TEXT_BODY_MAX, DealerText } from "../events/types.js";
import type { DealerTextDelivery, DealerTextInbound } from "./provider.js";
import { telnyxCode } from "./telnyx.js";

/** How far a delivery's timestamp may be from our clock, either way: Telnyx's SDK's 300 seconds. */
export const TELNYX_TIMESTAMP_TOLERANCE_SECONDS = 300;
/**
 * The largest body read at all. A text is at most ten segments and its pictures come as links,
 * so a real delivery is a few kilobytes.
 */
export const TELNYX_MAX_BODY_BYTES = 256 * 1024;
/** What stands in for a dealer's text too long to keep whole. It is never cut. */
export const DEALER_TEXT_TOO_LONG = "[a text too long to be read here. Its words were not kept]";
/** What stands in for a dealer's text that was only pictures. None is fetched or kept. */
export const DEALER_TEXT_PICTURES_ONLY = "[a picture, no text]";

/**
 * The DER that goes before the 32 raw bytes of an Ed25519 public key to make it a
 * SubjectPublicKeyInfo (RFC 8410): Node takes a raw key only that way.
 */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** A number of the North American plan: the only kind a dealer's text is taken from or to. */
const NANP = /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/;
/** Telnyx's ids are UUIDs ("Send a message": data.id, format uuid). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The most pictures counted on one text: the event's own cap. */
const MEDIA_MAX = 20;

/**
 * The public key for Telnyx's signatures, from TELNYX_PUBLIC_KEY: 32 bytes in base64. Throws,
 * naming only the setting and never its value, when it is not that.
 */
export function telnyxPublicKey(base64: string): KeyObject {
  const raw = BASE64.test(base64) ? Buffer.from(base64, "base64") : undefined;
  if (raw === undefined || raw.length !== 32) {
    throw new Error("TELNYX_PUBLIC_KEY must be 32 bytes in base64, as Telnyx shows it");
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

/** The body as the bytes that were signed: a route hands the bytes as they came, a test a string. */
function bytesOf(rawBody: Uint8Array | string): Uint8Array {
  return typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
}

/**
 * Whether a delivery is Telnyx's: the two headers present, the timestamp unix seconds within
 * TELNYX_TIMESTAMP_TOLERANCE_SECONDS of `now` either way (a captured delivery cannot be given a
 * longer life by a timestamp ahead of us), and the signature exactly 64 bytes that verify over
 * `{timestamp}|{raw body}`, the bytes as they arrived.
 */
export function verifyTelnyxSignature(input: {
  key: KeyObject;
  rawBody: Uint8Array | string;
  headers: Headers;
  now: Date;
}): boolean {
  const signature = input.headers.get("telnyx-signature-ed25519");
  const timestamp = input.headers.get("telnyx-timestamp");
  if (signature === null || timestamp === null) {
    return false;
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) {
    return false;
  }
  const apart = Math.abs(input.now.getTime() / 1000 - Number(timestamp));
  if (!(apart <= TELNYX_TIMESTAMP_TOLERANCE_SECONDS)) {
    return false;
  }
  if (!BASE64.test(signature)) {
    return false;
  }
  const given = Buffer.from(signature, "base64");
  if (given.length !== 64) {
    return false;
  }
  try {
    return verify(
      null,
      Buffer.concat([Buffer.from(`${timestamp}|`, "utf8"), bytesOf(input.rawBody)]),
      input.key,
      given,
    );
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The one phone number of a `{phone_number}` object, or undefined. */
function phoneOf(value: unknown): string | undefined {
  const phone = isRecord(value) ? value.phone_number : undefined;
  return typeof phone === "string" ? phone : undefined;
}

export class TelnyxDeliveries implements DealerTextInbound {
  private readonly key: KeyObject;

  /** `publicKey` is TELNYX_PUBLIC_KEY. Throws in fixed words when it is not a key. */
  constructor(publicKey: string) {
    this.key = telnyxPublicKey(publicKey);
  }

  async read(input: {
    rawBody: Uint8Array | string;
    headers: Headers;
    now: Date;
  }): Promise<DealerTextDelivery | undefined> {
    if (bytesOf(input.rawBody).byteLength > TELNYX_MAX_BODY_BYTES) {
      return undefined;
    }
    if (!verifyTelnyxSignature({ key: this.key, ...input })) {
      return undefined;
    }
    let body: unknown;
    try {
      // Read only after the signature passed over these same bytes.
      body = JSON.parse(Buffer.from(bytesOf(input.rawBody)).toString("utf8"));
    } catch {
      return undefined;
    }
    const data = isRecord(body) ? body.data : undefined;
    if (!isRecord(data) || typeof data.event_type !== "string" || !isRecord(data.payload)) {
      return undefined;
    }
    switch (data.event_type) {
      case "message.received":
        return readReceived(data.payload);
      case "message.sent":
      case "message.finalized":
        return readStatus(data.payload);
      default:
        return { kind: "ignored" };
    }
  }
}

/**
 * A dealer's text. Its id is the message's own (`payload.id`), not the event's (`data.id`): each
 * message gives one message.received, so both are kept through Telnyx's retries, and the
 * message's names the text itself under any redelivery. A text that is not one dealer's to one of
 * our numbers, both of the North American plan, is acknowledged and not taken.
 */
function readReceived(payload: Record<string, unknown>): DealerTextDelivery | undefined {
  const id = payload.id;
  if (typeof id !== "string" || !UUID.test(id)) {
    return undefined;
  }
  if (payload.direction !== "inbound") {
    return { kind: "ignored" };
  }
  const from = phoneOf(payload.from);
  const recipients = Array.isArray(payload.to) ? payload.to : undefined;
  if (recipients === undefined || recipients.length === 0) {
    return undefined;
  }
  if (recipients.length !== 1) {
    // A group text: the dealer cannot be answered alone, and the line names one pair.
    return { kind: "ignored" };
  }
  const to = phoneOf(recipients[0]);
  if (from === undefined || to === undefined || !NANP.test(from) || !NANP.test(to)) {
    return { kind: "ignored" };
  }
  if (payload.text !== undefined && payload.text !== null && typeof payload.text !== "string") {
    return undefined;
  }
  if (payload.media !== undefined && payload.media !== null && !Array.isArray(payload.media)) {
    return undefined;
  }
  // Counted only: no picture's address is read, fetched or kept.
  const media = Math.min(Array.isArray(payload.media) ? payload.media.length : 0, MEDIA_MAX);
  const words = storable(typeof payload.text === "string" ? payload.text : "");
  let text: string;
  if (words.length > DEALER_TEXT_BODY_MAX) {
    // A cut text could lose its end ("... do not sell it"), so none of it is kept.
    text = DEALER_TEXT_TOO_LONG;
  } else if (words.trim().length > 0) {
    text = words;
  } else if (media > 0) {
    text = DEALER_TEXT_PICTURES_ONLY;
  } else {
    return { kind: "ignored" };
  }
  const event = DealerText.safeParse({
    type: "dealer.text",
    source: "telnyx",
    externalId: id.toLowerCase(),
    to,
    from,
    text,
    media,
    // Telnyx's own word that the text was one of its opt-out keywords ("Advanced opt-in/out":
    // `autoresponse_type`, "STOP" for an opt-out). Its AI opt-out detection is not said to set it.
    providerStop: payload.autoresponse_type === "STOP",
  });
  return event.success ? { kind: "text", event: event.data } : undefined;
}

/**
 * What became of one of our texts, only once it is final: delivered, or failed (delivery_failed,
 * sending_failed). `sent` and `delivery_unconfirmed` say nothing final and are ignored. Telnyx's
 * code for a failure is kept as digits only.
 */
function readStatus(payload: Record<string, unknown>): DealerTextDelivery | undefined {
  const id = payload.id;
  if (typeof id !== "string" || !UUID.test(id)) {
    return undefined;
  }
  if (payload.direction !== "outbound") {
    return { kind: "ignored" };
  }
  const recipients = Array.isArray(payload.to) ? payload.to : [];
  const first: unknown = recipients[0];
  const status = isRecord(first) && typeof first.status === "string" ? first.status : undefined;
  if (recipients.length !== 1 || status === undefined) {
    return { kind: "ignored" };
  }
  if (status === "delivered") {
    return {
      kind: "status",
      providerRef: id.toLowerCase(),
      delivery: "delivered",
      failureCode: null,
    };
  }
  if (status === "delivery_failed" || status === "sending_failed") {
    const errors = Array.isArray(payload.errors) ? payload.errors : [];
    const firstError: unknown = errors[0];
    const code = isRecord(firstError) ? telnyxCode(firstError.code) : undefined;
    return {
      kind: "status",
      providerRef: id.toLowerCase(),
      delivery: "failed",
      failureCode: code === undefined ? null : String(code),
    };
  }
  return { kind: "ignored" };
}
