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
 * you sent the message"; `bounce.bounceType` Permanent, Transient or Undetermined; and, read
 * again on 2026-11-29 for a dealer's no, `bounce.bouncedRecipients` and
 * `complaint.complainedRecipients`, lists of objects with `emailAddress`, the latter naming
 * "everyone who was sent the email whose address is on the domain that issued the complaint
 * notification", since most ISPs redact the complainer). The tests
 * build their own notifications from those pages.
 *
 * Of a receipt only these are read: its recipients (the envelope addresses SES delivered for,
 * which, and not the To header, name the thread), its action and its verdicts, and SES's id for
 * the mail. Then the raw message is read from where the action stored it and parsed with
 * mailparser (src/dealers/ses.ts, parseRawMessage). The words of the mail are made fit to store
 * here; the router removes card numbers and our own links before anything is stored.
 */

import {
  DEALER_ATTACHMENTS_MAX,
  DealerMessage,
  type DealerVerdicts,
  DKIM_DOMAINS_MAX,
} from "../events/types.js";
import {
  cleanContentType,
  cleanDomainName,
  cleanFileName,
  cleanMailText,
  cleanSender,
  cleanSubject,
  DEALER_UNREADABLE_TEXT,
} from "./clean-mail.js";
import { htmlAsText, type MailSummary, summarizeRawMessage, withMailSlot } from "./mime.js";
import { attachmentRef, type RawMailStore, RECEIVED_ID } from "./ses.js";
import { isMessageId, isSendableAddress } from "./types.js";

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
  /**
   * The addresses SES names as bounced or complained (`bouncedRecipients` and
   * `complainedRecipients`, each `emailAddress`), lower case, at most ten; left out when it names
   * none. A report that matches no stored email is matched by these (src/dealers/directory.ts).
   */
  recipients?: string[];
}

/** The addresses a bounce or a complaint names, lower case and in the form code writes. */
function reportRecipients(list: unknown): string[] {
  if (!Array.isArray(list)) {
    return [];
  }
  const found = new Set<string>();
  for (const entry of list.slice(0, RECIPIENTS_MAX)) {
    const address = isRecord(entry) ? entry.emailAddress : undefined;
    if (typeof address === "string" && address.length <= 254) {
      const lower = address.trim().toLowerCase();
      if (isSendableAddress(lower)) {
        found.add(lower);
      }
    }
  }
  return [...found];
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
  /**
   * Which of these addresses are a thread's, open or closed, asked before anything is fetched
   * from the store: mail for no thread of ours is dropped unread. The router decides again,
   * from the stored threads, when each event arrives (src/events/router.ts).
   */
  threads: (addresses: readonly string[]) => Promise<ReadonlySet<string>>;
}

/** The fixed line logged for a mail for none of our threads. It names no address. */
export const NO_THREAD_DROPPED = "a mail for no thread of ours was dropped unread";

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

/**
 * A mail's words: the plain text, or the library's text made from the HTML, never HTML itself.
 * When the library made no text from an HTML part (one inside multipart/mixed with no plain
 * part, say), the HTML is converted by the library's own bounded step; when that fails or goes
 * over its limits, the words are the whole-body marker, so a mail is never stored blank for
 * want of reading its HTML.
 */
async function wordsOf(parsed: MailSummary): Promise<string | undefined> {
  if (parsed.text !== undefined && parsed.text.trim() !== "") {
    return parsed.text;
  }
  if (parsed.html === undefined || parsed.html.trim() === "") {
    return parsed.text;
  }
  if (parsed.htmlUnreadable) {
    return DEALER_UNREADABLE_TEXT;
  }
  const converted = await htmlAsText(parsed.html);
  return converted === undefined || converted.trim() === "" ? DEALER_UNREADABLE_TEXT : converted;
}

/** The threading ids of a parsed mail, each kept only when it is a Message-ID in our form. */
function threadingOf(
  parsed: MailSummary,
): Pick<DealerMessage, "messageId" | "inReplyTo" | "references"> {
  const one = (value: unknown) =>
    typeof value === "string" && value.length <= 500 && isMessageId(value.trim())
      ? value.trim()
      : undefined;
  const listed = parsed.references.map(one).filter((id): id is string => id !== undefined);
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
 * The two facts code holds a From domain against when DMARC was gray or not reported
 * (src/dealers/sender.ts): the domain of the envelope sender, from the signed notification's
 * `mail.source` ("the envelope MAIL FROM address", SES's developer guide, read 2026-12-05), and
 * the `d=` domain of every DKIM-Signature header of the mail itself, each in DNS's form or ""
 * (never aligned) when it is not, at most DKIM_DOMAINS_MAX: one more than that makes the last ""
 * so that "every signature is the From domain's" can never hold for a list cut short.
 */
export function authenticationOf(
  source: unknown,
  signers: readonly (string | undefined)[],
): Pick<DealerMessage, "envelopeDomain" | "dkimDomains"> {
  // An empty envelope sender (a bounce's "<>") or one with no "@" names no domain.
  const at = typeof source === "string" && source.length <= 254 ? source.lastIndexOf("@") : -1;
  const envelopeDomain =
    typeof source === "string" && at > 0 ? cleanDomainName(source.slice(at + 1)) : undefined;
  const signed = signers.map((signer) => cleanDomainName(signer) ?? "");
  const dkimDomains =
    signed.length > DKIM_DOMAINS_MAX ? [...signed.slice(0, DKIM_DOMAINS_MAX - 1), ""] : signed;
  return {
    ...(envelopeDomain !== undefined ? { envelopeDomain } : {}),
    ...(dkimDomains.length > 0 ? { dkimDomains } : {}),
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
    const complaint = isRecord(body.complaint) ? body.complaint : undefined;
    const recipients = reportRecipients(
      kind === "Bounce" ? bounce?.bouncedRecipients : complaint?.complainedRecipients,
    );
    return {
      kind: "outcome",
      outcome: {
        providerRef,
        kind: kind === "Bounce" ? "bounce" : "complaint",
        permanent: kind === "Bounce" && bounce?.bounceType === "Permanent",
        ...(recipients.length > 0 ? { recipients } : {}),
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
  const atOurDomain = ourRecipients(receipt.recipients, options.domain);
  if (atOurDomain.length === 0) {
    return { kind: "dropped", reason: "a mail with no recipient at our domain was not kept" };
  }
  // Before anything is fetched: mail for none of our threads is never read or parsed.
  const threads = await options.threads(atOurDomain);
  const recipients = atOurDomain.filter((address) => threads.has(address));
  if (recipients.length === 0) {
    return { kind: "dropped", reason: NO_THREAD_DROPPED };
  }
  const verdicts: DealerVerdicts = {
    spam: verdictOf(receipt.spamVerdict),
    virus: "pass",
    spf: verdictOf(receipt.spfVerdict),
    dkim: verdictOf(receipt.dkimVerdict),
    dmarc: verdictOf(receipt.dmarcVerdict),
  };
  // In one of the few slots there are, so memory has a bound. A store that cannot give the mail
  // throws: the route answers with an error and SNS tries again.
  const parsed = await withMailSlot(async () => {
    const raw = await options.store.get(sesId);
    try {
      return await summarizeRawMessage(raw);
    } catch {
      return undefined;
    }
  });
  if (!parsed) {
    return { kind: "unreadable", reason: "the stored mail could not be parsed" };
  }
  const text = cleanMailText(await wordsOf(parsed));
  const subject = cleanSubject(parsed.subject);
  const from = cleanSender(parsed.fromAddress);
  // Inline pictures of a signature are attachments like any other: nothing here decides what
  // matters. Each is named by SES's id and its place, and none was kept.
  const attachments = parsed.attachments.slice(0, DEALER_ATTACHMENTS_MAX).map((part, at) => ({
    ref: attachmentRef(sesId, at + 1),
    name: cleanFileName(part.filename),
    contentType: cleanContentType(part.contentType),
    bytes: part.size,
  }));
  const threading = threadingOf(parsed);
  const authentication = authenticationOf(mail?.source, parsed.dkimSigners);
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
      ...authentication,
    });
    if (!event.success) {
      // Checked here so the router never drops, in silence, an event this file built.
      return { kind: "unreadable", reason: "the mail could not be put in the router's form" };
    }
    events.push(event.data);
  }
  return { kind: "mail", events };
}
