/**
 * Amazon SES for the dealer channel (docs/dealers.md), called over plain HTTPS: SES's v2 API to
 * send, and S3 to read a message SES received.
 *
 * NEVER RUN AGAINST AMAZON SES, S3 OR SNS. Nothing in this file has met a live service: no
 * account, identity, bucket or topic was used. Its tests pass their own fetch. Each call, as it
 * was written:
 *
 * - `send`: one `POST /v2/email/outbound-emails` (SendEmail) to email.<region>.amazonaws.com,
 *   signed with AWS Signature Version 4 for the service "ses", with Simple content (a subject, a
 *   plain-text body and the custom headers In-Reply-To, References, and the one-click
 *   unsubscribe pair List-Unsubscribe and List-Unsubscribe-Post), never retried.
 * - The Message-ID an email went out under is worked out from the id SendEmail returns
 *   (`sentMessageId`, below). That mapping has never met the live service and is not stated on
 *   any AWS page that was read.
 * - `fetchAttachment` and the inbound reader (src/dealers/ses-inbound.ts): one signed
 *   `GET /<object key>` on <bucket>.s3.<region>.amazonaws.com for the raw message the receipt
 *   rule stored, for the service "s3".
 *
 * What was read, on 2026-11-29: the SESv2 API reference for SendEmail (request, response and its
 * eight errors), the common error types of the SESv2 API reference, the MessageHeader type (a
 * header value of at most 995 printable ASCII characters, name and value together at most 996),
 * and the developer guide's "Amazon SES header fields" (SES replaces a Message-ID it is given,
 * and with Simple content refuses custom BCC, CC, Content-Disposition, Content-Type, Date, From,
 * Message-ID, MIME-Version, Reply-To, Return-Path, Subject and To; In-Reply-To and References
 * are not among them, so the Simple form carries both and no raw MIME is built here).
 */

import { AwsV4Signer } from "aws4fetch";
import type { ParsedMail } from "mailparser";
import { DefiniteFailure } from "../channels/types.js";
import { parseRawMessage, withMailSlot } from "./mime.js";
import {
  ATTACHMENT_MAX_BYTES,
  type DealerEmailAdapter,
  DealerEmailError,
  type EmailSendResult,
  emailFault,
  type FetchedAttachment,
  type OutboundEmail,
} from "./types.js";

/** How long one request to SES or S3 may take. */
const TIMEOUT_MS = 10_000;
/**
 * The largest stored message read from S3. SES stores up to 40 MB with its S3 action; a dealer's
 * reply with a scanned contract is far less, and the whole of what is read is held in memory.
 */
export const RAW_MESSAGE_MAX_BYTES = 25 * 1024 * 1024;
/** SES's limit on a custom header's name and value together (the MessageHeader type). */
const HEADER_MAX = 996;

/** An id SES returns for a send: letters, digits and hyphens. Nothing else is stored as one. */
const SENT_ID = /^[A-Za-z0-9-]{10,100}$/;
/** An id SES gives a message it received, which is also its S3 object key: letters and digits. */
export const RECEIVED_ID = /^[A-Za-z0-9]{8,100}$/;
/** Our reference for one attachment of a received message: SES's id for it and a number. */
const ATTACHMENT_REF = /^ses:([A-Za-z0-9]{8,100}):([1-9][0-9]{0,2})$/;

/**
 * Our own numbers for the error types SES names in a refusal, with the HTTP status SES gives
 * each, read from the API reference on 2026-11-29. Each of these is taken as a definite refusal:
 * the page describes a request SES turned down (its input, its content, the sender's identity,
 * the account's standing, the credentials, a resource that does not exist), so nothing was
 * accepted and nothing went out.
 *
 * `account` marks a refusal of the whole account rather than of one address or one request, which
 * only the owner can fix (dealer_mail_refused in src/owner/faults.ts): the MAIL FROM domain not
 * verified; the account suspended; sending paused (SendingPausedException: SESv2's SendEmail names
 * no error of its own for a paused configuration set, read 2026-12-05); a
 * limit of the account (the daily quota, the sandbox's limits); the message rejected, which with
 * code's own checked plain text (emailFault runs first) is the sending identity not verified or
 * the sandbox's rule on recipients; a resource that does not exist (the configuration set every
 * send names); and every refusal of the credentials or the account's permissions. A malformed or
 * invalid request, an unknown operation and a body too large are one request's, not the
 * account's. Read from the same pages as the list; none of it has met the live service.
 */
const REFUSALS: Readonly<Record<string, { status: number; code: number; account: boolean }>> = {
  BadRequestException: { status: 400, code: 1, account: false },
  MessageRejected: { status: 400, code: 2, account: true },
  MailFromDomainNotVerifiedException: { status: 400, code: 3, account: true },
  AccountSuspendedException: { status: 400, code: 4, account: true },
  SendingPausedException: { status: 400, code: 5, account: true },
  LimitExceededException: { status: 400, code: 6, account: true },
  ValidationError: { status: 400, code: 7, account: false },
  MalformedHttpRequestException: { status: 400, code: 8, account: false },
  NotFoundException: { status: 404, code: 9, account: true },
  UnknownOperationException: { status: 404, code: 10, account: false },
  NotAuthorized: { status: 401, code: 11, account: true },
  AccessDeniedException: { status: 403, code: 12, account: true },
  ExpiredTokenException: { status: 403, code: 13, account: true },
  IncompleteSignature: { status: 403, code: 14, account: true },
  UnrecognizedClientException: { status: 403, code: 15, account: true },
  OptInRequired: { status: 403, code: 16, account: true },
  RequestEntityTooLargeException: { status: 413, code: 17, account: false },
};

/**
 * Error types that are left unknown on purpose, with our numbers so an error can still say which
 * it was. A throttle (TooManyRequestsException, 429, and ThrottlingException, 400): neither page
 * says in words that nothing was accepted. An aborted or timed-out request (RequestAbortedException,
 * RequestTimeoutException): the request may have been taken. A 5xx: a failure part-way.
 */
const UNKNOWN_TYPES: Readonly<Record<string, number>> = {
  TooManyRequestsException: 20,
  ThrottlingException: 21,
  RequestAbortedException: 22,
  RequestTimeoutException: 23,
  InternalFailure: 24,
  ServiceUnavailable: 25,
};

/**
 * The Message-ID an email SES took goes out under, from the id SendEmail returned. SES replaces
 * any Message-ID it is given with its own ("Amazon SES header fields"), and no AWS page read on
 * 2026-11-29 says how its own is formed. What is written here comes from reports outside AWS's
 * documentation: an SMTP answer quoted in a public issue tracker,
 * "<...-000000@eu-west-1.amazonses.com>" (Jenkins, JENKINS-30854), and a common account, from
 * memory, that us-east-1 uses "email.amazonses.com". So: the returned id at
 * "email.amazonses.com" in us-east-1, and at "<region>.amazonses.com" elsewhere. NOT CONFIRMED
 * against the live service: the first live send must compare this with the Message-ID header of
 * the email as a dealer receives it.
 */
export function sentMessageId(sesId: string, region: string): string {
  const host = region === "us-east-1" ? "email.amazonses.com" : `${region}.amazonses.com`;
  return `<${sesId}@${host}>`;
}

/** Where a stored message is read from: S3 for SES, memory for the stand-in. */
export interface RawMailStore {
  /**
   * The stored message's bytes, refusing one larger than RAW_MESSAGE_MAX_BYTES with a
   * DealerEmailError before more than that is read. A missing one is a DealerEmailError too.
   */
  get(key: string): Promise<Uint8Array>;
}

export interface SesOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The display name beside the thread's address (DEALER_EMAIL_FROM_NAME). */
  fromName: string;
  /** The configuration set every send names, whose event destination reports bounces and complaints. */
  configurationSet?: string | undefined;
  /** The bucket the receipt rule stores inbound mail in. */
  inboundBucket: string;
  /** How long one request may take. Ten seconds unless a test sets it shorter. */
  timeoutMs?: number;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

/** One signed request through the given fetch, with the time limit, in fixed words on failure. */
async function signedRequest(
  options: SesOptions,
  service: "ses" | "s3",
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
): Promise<Response> {
  const signed = await new AwsV4Signer({
    url,
    method: init.method,
    headers: init.headers ?? {},
    body: init.body ?? null,
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    service,
    region: options.region,
  }).sign();
  const send = options.fetch ?? ((input, given) => globalThis.fetch(input, given));
  return send(signed.url.toString(), {
    method: signed.method,
    headers: signed.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
  });
}

/** The error type SES named: its x-amzn-ErrorType header's first part, or the body's __type. */
/** The fields of an answer that name an error. A success names none of them. */
const ERROR_FIELDS = ["__type", "Error", "error", "code", "Code", "message"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What SES's answer says, read so that only a readable and consistent answer is definite either
 * way: a 200 whose body is an object naming a message id in SES's form and no error; or a
 * refusal whose status is the one its type is documented with, whose type is a string on the
 * allowlist (the x-amzn-ErrorType header's, or the body's __type, and the two agreeing when both
 * are there), and whose body is a readable object that names no message id. Anything else is
 * unknown. It reads only strings and never coerces a value, so nothing here can throw.
 */
function readAnswer(
  status: number,
  errorHeader: string | null,
  body: unknown,
):
  | { kind: "sent"; id: string }
  | { kind: "refused"; code: number; account: boolean }
  | { kind: "unknown"; code?: number } {
  const namesError = isRecord(body) && ERROR_FIELDS.some((field) => Object.hasOwn(body, field));
  if (status === 200) {
    const id = isRecord(body) ? body.MessageId : undefined;
    return typeof id === "string" && SENT_ID.test(id) && !namesError
      ? { kind: "sent", id }
      : { kind: "unknown" };
  }
  const fromHeader = errorHeader === null ? undefined : errorHeader.split(":")[0]?.trim();
  const bodyType = isRecord(body) ? body.__type : undefined;
  if (bodyType !== undefined && typeof bodyType !== "string") {
    return { kind: "unknown" };
  }
  const fromBody = bodyType?.split("#").at(-1);
  if (fromHeader && fromBody && fromHeader !== fromBody) {
    return { kind: "unknown" };
  }
  const type = fromHeader || fromBody;
  if (!type || !/^[A-Za-z]{1,80}$/.test(type)) {
    return { kind: "unknown" };
  }
  const refusal = Object.hasOwn(REFUSALS, type) ? REFUSALS[type] : undefined;
  if (refusal && refusal.status === status && isRecord(body) && !Object.hasOwn(body, "MessageId")) {
    return { kind: "refused", code: refusal.code, account: refusal.account };
  }
  const known = Object.hasOwn(UNKNOWN_TYPES, type) ? UNKNOWN_TYPES[type] : undefined;
  return known !== undefined ? { kind: "unknown", code: known } : { kind: "unknown" };
}

/**
 * The References header's value: the first id of the thread and as many of the latest as fit
 * SES's limit on a header, oldest first. RFC 5322 suggests keeping the first when a list is cut,
 * so a dealer's mail system can still find where the thread began.
 */
function referencesValue(references: readonly string[]): string | undefined {
  if (references.length === 0) {
    return undefined;
  }
  const room = HEADER_MAX - "References".length;
  const [first, ...rest] = references as [string, ...string[]];
  const kept: string[] = [];
  let length = first.length;
  for (const id of [...rest].reverse()) {
    if (length + 1 + id.length > room) {
      break;
    }
    kept.unshift(id);
    length += 1 + id.length;
  }
  return length <= room ? [first, ...kept].join(" ") : undefined;
}

/**
 * The one-click unsubscribe headers of RFC 8058 for the dealership's stop link: List-Unsubscribe
 * with the one https address in angle brackets, and List-Unsubscribe-Post with its one fixed
 * value. No mailto. None for a link that is not https, which the RFC does not allow (only a
 * development server's base address is http). SES's header fields page lists both among the
 * fields Simple content may carry (read 2026-12-05). Whether SES's DKIM signature covers them is
 * not known until a live send (docs/deploy.md, "Live checks").
 */
export function oneClickHeaders(url: string | undefined): { Name: string; Value: string }[] {
  // Decided on the parsed address's scheme, which the parser writes in lower case.
  if (url === undefined || !URL.canParse(url) || new URL(url).protocol !== "https:") {
    return [];
  }
  return [
    { Name: "List-Unsubscribe", Value: `<${url}>` },
    { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
  ];
}

export class SesDealerEmail implements DealerEmailAdapter {
  readonly name = "ses";
  /** SendEmail documents no idempotency key: a send whose outcome is unknown is never tried again. */
  readonly idempotent = false;
  private readonly store: RawMailStore;

  constructor(private readonly options: SesOptions) {
    this.store = new S3MailStore(options);
  }

  /**
   * One SendEmail request. emailFault first, and a fault is a DefiniteFailure, since nothing
   * was offered to SES. A DefiniteFailure afterwards means SES named a refusal of REFUSALS with
   * its own status; any other outcome is unknown and thrown as a plain error. The key is not
   * sent: SES has no field for one.
   */
  async send(email: OutboundEmail, _idempotencyKey: string): Promise<EmailSendResult> {
    const fault = emailFault(email);
    if (fault) {
      throw new DefiniteFailure(`the email was not sent to SES: ${fault}`, {
        failureCode: "email_fault",
      });
    }
    const references = referencesValue(email.references ?? []);
    const headers = [
      ...(email.inReplyTo ? [{ Name: "In-Reply-To", Value: email.inReplyTo }] : []),
      ...(references ? [{ Name: "References", Value: references }] : []),
      ...oneClickHeaders(email.unsubscribeUrl),
    ];
    const body = JSON.stringify({
      // The display name is quoted, so a full stop or an apostrophe in it needs nothing more;
      // the setting allows no quote, backslash or angle bracket.
      FromEmailAddress: `"${this.options.fromName}" <${email.from}>`,
      Destination: { ToAddresses: [email.to] },
      Content: {
        Simple: {
          Subject: { Data: email.subject, Charset: "UTF-8" },
          // Plain text only: no HTML part is ever sent.
          Body: { Text: { Data: email.text, Charset: "UTF-8" } },
          ...(headers.length > 0 ? { Headers: headers } : {}),
        },
      },
      ...(this.options.configurationSet
        ? { ConfigurationSetName: this.options.configurationSet }
        : {}),
    });
    let response: Response;
    let text: string;
    try {
      response = await signedRequest(
        this.options,
        "ses",
        `https://email.${this.options.region}.amazonaws.com/v2/email/outbound-emails`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body },
      );
      text = await response.text();
    } catch {
      // The runtime's words can quote the address or the reason, so none of them is kept. The
      // request may have reached SES all the same.
      throw new Error(
        "SES could not be reached or did not answer in time, so it is not known whether the email went out",
      );
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }
    const read = readAnswer(response.status, response.headers.get("x-amzn-errortype"), answer);
    if (read.kind === "sent") {
      return { providerRef: read.id, messageId: sentMessageId(read.id, this.options.region) };
    }
    if (read.kind === "refused") {
      // Every refusal SES names here is of our account, our domain or our request: an address
      // SES suppresses is taken and bounces later, which is the dealer's side (docs/dealers.md).
      // So every one is provider_refused, which the refund for a failure of ours counts by; the
      // account's own are marked beside it, for the owner.
      throw new DefiniteFailure(
        `SES refused the email and nothing went out: HTTP ${response.status}, code ${read.code}`,
        { failureCode: "provider_refused", accountRefused: read.account },
      );
    }
    if (response.status === 200) {
      throw new Error(
        "SES answered HTTP 200 without a message id in its form, or with an error beside one, so the email probably went out and cannot be matched",
      );
    }
    throw new Error(
      `HTTP ${response.status} is not a clear refusal by SES, so it is not known whether the email went out${
        read.code !== undefined ? ` (code ${read.code})` : ""
      }`,
    );
  }

  /**
   * One attachment of a received message, by the reference the inbound reader wrote: the stored
   * message is read from S3 (refused past RAW_MESSAGE_MAX_BYTES before its body is read), parsed
   * with the same library and in the same way as the reader, and that attachment returned.
   */
  async fetchAttachment(
    ref: string,
    maxBytes: number = ATTACHMENT_MAX_BYTES,
  ): Promise<FetchedAttachment> {
    return attachmentFrom(this.store, ref, maxBytes);
  }
}

/** Our reference for the nth attachment (from 1) of the received message with this SES id. */
export function attachmentRef(sesId: string, position: number): string {
  return `ses:${sesId}:${position}`;
}

/** fetchAttachment's work, for any store: SES's S3 or the stand-in's memory. */
export async function attachmentFrom(
  store: RawMailStore,
  ref: string,
  maxBytes: number,
): Promise<FetchedAttachment> {
  const match = ATTACHMENT_REF.exec(ref);
  if (!match) {
    throw new DealerEmailError("the attachment's reference is not one this code writes", {
      status: 400,
    });
  }
  const [, sesId, position] = match as unknown as [string, string, string];
  // Fetched and parsed in one of the few slots there are, so memory has a bound.
  const parsed: ParsedMail = await withMailSlot(async () => {
    const raw = await store.get(sesId);
    try {
      return await parseRawMessage(raw);
    } catch {
      throw new DealerEmailError("the stored message could not be read", { status: 422 });
    }
  });
  const attachment = parsed.attachments[Number(position) - 1];
  if (!attachment) {
    throw new DealerEmailError("the stored message has no attachment by that reference", {
      status: 404,
    });
  }
  if (attachment.content.byteLength > maxBytes) {
    throw new DealerEmailError("the attachment is larger than the most that is read", {
      status: 413,
    });
  }
  return {
    bytes: new Uint8Array(attachment.content),
    contentType: attachment.contentType,
  };
}

/** The raw messages the receipt rule stored in S3, read one signed GET at a time. */
export class S3MailStore implements RawMailStore {
  constructor(private readonly options: SesOptions) {}

  async get(key: string): Promise<Uint8Array> {
    // The key is SES's own id for the message, which is all letters and digits, so it needs no
    // escaping in the path and can name nothing but an object of the bucket.
    if (!RECEIVED_ID.test(key)) {
      throw new DealerEmailError("the stored message's key is not SES's form", { status: 400 });
    }
    let response: Response;
    try {
      response = await signedRequest(
        this.options,
        "s3",
        `https://${this.options.inboundBucket}.s3.${this.options.region}.amazonaws.com/${key}`,
        { method: "GET" },
      );
    } catch {
      throw new DealerEmailError("S3 could not be reached or did not answer in time");
    }
    if (response.status === 404 || response.status === 403) {
      // S3 answers 403 for a missing key when the caller may not list the bucket.
      await response.body?.cancel();
      throw new DealerEmailError("S3 has no stored message by that key", { status: 404 });
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new DealerEmailError("S3 did not give the stored message", {
        status: response.status,
      });
    }
    return readCapped(response, RAW_MESSAGE_MAX_BYTES);
  }
}

/**
 * A body of at most `max` bytes. One that says it is longer is refused before any of it is read,
 * and one that says nothing is read only up to the limit.
 */
async function readCapped(response: Response, max: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new DealerEmailError("the stored message is larger than the most that is read", {
      status: 413,
    });
  const length = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(length) && length > max) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof DealerEmailError) {
      throw error;
    }
    throw new DealerEmailError("the stored message could not be read from S3");
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}
