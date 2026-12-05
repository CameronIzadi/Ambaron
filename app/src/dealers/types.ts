// The seam to the dealer channel, beside the texting seam in src/channels/types.ts. The channel
// is email and nothing else: dealers get no phone number from Ambaron and there are no calls
// (the decision of 2026-11-29). When a dealer asks to talk, the buyer is told, and calls the
// dealer themself. Long distance reuses this seam for shippers, so the other side of a thread
// is a dealer or a shipper.
//
// Only the interface, the checks every adapter makes before it sends, and the stand-in
// (fake.ts) exist. No real provider is connected: one is added behind DealerEmailAdapter, its
// name added to DEALER_EMAIL in src/config.ts, and wired in src/app.ts, with what has met the
// live service said at the top of its file. Nothing sends through this seam yet.
//
// Conventions, as for texting: an adapter throws DefiniteFailure (src/channels/types.ts) only
// when the provider clearly refused and nothing went out. Any other error means the outcome is
// unknown, and an unknown send is never tried again. An error carries fixed wording, a status
// and a numeric code, never the provider's words.

/** Who is on the other side of a thread of email. */
export type Counterparty = "dealer" | "shipper";

/** One email out, in plain text. Code builds every field: no model supplies an address. */
export interface OutboundEmail {
  /**
   * Our own address for this one thread between one buyer and one dealer or shipper, so that a
   * reply finds its thread by the address it was sent to and by nothing in its words.
   */
  from: string;
  /** The dealer's or the shipper's address. */
  to: string;
  counterparty: Counterparty;
  /** One line. */
  subject: string;
  /** Plain text. No HTML is sent. */
  text: string;
  /** The Message-ID of the email this answers, when it answers one. */
  inReplyTo?: string | undefined;
  /** The thread's Message-IDs, oldest first, for the References header. */
  references?: readonly string[] | undefined;
  /**
   * The dealership's stop link (src/dealers/stop-link.ts), set by code when the text carries it:
   * an adapter sends it as the one-click unsubscribe headers of RFC 8058 (List-Unsubscribe and
   * List-Unsubscribe-Post) when it is https.
   */
  unsubscribeUrl?: string | undefined;
}

export interface EmailSendResult {
  /** The provider's own reference for the send, to match its later reports to the action. */
  providerRef: string;
  /**
   * The Message-ID the provider reports the email went out under. It may differ from any id
   * we set, so this is the one stored, and a reply's In-Reply-To is matched against it.
   */
  messageId: string;
}

/** An attachment fetched from the provider: its bytes and the type the provider gives it. */
export interface FetchedAttachment {
  bytes: Uint8Array;
  contentType: string;
}

/** The most bytes one attachment may have, by default: a signed contract, scanned, fits. */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

export interface DealerEmailAdapter {
  readonly name: string;
  /**
   * True only if the provider recognises a repeated idempotency key and sends once. When
   * false, a send whose outcome is unknown is never tried again.
   */
  readonly idempotent: boolean;
  /**
   * One request to the provider. It checks the email with emailFault first and throws
   * DefiniteFailure for a fault, since nothing was offered to the provider.
   */
  send(email: OutboundEmail, idempotencyKey: string): Promise<EmailSendResult>;
  /**
   * One attachment of an inbound email, by the provider's reference from the dealer.message
   * event (src/events/types.ts), for the review of a contract. Refuses one larger than
   * `maxBytes` with a DealerEmailError, without holding more of it than that.
   */
  fetchAttachment(ref: string, maxBytes?: number): Promise<FetchedAttachment>;
}

/** A failure of the dealer channel, in fixed words, with a status and a code when there are any. */
export class DealerEmailError extends Error {
  override readonly name = "DealerEmailError";

  constructor(
    message: string,
    readonly details: { status?: number | undefined; code?: number | undefined } = {},
  ) {
    super(message);
  }
}

/** The longest subject sent, in characters. */
export const SUBJECT_MAX = 200;
/** The longest body sent, in characters. */
export const EMAIL_TEXT_MAX = 20_000;
/** The most Message-IDs a References header carries. */
export const REFERENCES_MAX = 20;

// An address as code writes one: no spaces, no angle brackets, no quotes, one @, a dotted
// domain. Narrower than the standard on purpose: nothing a dealer's site gives needs more.
const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+$/;
// A Message-ID with its angle brackets, of visible characters only.
const MESSAGE_ID = /^<[!-;=?-~]{1,250}@[!-;=?-~]{1,250}>$/;
// The stop link as code writes one: http or https, then at most 490 visible characters with no
// space, angle bracket, quote or backslash, so it is one header value and one word of the text.
const UNSUBSCRIBE_URL = /^https?:\/\/[!#-;=?-[\]-~]{1,490}$/;
// A line break or any other control character would let a field write a header of its own.
// Built from char codes, so this file stays plain ASCII.
const CONTROL = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
);

/**
 * Whether an address is one this channel writes to: the same check emailFault makes of the other
 * side's address. The dealer list holds every address it stores to it (src/dealers/directory.ts).
 */
export function isSendableAddress(address: string): boolean {
  return ADDRESS.test(address) && address.length <= 254;
}

/**
 * Whether a value is a Message-ID in the form this channel stores and sends: angle brackets
 * around visible characters, one @. The inbound reader drops a dealer's id that is not.
 */
export function isMessageId(value: string): boolean {
  return MESSAGE_ID.test(value);
}

/**
 * What is wrong with an email before it is offered to a provider, in fixed words, or undefined
 * when nothing is. Every adapter asks this first.
 */
export function emailFault(email: OutboundEmail): string | undefined {
  if (!ADDRESS.test(email.from) || email.from.length > 254) {
    return "our address is not one code writes";
  }
  if (!ADDRESS.test(email.to) || email.to.length > 254) {
    return "the other side's address is not one code writes";
  }
  if (email.counterparty !== "dealer" && email.counterparty !== "shipper") {
    return "the other side is not a dealer or a shipper";
  }
  if (email.subject.trim() === "" || email.subject.length > SUBJECT_MAX) {
    return "the subject is empty or too long";
  }
  if (CONTROL.test(email.subject)) {
    return "the subject is not one line";
  }
  if (email.text.trim() === "" || email.text.length > EMAIL_TEXT_MAX) {
    return "the text is empty or too long";
  }
  // A body may break lines, and nothing else of the control characters.
  if (CONTROL.test(email.text.replace(/\r?\n/g, ""))) {
    return "the text holds a control character";
  }
  if (email.inReplyTo !== undefined && !MESSAGE_ID.test(email.inReplyTo)) {
    return "the email it answers is not named by a Message-ID";
  }
  const references = email.references ?? [];
  if (references.length > REFERENCES_MAX || references.some((id) => !MESSAGE_ID.test(id))) {
    return "the thread's references are not Message-IDs, or are too many";
  }
  if (email.unsubscribeUrl !== undefined && !UNSUBSCRIBE_URL.test(email.unsubscribeUrl)) {
    return "the stop link is not an address code writes";
  }
  return undefined;
}
