/**
 * Amazon SES for sign-in mail (docs/account.md, "Signing in by email"): one mail with a code to the
 * address that asked for it, over plain HTTPS through SES's v2 API. A file of its own: no sign-in
 * mail goes through the dealer channel's adapter (src/dealers/ses.ts) or the owner's alerts'
 * (src/owner/ses-mail.ts). It shares with the owner's adapter only the reading of SES's answer
 * (readSesAnswer), so that one answer is read one way, and with both the signer, aws4fetch.
 *
 * NEVER RUN AGAINST AMAZON SES. Nothing in this file has met a live service: no account, identity
 * or key was used. Its tests pass their own fetch. Its one call, as it was written:
 *
 * - `send`: one `POST /v2/email/outbound-emails` (SendEmail) to email.<region>.amazonaws.com,
 *   signed with AWS Signature Version 4 for the service "ses", with Simple content (a subject, a
 *   plain-text body and, for an alert email, an HTML body beside it and the headers it carries),
 *   the one recipient in ToAddresses, BUYER_MAIL_FROM as FromEmailAddress, no configuration set
 *   (the dealer channel's set reports bounces to the dealer channel's topic, whose reader would
 *   hold a buyer mail's report as one it cannot match), no custom header on a sign-in mail, and
 *   never a second request. SendEmail documents no idempotency token, and AWS says "SES may accept
 *   an email for delivery even though the send request returns an error", so a mail whose outcome
 *   is not known is never sent again: the person presses "Send a new code".
 *
 * What was read, on 2026-12-01 (the email sign-in design's research, Part 2, section E5): AWS's
 * SESv2 API reference for SendEmail (a 200 with a MessageId "generated when the message is
 * accepted", no idempotency parameter, and its errors, which readSesAnswer reads as the owner's
 * adapter does), CommonErrors, and the developer guide's page on how a send is processed. A 200
 * is acceptance, not delivery: it is taken as "sent", which is all that can be known.
 *
 * Read on 2026-12-06 for alert emails (docs/alerts.md, "Alerts by email"): the SESv2 API
 * reference's Message and MessageHeader pages. `Simple.Body` takes "an HTML version of the message,
 * a text-only version of the message, or both". `Simple.Headers` is "The list of message headers
 * that will be added to the email message", at most 15. A header's name is printable ASCII but the
 * colon, 1 to 126 characters; its value printable ASCII, 1 to 995; the two at most 996
 * (mailHeaderFault holds a mail to these before it is offered). The subject "can only contain 7-bit
 * ASCII characters", so every subject Ambaron sends is fixed ASCII words.
 *
 * NEVER RUN AGAINST AMAZON SES either: an HTML part and custom headers on a buyer mail. Whether
 * Easy DKIM signs the two List-Unsubscribe headers is read from the first live send's `h=` tag.
 */

import { AwsV4Signer } from "aws4fetch";
import { readSesAnswer } from "../owner/ses-mail.js";
import {
  type BuyerMail,
  type BuyerMailMessage,
  type BuyerMailOutcome,
  mailHeaderFault,
} from "./buyer-mail.js";

/** How long the one request may take. */
const TIMEOUT_MS = 10_000;

export interface SesBuyerMailOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** BUYER_MAIL_FROM: an address on a verified identity at SES. */
  from: string;
  /** How long the one request may take. Ten seconds unless a test sets it shorter. */
  timeoutMs?: number;
  /** What the request is sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

export class SesBuyerMail implements BuyerMail {
  readonly name = "ses";

  constructor(private readonly options: SesBuyerMailOptions) {}

  async send(mail: BuyerMailMessage): Promise<BuyerMailOutcome> {
    const headers = mail.headers ?? [];
    if (mailHeaderFault(headers) !== undefined) {
      // Never offered to SES: a refusal of ours, with no status of the provider's and code 0.
      return { status: "failed", httpStatus: 0, code: 0, account: false };
    }
    const body = JSON.stringify({
      FromEmailAddress: this.options.from,
      Destination: { ToAddresses: [mail.to] },
      Content: {
        Simple: {
          Subject: { Data: mail.subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: mail.text, Charset: "UTF-8" },
            ...(mail.html === undefined ? {} : { Html: { Data: mail.html, Charset: "UTF-8" } }),
          },
          ...(headers.length > 0
            ? { Headers: headers.map((header) => ({ Name: header.name, Value: header.value })) }
            : {}),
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
      // Not reached, or no answer in time: the request may have reached SES all the same. The
      // runtime's words can quote the address, so none of them is kept.
      return { status: "unknown" };
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }
    const read = readSesAnswer(status, errorHeader, answer);
    if (read.kind === "sent") {
      // readSesAnswer took the MessageId only in SES's own form, so it is safe to keep.
      const ref = (answer as { MessageId: string }).MessageId;
      return { status: "sent", ref };
    }
    if (read.kind === "refused") {
      return { status: "failed", httpStatus: read.status, code: read.code, account: read.account };
    }
    return { status: "unknown" };
  }
}
