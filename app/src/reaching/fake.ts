// The stand-in texting provider for dealers, for tests and the demo (DEALER_TEXT=stand-in): it
// sends nothing, records each text in memory, and answers as Telnyx's adapter does. Production
// refuses it (checkReachingSettings in src/config.ts). Beside it, what tests need to sign a
// delivery as Telnyx would, with an Ed25519 key of their own.

import { type KeyObject, randomUUID, sign } from "node:crypto";
import { DefiniteFailure } from "../channels/types.js";
import { type DealerTextProvider, DealerTextStopped, type OutgoingDealerText } from "./provider.js";

/** How the stand-in answers the next sends. */
export type StandInTextMode = "send" | "refuse" | "refuse_account" | "stop" | "unknown";

export interface StandInSent {
  text: OutgoingDealerText;
  providerRef: string;
}

/**
 * Sends nothing. Like Telnyx's Idempotency-Key, a key it took before answers the same id again
 * and records nothing new, and the same key with other words is refused; only a text it took is
 * remembered by its key (Telnyx keeps "only successful `2xx` responses").
 */
export class StandInDealerTexts implements DealerTextProvider {
  readonly name = "stand-in" as const;
  readonly sent: StandInSent[] = [];
  /** Every call to send, whatever came of it. */
  attempts = 0;
  /** How the next sends are answered. */
  mode: StandInTextMode = "send";
  /** Numbers the stand-in refuses as Telnyx refuses a number that sent STOP. */
  readonly stopped = new Set<string>();
  private readonly byKey = new Map<string, { fingerprint: string; providerRef: string }>();

  async send(text: OutgoingDealerText): Promise<{ providerRef: string }> {
    this.attempts += 1;
    const fingerprint = JSON.stringify([text.from, text.to, text.text]);
    const earlier = this.byKey.get(text.idempotencyKey);
    if (earlier !== undefined) {
      if (earlier.fingerprint !== fingerprint) {
        throw new DefiniteFailure("the stand-in refused the text: its key was used for another", {
          failureCode: "provider_refused",
        });
      }
      return { providerRef: earlier.providerRef };
    }
    if (this.mode === "stop" || this.stopped.has(text.to)) {
      throw new DealerTextStopped("the stand-in refused the text: the number sent STOP");
    }
    if (this.mode === "refuse") {
      throw new DefiniteFailure("the stand-in refused the text", {
        failureCode: "provider_refused",
      });
    }
    if (this.mode === "refuse_account") {
      throw new DefiniteFailure("the stand-in refused the text: messaging is off for the account", {
        failureCode: "provider_refused",
        accountRefused: true,
      });
    }
    if (this.mode === "unknown") {
      throw new Error("the stand-in did not answer, so it is not known whether the text went out");
    }
    const providerRef = randomUUID();
    this.byKey.set(text.idempotencyKey, { fingerprint, providerRef });
    this.sent.push({ text: { ...text }, providerRef });
    return { providerRef };
  }
}

/** The 32 raw bytes of an Ed25519 public key in base64, the form TELNYX_PUBLIC_KEY takes. */
export function rawPublicKeyBase64(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: "jwk" });
  if (typeof jwk.x !== "string") {
    throw new Error("not an Ed25519 public key");
  }
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

/** The headers Telnyx would send with `rawBody`, signed with `privateKey` at `timestamp`. */
export function signTelnyxDelivery(
  privateKey: KeyObject,
  rawBody: string,
  timestamp: number,
): Headers {
  const signature = sign(null, Buffer.from(`${timestamp}|${rawBody}`, "utf8"), privateKey);
  return new Headers({
    "content-type": "application/json",
    "telnyx-signature-ed25519": signature.toString("base64"),
    "telnyx-timestamp": String(timestamp),
  });
}

/** A delivery in Telnyx's envelope ("Receiving webhooks"), as its raw body. */
export function telnyxEnvelope(eventType: string, payload: Record<string, unknown>): string {
  return JSON.stringify({
    data: {
      event_type: eventType,
      id: randomUUID(),
      occurred_at: "2026-12-08T12:00:00.000+00:00",
      record_type: "event",
      payload,
    },
    meta: { attempt: 1, delivered_to: "https://example.invalid/webhooks/dealer-text" },
  });
}

/** A dealer's text as Telnyx's message.received carries it ("Receive a message"). */
export function telnyxReceived(input: {
  id?: string;
  from: string;
  to: string;
  text: string;
  media?: number;
  autoresponseType?: string;
}): string {
  return telnyxEnvelope("message.received", {
    id: input.id ?? randomUUID(),
    record_type: "message",
    direction: "inbound",
    type: (input.media ?? 0) > 0 ? "MMS" : "SMS",
    from: { phone_number: input.from, carrier: "Example Wireless", line_type: "long_code" },
    to: [{ phone_number: input.to, status: "webhook_delivered" }],
    text: input.text,
    media: Array.from({ length: input.media ?? 0 }, (_, i) => ({
      url: `https://media.example.invalid/${i}.jpg`,
      content_type: "image/jpeg",
      sha256: "0".repeat(64),
      size: 1000,
    })),
    encoding: "GSM-7",
    parts: 1,
    ...(input.autoresponseType ? { autoresponse_type: input.autoresponseType } : {}),
  });
}

/** What became of one of our texts, as message.sent or message.finalized carries it. */
export function telnyxStatus(input: {
  id: string;
  eventType?: "message.sent" | "message.finalized";
  status: string;
  to: string;
  from: string;
  errorCode?: string;
}): string {
  return telnyxEnvelope(input.eventType ?? "message.finalized", {
    id: input.id,
    record_type: "message",
    direction: "outbound",
    type: "SMS",
    from: { phone_number: input.from },
    to: [{ phone_number: input.to, status: input.status }],
    errors: input.errorCode
      ? [{ code: input.errorCode, title: "Example failure", detail: "made up for a test" }]
      : [],
  });
}
