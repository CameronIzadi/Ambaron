// The stand-in for the dealer channel's email provider, for tests and local development. It
// sends nothing and reaches nothing: what it is asked to send is kept in memory. It is used
// only with DEALER_EMAIL=stand-in, which production refuses (src/config.ts, src/app.ts).
//
// It also stands in for SES's way in: it keeps received mail as SES's receipt rule keeps it in
// S3, and signs its notifications as SNS does, with a certificate of its own
// (stand-in-authority.ts), served at an address on the SNS host by its own fetch. So a delivery
// to the webhook goes through the same check of an SNS signature as one from Amazon would.

import { createSign, randomBytes, randomUUID } from "node:crypto";
import { DefiniteFailure } from "../channels/types.js";
import { attachmentFrom, type RawMailStore, RECEIVED_ID } from "./ses.js";
import { STAND_IN_CERT_PEM, STAND_IN_KEY_PEM } from "./stand-in-authority.js";
import {
  ATTACHMENT_MAX_BYTES,
  type DealerEmailAdapter,
  DealerEmailError,
  type EmailSendResult,
  emailFault,
  type FetchedAttachment,
  type OutboundEmail,
} from "./types.js";

/**
 * How the stand-in answers a send: "refuse" as a provider refusing one request, "refuse_account"
 * as one refusing for the whole account (sending paused, say), and "unknown" as a timeout.
 */
export type FakeEmailMode = "ok" | "refuse" | "refuse_account" | "unknown";

/** The region, topic and bucket the stand-in's SES lives in. */
export const STAND_IN_SES = {
  region: "us-east-1",
  topicArn: "arn:aws:sns:us-east-1:000000000000:ambaron-stand-in",
  bucket: "ambaron-stand-in",
  certUrl: "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-stand-in.pem",
} as const;

/** The domain the stand-in's thread addresses are on when DEALER_EMAIL_DOMAIN is unset. */
export const STAND_IN_DOMAIN = "dealers.stand-in.invalid";

/** The fields an SNS signature covers, by type, in the order the string to sign takes them. */
const COVERED: Readonly<Record<string, readonly string[]>> = {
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

/**
 * An SNS message signed as SNS signs one: the covered fields' names and values, each followed by
 * a newline, signed with RSA over SHA256 (version 2), as every topic of ours is set to sign. For
 * the stand-in and for tests, which pass their own key and certificate address. Version 1 (SHA1)
 * is there only so that a test can show the verifier refuses it.
 */
export function signSnsMessage(
  fields: Record<string, string>,
  options: { key?: string; certUrl?: string; version?: "1" | "2" } = {},
): Record<string, string> {
  const version = options.version ?? "2";
  const covered = COVERED[fields.Type ?? ""] ?? [];
  const toSign = covered
    .filter((name) => fields[name] !== undefined)
    .map((name) => `${name}\n${fields[name]}\n`)
    .join("");
  const signer = createSign(version === "1" ? "RSA-SHA1" : "RSA-SHA256");
  signer.update(toSign, "utf8");
  return {
    ...fields,
    SignatureVersion: version,
    Signature: signer.sign(options.key ?? STAND_IN_KEY_PEM, "base64"),
    SigningCertURL: options.certUrl ?? STAND_IN_SES.certUrl,
  };
}

export class FakeDealerEmail implements DealerEmailAdapter {
  readonly name = "stand-in";
  readonly idempotent = false;
  mode: FakeEmailMode = "ok";
  /** Every email it took, oldest first, as it was when sent. */
  readonly sent: { email: OutboundEmail; idempotencyKey: string; result: EmailSendResult }[] = [];
  /** Every try, including ones that were refused or ended unknown. */
  attempts = 0;
  /** Subscription addresses the stand-in's SNS was asked to confirm, oldest first. */
  readonly confirmed: string[] = [];
  /** What the stand-in's SNS answers a confirmation with. A test sets 503 to see a retry. */
  confirmStatus = 200;
  /**
   * The references the next sends report, in order, in place of fresh ones: so a test can deliver
   * a bounce about a send before that send's row is stored.
   */
  readonly nextRefs: string[] = [];
  private readonly attachments = new Map<string, FetchedAttachment>();
  private readonly received = new Map<string, Uint8Array>();

  /** The stand-in's stored mail, read as the SES reader reads S3. */
  readonly store: RawMailStore = {
    get: async (key: string) => {
      const raw = this.received.get(key);
      if (!raw) {
        throw new DealerEmailError("S3 has no stored message by that key", { status: 404 });
      }
      return new Uint8Array(raw);
    },
  };

  /**
   * What the stand-in's SNS serves: its certificate at its address, and a 200 for a
   * subscription's confirmation on the SNS host. Nothing else exists.
   */
  readonly fetch = (async (input: string | URL | Request) => {
    const address = String(input instanceof Request ? input.url : input);
    if (address === STAND_IN_SES.certUrl) {
      return new Response(STAND_IN_CERT_PEM, { status: 200 });
    }
    if (address.startsWith(`https://sns.${STAND_IN_SES.region}.amazonaws.com/?`)) {
      this.confirmed.push(address);
      return new Response("<ConfirmSubscriptionResponse/>", { status: this.confirmStatus });
    }
    return new Response("", { status: 404 });
  }) as typeof globalThis.fetch;

  async send(email: OutboundEmail, idempotencyKey: string): Promise<EmailSendResult> {
    this.attempts += 1;
    const fault = emailFault(email);
    if (fault) {
      // Nothing was offered to a provider, so nothing went out.
      throw new DefiniteFailure(`the email was not sent: ${fault}`, { failureCode: "email_fault" });
    }
    if (this.mode === "refuse") {
      throw new DefiniteFailure("the provider refused the email", {
        failureCode: "provider_refused",
      });
    }
    if (this.mode === "refuse_account") {
      throw new DefiniteFailure(
        "the provider refused the email: sending is paused for the account",
        {
          failureCode: "provider_refused",
          accountRefused: true,
        },
      );
    }
    if (this.mode === "unknown") {
      throw new Error("the request timed out");
    }
    // The provider's own id, which is not the one a caller might have chosen: a real provider
    // reports the Message-ID it used, and the caller must store that one.
    const preset = this.nextRefs.shift();
    const result = {
      // In the form SES gives its ids (letters, digits and hyphens), so its reports read alike.
      providerRef: preset ?? `stand-in-${randomUUID()}`,
      messageId: `<${randomUUID()}@stand-in.invalid>`,
    };
    this.sent.push({
      email: { ...email, references: email.references ? [...email.references] : undefined },
      idempotencyKey,
      result,
    });
    return { ...result };
  }

  /** Puts an attachment where a test's inbound email can name it. */
  holdAttachment(ref: string, attachment: FetchedAttachment): void {
    this.attachments.set(ref, {
      bytes: new Uint8Array(attachment.bytes),
      contentType: attachment.contentType,
    });
  }

  async fetchAttachment(
    ref: string,
    maxBytes: number = ATTACHMENT_MAX_BYTES,
  ): Promise<FetchedAttachment> {
    const held = this.attachments.get(ref);
    if (!held) {
      // A reference the reader wrote for a mail the stand-in received is read as SES's would be.
      if (ref.startsWith("ses:")) {
        return attachmentFrom(this.store, ref, maxBytes);
      }
      throw new DealerEmailError("the provider has no attachment by that reference", {
        status: 404,
      });
    }
    if (held.bytes.byteLength > maxBytes) {
      throw new DealerEmailError("the attachment is larger than the most that is read", {
        status: 413,
      });
    }
    return { bytes: new Uint8Array(held.bytes), contentType: held.contentType };
  }

  /**
   * Takes in a mail as SES's receipt rule would: keeps its raw bytes under a new id of SES's
   * form and returns the body SNS would post to the webhook, signed. The verdicts are passes
   * unless given, and the envelope sender (`mail.source`) is `bounce@dealer.example` unless
   * given; the DKIM signatures are whatever DKIM-Signature headers the raw mail carries.
   */
  receive(
    raw: Uint8Array,
    recipients: readonly string[],
    options: {
      verdicts?: Partial<Record<"spam" | "virus" | "spf" | "dkim" | "dmarc", string>>;
      at?: Date;
      sesId?: string;
      source?: string;
    } = {},
  ): { body: string; sesId: string } {
    const sesId = options.sesId ?? randomBytes(16).toString("hex");
    if (!RECEIVED_ID.test(sesId)) {
      throw new Error("an id SES would give a received mail is letters and digits");
    }
    this.received.set(sesId, new Uint8Array(raw));
    const at = (options.at ?? new Date()).toISOString();
    const verdict = (name: "spam" | "virus" | "spf" | "dkim" | "dmarc") => ({
      status: options.verdicts?.[name] ?? "PASS",
    });
    const notice = {
      notificationType: "Received",
      receipt: {
        timestamp: at,
        processingTimeMillis: 120,
        recipients: [...recipients],
        spamVerdict: verdict("spam"),
        virusVerdict: verdict("virus"),
        spfVerdict: verdict("spf"),
        dkimVerdict: verdict("dkim"),
        dmarcVerdict: verdict("dmarc"),
        action: {
          type: "S3",
          topicArn: STAND_IN_SES.topicArn,
          bucketName: STAND_IN_SES.bucket,
          objectKey: sesId,
        },
      },
      mail: { timestamp: at, source: options.source ?? "bounce@dealer.example", messageId: sesId },
    };
    return { body: this.notify(notice, at), sesId };
  }

  /** The body SNS would post for a bounce or a complaint about one of the stand-in's sends. */
  report(
    providerRef: string,
    kind: "Bounce" | "Complaint",
    options: { bounceType?: string; at?: Date; recipients?: readonly string[] } = {},
  ): string {
    const at = (options.at ?? new Date()).toISOString();
    const recipients = (options.recipients ?? []).map((emailAddress) => ({ emailAddress }));
    return this.notify(
      {
        eventType: kind,
        mail: { timestamp: at, messageId: providerRef, source: "q@stand-in.invalid" },
        ...(kind === "Bounce"
          ? {
              bounce: {
                bounceType: options.bounceType ?? "Permanent",
                bouncedRecipients: recipients,
              },
            }
          : { complaint: { complainedRecipients: recipients } }),
      },
      at,
    );
  }

  /** One signed SNS Notification carrying the given object as its Message. */
  private notify(message: unknown, at: string): string {
    return JSON.stringify(
      signSnsMessage({
        Type: "Notification",
        MessageId: randomUUID(),
        TopicArn: STAND_IN_SES.topicArn,
        Subject: "Amazon SES Email Receipt Notification",
        Message: JSON.stringify(message),
        Timestamp: at,
      }),
    );
  }
}
