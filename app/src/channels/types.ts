// The seam to the outside world. Each texting provider (Linq or Sendblue) gets one adapter
// behind this interface. Linq has one, in linq.ts, which met the live service in part on
// 2026-11-15, 2026-11-28 and 2026-11-29.

import type { OurFailureCode, ProviderHealth } from "../db/schema.js";
import type { DealerEmailAdapter } from "../dealers/types.js";

/**
 * One picture on an outgoing text. Code builds every one of these from a stored row at
 * send time: the model never supplies an address. `url` is a public picture, such as a
 * car's photo: the provider fetches it.
 */
export type OutboundMedia = { url: string };

/**
 * The picture types a picture given as bytes may be, decided from its first bytes
 * (pictureTypeOf in src/channels/pictures.ts) and never from an address or a header.
 */
export type PictureType = "image/jpeg" | "image/png" | "image/gif" | "image/heic";

/**
 * A picture given as its bytes, held in memory for the one send it is part of. The adapter hands
 * it to the provider itself (Linq's pre-upload); nothing of it is written to disk or the database.
 */
export interface PictureBytes {
  bytes: Uint8Array;
  contentType: PictureType;
  /** Our own name for the file, made by code (never one a host or a dealer chose). */
  filename: string;
}

/**
 * One part of a text made of ordered parts: words, a picture by its public address, or a picture
 * given as bytes. A car card is a photo followed by its words, and an alert can hold several
 * (docs/listings.md, "The card"). A picture by address is fetched by the provider, or, with
 * PHOTO_DELIVERY=upload, by our own fetch and then given to the provider as bytes
 * (src/channels/linq.ts); a picture as bytes comes from code that has the bytes already.
 */
export type OutboundPart =
  | { type: "text"; value: string }
  | { type: "media"; url: string }
  | ({ type: "picture" } & PictureBytes);

/** Whether a part is a picture, by address or as bytes. */
export function isPicturePart(part: OutboundPart): boolean {
  return part.type === "media" || part.type === "picture";
}

/**
 * Why a picture was left out of a text before it was sent, in our own closed list. The text went
 * out with its other parts, the picture's words among them; the text is never refused for one.
 */
export type PictureLeftOutCause =
  | "not_https"
  | "private_address"
  | "unreachable"
  | "host_refused"
  | "too_large"
  | "not_a_type"
  | "timed_out"
  | "upload_refused"
  | "upload_unknown"
  | "too_many";

/**
 * One picture left out before sending, with what is kept of why: its cause and, as they apply,
 * the host name of the picture's address (never the rest of it), the HTTP status of the host's
 * or the provider's answer, the provider's code and the provider's id for its request (the same
 * tests as a refusal's, isProviderTraceId). Never anyone's words.
 */
export interface PictureLeftOut {
  cause: PictureLeftOutCause;
  host?: string | undefined;
  status?: number | undefined;
  code?: number | undefined;
  traceId?: string | undefined;
}

/**
 * Where the bytes of a picture by address come from when the adapter is to upload it: one fetch,
 * made with every safeguard the source owns, ended by `signal`. Never throws: every way it fails
 * is a cause.
 */
export interface PictureSource {
  bytesOf(
    url: string,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; bytes: Uint8Array; contentType: PictureType }
    | { ok: false; leftOut: PictureLeftOut }
  >;
}

export interface OutboundMessage {
  to: string;
  channel: "imessage" | "sms";
  /**
   * The words of the text. When `parts` is given, the adapter sends those and not this:
   * it is then what the text says for the record, and is not sent.
   */
  body: string;
  /** Pictures sent after `body`, in order. Not read when `parts` is given. */
  media?: OutboundMedia[];
  /**
   * The whole text as parts, sent exactly in this order. Left out, the text is `body`
   * followed by every picture in `media`.
   */
  parts?: OutboundPart[];
  /**
   * True only on the one text that answers the recipient's own opt-out: the fixed confirmation
   * the opt-out gate records when a buyer's STOP turns unasked texts off (docs/alerts.md, rule
   * 11). A provider that blocks every send to a number once it has sent an opt-out keyword may
   * let this one request through when asked (src/channels/linq.ts says how Linq is asked). The
   * adapter asks for that on this text's request and on no other, and refuses before sending
   * such a text that carries a picture, so that no second request can follow it.
   */
  confirmsOptOut?: true | undefined;
}

export interface SendResult {
  providerRef: string;
  /**
   * Set when the provider definitely refused the text with its pictures, so that nothing of it
   * was queued, and then took the text's words alone in a second request (src/channels/linq.ts).
   * The text went out without its pictures. What the first refusal was: the HTTP status, the
   * provider's own code and, when it gave one that isProviderTraceId keeps, its id for the request. Never the
   * provider's words.
   */
  picturesLeftOut?: ProviderRefusal | undefined;
  /**
   * The pictures left out before the text was sent, in the text's order: a picture the adapter
   * could not fetch or hand to the provider. The text went out with the rest of its parts.
   */
  picturesNotSent?: PictureLeftOut[] | undefined;
  /**
   * The provider's word on the chat's health, when its answer carried one in a form the adapter
   * could read whole (Linq's chat.health_status, read strictly by readLinqHealth). Never a
   * reason to fail a send: an answer without one, or with one that cannot be read, leaves it out.
   */
  chatHealth?: ChatHealth | undefined;
  /**
   * The pictures this send uploaded to the provider, by the provider's ids for them, so that each
   * is deleted there once its text is settled (docs/listings.md, "Photos sent as bytes"). Left out
   * when the send uploaded none.
   */
  uploads?: SendUploads | undefined;
}

/**
 * The provider's ids of the pictures one send uploaded. `used`: those in the request that went
 * out, or whose outcome is not known, which are deleted once the provider reports the text
 * delivered or failed, or after a while. `unused`: those in no request that can have gone out
 * (a request the provider definitely refused, or none made), which are deleted at once.
 */
export interface SendUploads {
  used: string[];
  unused: string[];
}

// The uploads of a send that ended in an error, kept beside the error and read by the outbox.
const errorUploads = new WeakMap<object, SendUploads>();

/**
 * Gives an error the uploads of the send it ended, and hands the error back. Nothing is kept
 * for an error that is not an object or for a send that uploaded nothing.
 */
export function withUploads<E>(error: E, uploads: SendUploads | undefined): E {
  if (
    uploads !== undefined &&
    uploads.used.length + uploads.unused.length > 0 &&
    typeof error === "object" &&
    error !== null
  ) {
    errorUploads.set(error, uploads);
  }
  return error;
}

/** The uploads of the send an error ended (withUploads), or undefined. */
export function uploadsOf(error: unknown): SendUploads | undefined {
  return typeof error === "object" && error !== null ? errorUploads.get(error) : undefined;
}

/**
 * What became of the one request to delete a picture uploaded to the provider. `deleted`: the
 * provider deleted it. `gone`: the provider refused because it has no such picture, so it is
 * gone already. `refused`: any other clear refusal. `unknown`: no clear answer. Only numbers and
 * the provider's id for the request are kept (isProviderTraceId), never its words.
 */
export type UploadDeletion =
  | { outcome: "deleted" }
  | { outcome: "gone" }
  | { outcome: "refused"; status: number; code?: number | undefined; traceId?: string | undefined }
  | {
      outcome: "unknown";
      status?: number | undefined;
      code?: number | undefined;
      traceId?: string | undefined;
    };

/**
 * What is kept of a provider's definite refusal: two numbers and, when the provider gave one that
 * passes isProviderTraceId, its own id for the refused request (Linq's `trace_id`, or its
 * `X-Trace-ID` header), so that the refusal can be looked up with the provider's support. The id
 * is the provider's label for its request, not its words: no message of the provider's is kept.
 */
export interface ProviderRefusal {
  status: number;
  code: number;
  traceId?: string | undefined;
}

/**
 * True for a provider's id of a request in the one shape it is kept in: exactly 32 hexadecimal
 * characters, the W3C trace id that Linq's API contract names ("W3C Trace Context") and the shape
 * of every id Linq gave on 2026-12-04. Nothing wider, so that no word, key or number of anyone's
 * can pass as one. Any other value is dropped, never stored.
 */
export function isProviderTraceId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/i.test(value);
}

/**
 * A texting provider's word on one chat's health: one of four statuses, and when the provider
 * says it last changed. Only ever read whole: a status outside the four, or a time that is not
 * one, is no reading at all (docs/alerts.md, "Pacing").
 */
export interface ChatHealth {
  status: ProviderHealth;
  updatedAt: Date;
}

export interface MessagingAdapter {
  readonly name: string;
  /**
   * True only if the provider recognises a repeated idempotency key and sends once.
   * When false, a send whose outcome is unknown is never tried again.
   */
  readonly idempotent: boolean;
  send(message: OutboundMessage, idempotencyKey: string): Promise<SendResult>;
  /**
   * Shares the line's contact card (its name and picture) into one chat, named by the
   * provider's own id for it. The card itself is set up for the line outside this code.
   * One request and never a second: the provider documents no key for a repeat. A
   * DefiniteFailure means the provider clearly refused. Any other error means "unknown".
   */
  shareContactCard(chatId: string): Promise<void>;
  /**
   * Deletes one picture this adapter uploaded, by the provider's id for it: one request and never
   * a second, whatever came of it. Never throws. Left out by a provider that keeps no uploads.
   */
  deleteUpload?(attachmentId: string): Promise<UploadDeletion>;
}

export interface Adapters {
  messaging: MessagingAdapter;
  /**
   * The dealer channel, email only (src/dealers/types.ts). Left out while DEALER_EMAIL is off,
   * as it is until the Buying Pass is switched on: nothing reads it yet.
   */
  dealerEmail?: DealerEmailAdapter | undefined;
}

/**
 * Why a send that definitely failed is the service's own failure, as the code that knows it
 * states it (OurFailureCode in src/db/schema.ts; docs/pass.md, "When a failure of ours prevents
 * outreach"). Only these count toward refunding a pass for a failure of ours; a failure with no
 * code never does. An adapter of the dealer channel gives provider_refused when the provider
 * refused the request itself for a reason that is ours to fix (our account, our sending domain,
 * our request) and nothing went out, and email_fault when code wrote an email it would not offer.
 */
export type SendFailureCode = OurFailureCode;

/**
 * Thrown by an adapter when the provider clearly refused and nothing went out.
 * Any other error means the outcome is unknown.
 */
export class DefiniteFailure extends Error {
  override readonly name: string = "DefiniteFailure";
  /** Set only when the failure is the service's own, by the code that knows it is. */
  readonly failureCode: SendFailureCode | undefined;
  /**
   * True only when the provider refused for the whole account and not for one address or one
   * request: sending paused, the account suspended, a sending identity or domain not verified,
   * the sandbox's limits, credentials or permissions refused, a missing configuration set, the
   * daily quota. Only the owner can fix that, so the outbox tells him (dealer_mail_refused in
   * src/owner/faults.ts). Set by the adapter that reads the provider's own word for it.
   */
  readonly accountRefused: boolean;

  constructor(
    message?: string,
    options: {
      failureCode?: SendFailureCode | undefined;
      accountRefused?: boolean | undefined;
    } = {},
  ) {
    super(message);
    this.failureCode = options.failureCode;
    this.accountRefused = options.accountRefused === true;
  }
}

/**
 * A definite refusal because the recipient opted out at the provider: the provider turns down
 * every send to them, before queuing, until they text something that is not an opt-out keyword
 * (Linq: HTTP 403, code 2024). Final for the send it ends: nothing is sent again, as words alone
 * or otherwise. Its status and code are the provider's numbers, never its words.
 */
export class RecipientOptedOut extends DefiniteFailure {
  override readonly name: string = "RecipientOptedOut";
  constructor(
    message: string,
    readonly status: number,
    readonly code: number,
  ) {
    super(message);
  }
}
