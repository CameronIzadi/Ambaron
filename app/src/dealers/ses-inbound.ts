/**
 * Reading what Amazon SES sends through SNS once the SNS check has passed (src/dealers/sns.ts):
 * a received mail, or a bounce or complaint about one of our sends.
 *
 * NEVER RUN AGAINST SES. The shapes are those of SES's developer guide, read on 2026-11-29:
 * "Contents of notifications for Amazon SES email receiving" and its examples (a receipt rule's
 * S3 action: `receipt.recipients`, `receipt.action` with `type` "S3", `bucketName` and
 * `objectKey`, which "is the same as the messageId", and the five verdicts with `status` PASS,
 * FAIL, GRAY or PROCESSING_FAILED), and "Contents of event data that Amazon SES publishes to
 * Amazon SNS" (`eventType` Bounce or Complaint, or `notificationType` without event publishing;
 * `mail.messageId`, "the unique ID that Amazon SES assigned to the message ... returned ... when
 * you sent the message"; `bounce.bounceType` Permanent, Transient or Undetermined). The tests
 * build their own notifications from those pages.
 *
 * Of a receipt only these are read: its recipients (the envelope addresses SES delivered for,
 * which, and not the To header, name the thread), its action and its verdicts, and SES's id for
 * the mail. Then the raw message is read from where the action stored it and parsed with
 * mailparser (src/dealers/ses.ts, parseRawMessage). The words of the mail are made fit to store
 * here; the router removes card numbers and our own links before anything is stored.
 */

import type { ParsedMail } from "mailparser";
import { DEALER_ATTACHMENTS_MAX, DealerMessage, type DealerVerdicts } from "../events/types.js";
import {
  cleanContentType,
  cleanFileName,
  cleanMailText,
  cleanSender,
  cleanSubject,
} from "./clean-mail.js";
import { attachmentRef, parseRawMessage, type RawMailStore, RECEIVED_ID } from "./ses.js";
import { isMessageId } from "./types.js";

/** SES's id for a send, as SendEmail returned it. */
const SENT_ID = /^[A-Za-z0-9-]{10,100}$/;
/** The most of our addresses one mail raises events for. */
const RECIPIENTS_MAX = 10;
/** The most threading ids of one mail that are kept. */
const REFERENCES_KEPT = 50;
/** Our thread addresses' local part: q- and the random part (src/dealers/threads.ts). */
const LOCAL_PART = /^[a-z0-9-]{1,64}$/;

/** What became of one of our sends, as SES reported it. */
export interface SendOutcome {
  /** SES's id for the send: the stored outgoing email's provider reference. */
  providerRef: string;
  kind: "bounce" | "complaint";
  /** For a bounce: true only when SES called it Permanent. */
  permanent: boolean;
}

export type SesNotice =
  | { kind: "mail"; events: DealerMessage[] }
  /** A mail that is not kept, acknowledged so SNS does not send it again. Fixed words. */
  | { kind: "dropped"; reason: string }
  | { kind: "outcome"; outcome: SendOutcome }
  /** A notice that is fine and not for us, acknowledged. Fixed words. */
  | { kind: "ignored"; reason: string }
  /** A notice that cannot be understood, answered with an error so SNS tries again. Fixed words. */
  | { kind: "unreadable"; reason: string };

/** The fixed line logged for a mail dropped for its virus verdict. It names no address. */
export const VIRUS_DROPPED = "a mail whose virus verdict was not a pass was dropped unread";

export interface SesInboundOptions {
  /** Our domain for thread addresses (DEALER_EMAIL_DOMAIN). Mail for any other is not ours. */
  domain: string;
  /** The bucket the receipt rule stores mail in. An action naming another is refused. */
  bucket: string;
  /** The topic receipts come from, and the one bounces and complaints come from. */
  inboundTopic: string;
  eventsTopic: string;
  /** Where the raw message is read from. */
  store: RawMailStore;
  /** The event's source: "ses", or the stand-in's name. */
  source: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** SES's word for a verdict, in ours. A verdict missing or in no word SES documents is unknown. */
function verdictOf(value: unknown): DealerVerdicts["spam"] {
  const status = isRecord(value) ? value.status : undefined;
  return status === "PASS"
    ? "pass"
    : status === "FAIL"
      ? "fail"
      : status === "GRAY"
        ? "gray"
        : "unknown";
}

/** Our addresses among the receipt's recipients, lower-cased, once each, at most ten. */
function ourRecipients(recipients: unknown, domain: string): string[] {
  if (!Array.isArray(recipients)) {
    return [];
  }
  const ours = new Set<string>();
  for (const value of recipients) {
    if (typeof value !== "string" || value.length > 254) {
      continue;
    }
    const address = value.trim().toLowerCase();
    const at = address.lastIndexOf("@");
    if (at < 1 || address.slice(at + 1) !== domain || !LOCAL_PART.test(address.slice(0, at))) {
      continue;
    }
    ours.add(address);
  }
  return [...ours].slice(0, RECIPIENTS_MAX);
}

/** The threading ids of a parsed mail, each kept only when it is a Message-ID in our form. */
function threadingOf(
  parsed: ParsedMail,
): Pick<DealerMessage, "messageId" | "inReplyTo" | "references"> {
  const one = (value: unknown) =>
    typeof value === "string" && value.length <= 500 && isMessageId(value.trim())
      ? value.trim()
      : undefined;
  const listed = (Array.isArray(parsed.references) ? parsed.references : [parsed.references])
    .map(one)
    .filter((id): id is string => id !== undefined);
  const messageId = one(parsed.messageId);
  const inReplyTo = one(parsed.inReplyTo);
  return {
    ...(messageId ? { messageId } : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    // The latest ones when there are too many: those name what it answers.
    ...(listed.length > 0 ? { references: listed.slice(-REFERENCES_KEPT) } : {}),
  };
}

/**
 * Reads one SNS Notification's Message, already checked, from the topic it came from. Throws
 * only when the stored message cannot be read from the store, so that the route answers with an
 * error and SNS sends the notification again.
 */
export async function readSesNotice(
  options: SesInboundOptions,
  topicArn: string,
  message: string,
): Promise<SesNotice> {
  let body: unknown;
  try {
    body = JSON.parse(message);
  } catch {
    return { kind: "unreadable", reason: "the notification's message is not JSON" };
  }
  if (!isRecord(body)) {
    return { kind: "unreadable", reason: "the notification's message is not a JSON object" };
  }
  const kind = body.eventType ?? body.notificationType;
  if (kind === "Received") {
    if (topicArn !== options.inboundTopic) {
      return { kind: "ignored", reason: "a received mail from a topic that is not for receipts" };
    }
    return readReceipt(options, body);
  }
  if (kind === "Bounce" || kind === "Complaint") {
    if (topicArn !== options.eventsTopic) {
      return { kind: "ignored", reason: "a bounce or complaint from a topic that is not for them" };
    }
    const mail = isRecord(body.mail) ? body.mail : undefined;
    const providerRef = mail?.messageId;
    if (typeof providerRef !== "string" || !SENT_ID.test(providerRef)) {
      return { kind: "unreadable", reason: "a bounce or complaint names no send in SES's form" };
    }
    const bounce = isRecord(body.bounce) ? body.bounce : undefined;
    return {
      kind: "outcome",
      outcome: {
        providerRef,
        kind: kind === "Bounce" ? "bounce" : "complaint",
        permanent: kind === "Bounce" && bounce?.bounceType === "Permanent",
      },
    };
  }
  return { kind: "ignored", reason: "a notification of a kind not acted on" };
}

async function readReceipt(
  options: SesInboundOptions,
  body: Record<string, unknown>,
): Promise<SesNotice> {
  const receipt = isRecord(body.receipt) ? body.receipt : undefined;
  const mail = isRecord(body.mail) ? body.mail : undefined;
  const sesId = mail?.messageId;
  if (!receipt || typeof sesId !== "string" || !RECEIVED_ID.test(sesId)) {
    return { kind: "unreadable", reason: "the receipt names no mail in SES's form" };
  }
  const action = isRecord(receipt.action) ? receipt.action : undefined;
  if (
    action?.type !== "S3" ||
    action.bucketName !== options.bucket ||
    // The receipt rule stores with no key prefix, so the key is SES's id for the mail.
    action.objectKey !== sesId
  ) {
    return {
      kind: "unreadable",
      reason: "the receipt's action is not the S3 action of our bucket",
    };
  }
  if (verdictOf(receipt.virusVerdict) !== "pass") {
    // Nothing of it is read or stored. The line names no address.
    return { kind: "dropped", reason: VIRUS_DROPPED };
  }
  const recipients = ourRecipients(receipt.recipients, options.domain);
  if (recipients.length === 0) {
    return { kind: "dropped", reason: "a mail with no recipient at our domain was not kept" };
  }
  const verdicts: DealerVerdicts = {
    spam: verdictOf(receipt.spamVerdict),
    virus: "pass",
    spf: verdictOf(receipt.spfVerdict),
    dkim: verdictOf(receipt.dkimVerdict),
    dmarc: verdictOf(receipt.dmarcVerdict),
  };
  // Throws when the store cannot give it: the route answers with an error and SNS tries again.
  const raw = await options.store.get(sesId);
  let parsed: ParsedMail;
  try {
    parsed = await parseRawMessage(raw);
  } catch {
    return { kind: "unreadable", reason: "the stored mail could not be parsed" };
  }
  // The plain text, or the library's text made from the HTML when there is none. Never HTML.
  const text = cleanMailText(parsed.text);
  const subject = cleanSubject(parsed.subject);
  const from = cleanSender(parsed.from?.value[0]?.address);
  // Inline pictures of a signature are attachments like any other: nothing here decides what
  // matters. Each is named by SES's id and its place, and none is read.
  const attachments = parsed.attachments.slice(0, DEALER_ATTACHMENTS_MAX).map((part, at) => ({
    ref: attachmentRef(sesId, at + 1),
    name: cleanFileName(part.filename),
    contentType: cleanContentType(part.contentType),
    bytes: part.size,
  }));
  const threading = threadingOf(parsed);
  const events: DealerMessage[] = [];
  for (const to of recipients) {
    const event = DealerMessage.safeParse({
      type: "dealer.message",
      source: options.source,
      // One event for each of our addresses, so two threads' copies of one mail do not collide.
      externalId: `${sesId}:${to.slice(0, to.lastIndexOf("@"))}`,
      to,
      from,
      subject,
      text,
      attachments,
      ...threading,
      verdicts,
    });
    if (!event.success) {
      // Checked here so the router never drops, in silence, an event this file built.
      return { kind: "unreadable", reason: "the mail could not be put in the router's form" };
    }
    events.push(event.data);
  }
  return { kind: "mail", events };
}
