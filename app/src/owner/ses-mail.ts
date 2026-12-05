/**
 * Amazon SES for the owner's alerts (docs/owner.md): one email to the owner's own address, over
 * plain HTTPS through SES's v2 API. A file of its own: it shares nothing with the dealer channel's
 * adapter (src/dealers/ses.ts) but the provider, and no owner's email goes through that adapter.
 *
 * NEVER RUN AGAINST AMAZON SES. Nothing in this file has met a live service: no account, identity
 * or key was used. Its tests pass their own fetch. Its one call, as it was written:
 *
 * - `send`: one `POST /v2/email/outbound-emails` (SendEmail) to email.<region>.amazonaws.com,
 *   signed with AWS Signature Version 4 for the service "ses", with Simple content (a subject and
 *   a plain-text body), one address in ToAddresses, no configuration set, no custom header, and
 *   never a second request. SendEmail documents no idempotency token, so an email whose outcome
 *   is not known is never sent again.
 *
 * What was read, on 2026-12-01: AWS's SESv2 API reference for SendEmail (the request, a 200 with
 * a MessageId on success, "The address that you specify has to be verified" for FromEmailAddress,
 * and its eight errors: AccountSuspendedException, BadRequestException, LimitExceededException,
 * MailFromDomainNotVerifiedException, MessageRejected and SendingPausedException with HTTP 400,
 * NotFoundException with 404, and TooManyRequestsException with 429), and the SES developer
 * guide's pages on the sandbox and on verified identities. The common error types are read as the
 * dealer adapter reads them, from the SESv2 API reference's list read on 2026-11-29. The page
 * also says SES can accept a message without sending it: a 200 is taken as "sent", which is all
 * that can be known.
 */

import { AwsV4Signer } from "aws4fetch";
import {
  type OwnerEmail,
  type OwnerMail,
  type OwnerMailRefusal,
  OwnerMailRefused,
} from "./mail.js";

/** How long the one request may take. */
const TIMEOUT_MS = 10_000;

/** An id SES returns for a send: letters, digits and hyphens. */
const SENT_ID = /^[A-Za-z0-9-]{10,100}$/;

/**
 * The error types taken as a definite refusal with nothing sent, each with the HTTP status SES
 * documents for it and our own word. SendEmail's own seven, and the common error types that say
 * the request was turned down for its input, its credentials or the account, as the dealer
 * adapter takes them. The numeric codes are the dealer adapter's own for the same types
 * (src/dealers/ses.ts), so one number means one refusal across both, and so is `account`, which
 * marks a refusal of the whole account (sending paused, the account suspended, an identity not
 * verified, the sandbox, a limit, the credentials) as the dealer adapter marks it. SESv2's
 * SendEmail names no error of its own for a paused configuration set: its page has only
 * SendingPausedException for the account (read 2026-12-05).
 */
const REFUSALS: Readonly<
  Record<string, { status: number; word: OwnerMailRefusal; code: number; account: boolean }>
> = {
  BadRequestException: { status: 400, word: "bad_request", code: 1, account: false },
  MessageRejected: { status: 400, word: "message_rejected", code: 2, account: true },
  MailFromDomainNotVerifiedException: {
    status: 400,
    word: "mail_from_not_verified",
    code: 3,
    account: true,
  },
  AccountSuspendedException: { status: 400, word: "account_suspended", code: 4, account: true },
  SendingPausedException: { status: 400, word: "sending_paused", code: 5, account: true },
  LimitExceededException: { status: 400, word: "limit_exceeded", code: 6, account: true },
  NotFoundException: { status: 404, word: "not_found", code: 9, account: true },
  ValidationError: { status: 400, word: "validation_error", code: 7, account: false },
  MalformedHttpRequestException: {
    status: 400,
    word: "malformed_request",
    code: 8,
    account: false,
  },
  UnknownOperationException: { status: 404, word: "unknown_operation", code: 10, account: false },
  NotAuthorized: { status: 401, word: "not_authorized", code: 11, account: true },
  AccessDeniedException: { status: 403, word: "access_denied", code: 12, account: true },
  ExpiredTokenException: { status: 403, word: "expired_token", code: 13, account: true },
  IncompleteSignature: { status: 403, word: "incomplete_signature", code: 14, account: true },
  UnrecognizedClientException: {
    status: 403,
    word: "unrecognized_client",
    code: 15,
    account: true,
  },
  OptInRequired: { status: 403, word: "opt_in_required", code: 16, account: true },
  RequestEntityTooLargeException: { status: 413, word: "too_large", code: 17, account: false },
};

/** The fields of an answer that name an error. A success names none of them. */
const ERROR_FIELDS = ["__type", "Error", "error", "code", "Code", "message"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What SES's answer says, read so that only a readable and consistent answer is definite: a 200
 * whose body names a message id in SES's form and no error; or a refusal whose status is the one
 * its type is documented with, whose type is on the list above (the x-amzn-ErrorType header's
 * first part, or the body's __type, the two agreeing when both are there) and whose body names no
 * message id. Anything else, a throttle (TooManyRequestsException) among it, is unknown: no page
 * says in words that a throttled request sent nothing.
 */
export function readSesAnswer(
  status: number,
  errorHeader: string | null,
  body: unknown,
):
  | { kind: "sent" }
  | { kind: "refused"; word: OwnerMailRefusal; status: number; code: number; account: boolean }
  | { kind: "unknown" } {
  if (status === 200) {
    const id = isRecord(body) ? body.MessageId : undefined;
    const namesError = isRecord(body) && ERROR_FIELDS.some((field) => Object.hasOwn(body, field));
    return typeof id === "string" && SENT_ID.test(id) && !namesError
      ? { kind: "sent" }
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
    return {
      kind: "refused",
      word: refusal.word,
      status,
      code: refusal.code,
      account: refusal.account,
    };
  }
  return { kind: "unknown" };
}

export interface SesOwnerMailOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** OWNER_ALERTS_FROM: an address that is a verified identity at SES. */
  from: string;
  /** OWNER_ALERTS_TO: the owner's own address. */
  to: string;
  /** How long the one request may take. Ten seconds unless a test sets it shorter. */
  timeoutMs?: number;
  /** What the request is sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

export class SesOwnerMail implements OwnerMail {
  readonly name = "ses";

  constructor(private readonly options: SesOwnerMailOptions) {}

  async send(email: OwnerEmail): Promise<void> {
    const body = JSON.stringify({
      FromEmailAddress: this.options.from,
      Destination: { ToAddresses: [this.options.to] },
      Content: {
        Simple: {
          Subject: { Data: email.subject, Charset: "UTF-8" },
          Body: { Text: { Data: email.text, Charset: "UTF-8" } },
        },
      },
    });
    let status: number;
    let errorHeader: string | null;
    let text: string;
    try {
      const signed = await new AwsV4Signer({
        url: `https://email.${this.options.region}.amazonaws.com/v2/email/outbound-emails`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        accessKeyId: this.options.accessKeyId,
        secretAccessKey: this.options.secretAccessKey,
        service: "ses",
        region: this.options.region,
      }).sign();
      const send = this.options.fetch ?? ((input, given) => globalThis.fetch(input, given));
      const response = await send(signed.url.toString(), {
        method: signed.method,
        headers: signed.headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS),
      });
      status = response.status;
      errorHeader = response.headers.get("x-amzn-errortype");
      text = await response.text();
    } catch {
      // The runtime's words can quote the address, so none of them is kept. The request may
      // have reached SES all the same.
      throw new Error(
        "SES could not be reached or did not answer in time, so it is not known whether the owner's email went out",
      );
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }
    const read = readSesAnswer(status, errorHeader, answer);
    if (read.kind === "sent") {
      return;
    }
    if (read.kind === "refused") {
      throw new OwnerMailRefused(read.word, { status: read.status, code: read.code });
    }
    throw new Error(
      `HTTP ${status} is not a clear answer from SES, so it is not known whether the owner's email went out`,
    );
  }
}
