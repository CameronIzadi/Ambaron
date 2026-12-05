/**
 * The check of an Amazon SNS message, by AWS's documented scheme ("Verifying the signatures of
 * Amazon SNS messages" and its page for HTTP query-based requests, read on 2026-11-29). SES
 * publishes received mail, bounces and complaints to SNS, which posts them to our webhook.
 *
 * NEVER RUN AGAINST SNS. Its tests sign their own messages with a certificate of their own and
 * pass their own fetch: no message signed by SNS and no certificate SNS serves has been checked.
 *
 * The one difference from the other webhooks: SNS signs a canonical string made of some of the
 * message's own fields, not the raw HTTP body. So the body is parsed as JSON before the signature
 * can be checked. Only the fields the signature covers, the signature, its version and the
 * certificate's address are read, and nothing is logged or stored until the check has passed.
 *
 * AWS's own maintained verifier (sns-validator) was not used: it fetches the certificate with
 * Node's https module and takes no fetch of ours, so its tests would reach the network. This is
 * the documented scheme built on the platform's own crypto (createVerify), with the certificate
 * fetched through the fetch we are given.
 *
 * What the pages say and what is done here:
 * - The string to sign is each covered field's name, a newline, its value and a newline, in
 *   byte order of the names: for a Notification Message, MessageId, Subject (only when present),
 *   Timestamp, TopicArn, Type; for a SubscriptionConfirmation or UnsubscribeConfirmation
 *   Message, MessageId, SubscribeURL, Timestamp, Token, TopicArn, Type.
 * - SignatureVersion 1 is SHA1 and 2 is SHA256, over RSA. Only 2 is accepted, for every type of
 *   message. A topic signs with version 1 unless its SignatureVersion attribute is set to 2
 *   ("Configuring the signature version on Amazon SNS topics", read on 2026-12-05), which
 *   docs/deploy.md has done for each topic before it is subscribed; SHA1 is not taken at all.
 * - The certificate must be fetched over https from SNS, and a message with an unexpected
 *   TopicArn rejected. The address is taken only when it is https, on sns.<region>.amazonaws.com
 *   for our region, with no port, credentials, query or fragment, and a path ending in .pem.
 * - "Confirm that the certificate's chain of trust is valid": not done here. The certificate
 *   SNS serves is the leaf alone, and Node holds no intermediate to check it against. It is
 *   trusted because it came over TLS from the SNS host of our region and is inside its dates;
 *   a forgery would need control of the response of that exact SNS origin and the private key
 *   of the certificate it serves. The stand-in's certificate is refused by its fingerprint.
 *   Recorded as a known limit (docs/dealers.md).
 * - Retries: "The total policy retry time for an HTTP/S endpoint cannot be greater than 3,600
 *   seconds", and SNS retries only after a 5xx or a 429 (the page on message delivery retries).
 *   A retry keeps the message's Timestamp, so a message is taken for an hour and five minutes
 *   after it, the five for SNS's first try and our clocks, and up to five minutes ahead.
 */

import { createVerify, X509Certificate } from "node:crypto";
import { STAND_IN_CERT_PEM } from "./stand-in-authority.js";

/** The largest body read at all. SNS's own limit on a message is 256 KB. */
export const SNS_MAX_BODY_BYTES = 1024 * 1024;
/** How long after its Timestamp a message is taken: SNS's hour of retries and five minutes. */
export const SNS_MAX_AGE_MS = 65 * 60_000;
/** How far ahead of our clock a Timestamp may be. */
const SNS_MAX_AHEAD_MS = 5 * 60_000;
/** How long a fetched certificate is kept, by its address. */
const CERT_KEPT_MS = 60 * 60_000;
/** The most certificates kept at once. SNS rotates its certificate rarely. */
const CERTS_KEPT_MAX = 8;
/** The largest certificate read. One is about two kilobytes. */
const CERT_MAX_BYTES = 16 * 1024;
/** How long one request to SNS may take. */
const TIMEOUT_MS = 10_000;

export type SnsType = "Notification" | "SubscriptionConfirmation" | "UnsubscribeConfirmation";

/** A message whose signature, topic and time have been checked. Only the covered fields. */
export type SnsMessage =
  | {
      type: "Notification";
      messageId: string;
      topicArn: string;
      timestamp: string;
      message: string;
    }
  | {
      type: "SubscriptionConfirmation" | "UnsubscribeConfirmation";
      messageId: string;
      topicArn: string;
      timestamp: string;
      subscribeUrl: string;
    };

export type SnsCheck = { ok: true; message: SnsMessage } | { ok: false; reason: string };

export interface SnsVerifierOptions {
  /** SES's and the topics' region, whose SNS host alone may serve a certificate. */
  region: string;
  /** The topics a message may come from. Any other is refused. */
  topics: readonly string[];
  /** What the certificate and a confirmation are fetched with. Tests pass their own. */
  fetch?: typeof fetch;
  now?: () => Date;
  /**
   * True only for the stand-in's own wiring (src/app.ts): then the stand-in's certificate
   * (stand-in-authority.ts) may check a signature. Left out, as for SES, it is refused.
   */
  acceptStandIn?: boolean;
  /** How long one request to SNS may take. Ten seconds unless a test sets it shorter. */
  timeoutMs?: number;
}

/** The stand-in's certificate's SHA-256 fingerprint, by which every other verifier refuses it. */
const STAND_IN_FINGERPRINT = new X509Certificate(STAND_IN_CERT_PEM).fingerprint256;

/** The fields of a message, by name, that the signature covers for each type, in byte order. */
const SIGNED_FIELDS: Readonly<Record<SnsType, readonly string[]>> = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
  UnsubscribeConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
};

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The form of each covered field but Message, which may hold anything. MessageId is a UUID, as
 * SNS gives one; the TopicArn an SNS topic's ARN; the Timestamp an ISO time in UTC; the Subject
 * held to SNS's Publish reference ("must be ASCII text that begins with a letter, number, or
 * punctuation mark; must not include line breaks or control characters; and must be less than
 * 100 characters long"); a SubscribeURL and a Token visible ASCII with no space.
 */
const FIELD_FORMS: Readonly<Record<string, RegExp>> = {
  MessageId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  TopicArn: /^arn:aws:sns:[a-z]{2}(?:-[a-z]+)+-[1-9]:[0-9]{12}:[A-Za-z0-9_-]{1,256}$/,
  Timestamp: /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$/,
  Type: /^(Notification|SubscriptionConfirmation|UnsubscribeConfirmation)$/,
  Subject: /^[!-~][ -~]{0,98}$/,
  SubscribeURL: /^[!-~]{1,2048}$/,
  Token: /^[!-~]{1,2048}$/,
};
const ISO_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether an address is https on this SNS host and nothing else: no port, no credentials. */
function onSnsHost(url: URL, region: string): boolean {
  return (
    url.protocol === "https:" &&
    url.hostname === `sns.${region}.amazonaws.com` &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

export class SnsVerifier {
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly certs = new Map<string, { key: X509Certificate; until: number }>();
  private readonly fetching = new Map<string, Promise<X509Certificate | undefined>>();

  constructor(private readonly options: SnsVerifierOptions) {
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Checks one delivery, given as the bytes that arrived. Never throws. A refusal's reason is
   * our own fixed words, and holds nothing of the body.
   */
  async check(body: Uint8Array): Promise<SnsCheck> {
    try {
      return await this.checkBody(body);
    } catch {
      return { ok: false, reason: "the message could not be checked" };
    }
  }

  private async checkBody(body: Uint8Array): Promise<SnsCheck> {
    const refuse = (reason: string): SnsCheck => ({ ok: false, reason });
    if (body.byteLength > SNS_MAX_BODY_BYTES) {
      return refuse("the body is too large");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(body).toString("utf8"));
    } catch {
      return refuse("the body is not JSON");
    }
    if (!isRecord(parsed)) {
      return refuse("the body is not a JSON object");
    }
    // From here only the fields named below are read: the covered ones, the signature, its
    // version and the certificate's address.
    const type = parsed.Type;
    if (
      type !== "Notification" &&
      type !== "SubscriptionConfirmation" &&
      type !== "UnsubscribeConfirmation"
    ) {
      return refuse("the message is of no type SNS signs");
    }
    const fields = SIGNED_FIELDS[type];
    const values = new Map<string, string>();
    for (const name of fields) {
      const value = parsed[name];
      if (value === undefined && name === "Subject") {
        continue;
      }
      if (typeof value !== "string") {
        return refuse("a field the signature covers is missing or not text");
      }
      values.set(name, value);
    }
    // Each field but Message in its own form before the string to sign is built. A line break
    // in one would let a field and the next field's name be read as one value with the same
    // bytes: a signed Subject absorbed into MessageId, say.
    for (const [name, value] of values) {
      const form = FIELD_FORMS[name];
      if (form && !form.test(value)) {
        return refuse("a field the signature covers is not in its form");
      }
    }
    const version = parsed.SignatureVersion;
    const signature = parsed.Signature;
    const certAddress = parsed.SigningCertURL;
    if (version !== "2") {
      return refuse("the signature's version is not 2");
    }
    if (typeof signature !== "string" || signature.length > 4096 || !BASE64.test(signature)) {
      return refuse("the signature is not base64");
    }
    if (typeof certAddress !== "string" || certAddress.length > 500) {
      return refuse("the certificate's address is missing");
    }
    let certUrl: URL;
    try {
      certUrl = new URL(certAddress);
    } catch {
      return refuse("the certificate's address is not an address");
    }
    if (
      // Written as the parser writes it, so that a path with dot segments or escapes is not
      // read one way here and another way by the fetch.
      certUrl.href !== certAddress ||
      !onSnsHost(certUrl, this.options.region) ||
      certUrl.search !== "" ||
      certUrl.hash !== "" ||
      !/^\/[A-Za-z0-9._-]{1,200}\.pem$/.test(certUrl.pathname)
    ) {
      // Refused before any request is made: nothing is fetched from an address SNS does not own.
      return refuse("the certificate's address is not on the SNS host of our region");
    }
    const topicArn = values.get("TopicArn") ?? "";
    if (!this.options.topics.includes(topicArn)) {
      return refuse("the message is from a topic that is not ours");
    }
    const timestamp = values.get("Timestamp") ?? "";
    const at = ISO_TIME.test(timestamp) ? Date.parse(timestamp) : Number.NaN;
    const now = this.now().getTime();
    if (!(now - at <= SNS_MAX_AGE_MS && at - now <= SNS_MAX_AHEAD_MS)) {
      return refuse("the message's time is too far from now");
    }
    const cert = await this.certificate(certUrl.href);
    if (!cert) {
      return refuse("the signing certificate could not be had");
    }
    const signed = fields
      .filter((name) => values.has(name))
      .map((name) => `${name}\n${values.get(name)}\n`)
      .join("");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(signed, "utf8");
    if (!verifier.verify(cert.publicKey, Buffer.from(signature, "base64"))) {
      return refuse("the signature does not match");
    }
    const messageId = values.get("MessageId") ?? "";
    if (type === "Notification") {
      return {
        ok: true,
        message: { type, messageId, topicArn, timestamp, message: values.get("Message") ?? "" },
      };
    }
    return {
      ok: true,
      message: {
        type,
        messageId,
        topicArn,
        timestamp,
        subscribeUrl: values.get("SubscribeURL") ?? "",
      },
    };
  }

  /**
   * Confirms a subscription whose message has passed the check: one GET of its SubscribeURL, only
   * when that is https on the same SNS host. Never throws. "confirmed" when SNS answered 200;
   * "refused" when the address failed the check (no request is made) or SNS refused it with a
   * 4xx other than 429, which a second try would not change; "retry" when the GET timed out,
   * failed on the way, or got a 5xx or a 429, so that the route answers with an error and SNS
   * sends the confirmation again.
   */
  async confirm(message: SnsMessage): Promise<"confirmed" | "refused" | "retry"> {
    if (message.type !== "SubscriptionConfirmation") {
      return "refused";
    }
    let url: URL;
    try {
      url = new URL(message.subscribeUrl);
    } catch {
      return "refused";
    }
    if (!onSnsHost(url, this.options.region) || url.hash !== "") {
      return "refused";
    }
    try {
      const response = await this.fetch(url.href, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.status === 200) {
        return "confirmed";
      }
      return response.status >= 500 || response.status === 429 ? "retry" : "refused";
    } catch {
      return "retry";
    }
  }

  /** The certificate at an address already checked, from the cache or one GET, or undefined. */
  private async certificate(address: string): Promise<X509Certificate | undefined> {
    const now = this.now().getTime();
    const kept = this.certs.get(address);
    if (kept && kept.until > now) {
      return this.usable(kept.key, now) ? kept.key : undefined;
    }
    // Two deliveries that miss the cache at once share one request.
    const pending = this.fetching.get(address);
    if (pending) {
      const cert = await pending;
      return cert && this.usable(cert, now) ? cert : undefined;
    }
    const fetched = this.fetchCertificate(address).finally(() => {
      this.fetching.delete(address);
    });
    this.fetching.set(address, fetched);
    const cert = await fetched;
    if (!cert || !this.usable(cert, now)) {
      return undefined;
    }
    if (this.certs.size >= CERTS_KEPT_MAX) {
      this.certs.clear();
    }
    this.certs.set(address, { key: cert, until: now + CERT_KEPT_MS });
    return cert;
  }

  /** One GET of a certificate, read no further than CERT_MAX_BYTES. Never throws. */
  private async fetchCertificate(address: string): Promise<X509Certificate | undefined> {
    try {
      const response = await this.fetch(address, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS),
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        return undefined;
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > CERT_MAX_BYTES) {
          await reader.cancel();
          return undefined;
        }
        chunks.push(value);
      }
      return new X509Certificate(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return undefined;
    }
  }

  /**
   * Whether a certificate may check a signature: inside its dates, and not the stand-in's own
   * unless this verifier is the stand-in's. The stand-in's key is in this repository, so its
   * certificate is refused by its fingerprint whatever address serves it.
   */
  private usable(cert: X509Certificate, now: number): boolean {
    if (cert.fingerprint256 === STAND_IN_FINGERPRINT && this.options.acceptStandIn !== true) {
      return false;
    }
    return this.inDate(cert, now);
  }

  private inDate(cert: X509Certificate, now: number): boolean {
    return Date.parse(cert.validFrom) <= now && now <= Date.parse(cert.validTo);
  }
}
