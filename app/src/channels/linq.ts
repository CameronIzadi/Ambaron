/**
 * Linq's Partner API v3 for texting (iMessage, RCS and SMS), called over plain HTTPS.
 *
 * RUN AGAINST THE LIVE API THREE TIMES, IN PART.
 *
 * On 2026-11-15, before the fork, on a free Linq "Shared Line": two
 * texts from one phone came in through the relay of Linq's command-line tool (`linq
 * webhooks listen --forward-to`), were verified and stored, and one reply was sent and
 * arrived on the phone. That relay signs each event itself with a secret for the session,
 * so a delivery signed by Linq's own servers has not been checked. Not run: a production
 * webhook subscription, message.failed, a refused send, and a retry by Linq.
 *
 * On 2026-11-28, by this code, on one machine with a local PGlite database: one text from a
 * real phone came in through the relay of Linq's command-line tool, version 2.7.0 (`linq
 * webhooks listen --forward-to`). That relay signs with the Standard Webhooks headers and a
 * secret for its session; the delivery was verified and read in the 2026-02-03 layout. The
 * text carried a live sign-up code, which the router claimed, and the stored text holds the
 * marker in the code's place. Code's fixed welcome was then sent through POST /v3/chats and
 * Linq accepted it.
 *
 * On 2026-11-29, by this code, on one machine with a local PGlite database, to one real
 * phone: plain texts, and texts carrying a link in a chat already open, were sent through
 * POST /v3/chats and delivered. At 02:07 UTC one text as ordered parts with pictures by address
 * (three cards, each a photo then its words: media, text, media, text, media, text) was sent
 * once, and Linq refused it whole: HTTP 400, Linq code 1005, nothing queued. The buyer got no
 * cards. Since then a photo is chosen and sent only in a type Linq lists
 * (src/channels/pictures.ts), and when Linq refuses a text's pictures its words alone are
 * offered once more, only if they pass the same checks and the send's time limit has not
 * passed; the text is recorded as sent only if Linq takes them (send, below). At 03:24 UTC a
 * text with two pictures, both at addresses ending in .jpg, was refused by Linq in the same way
 * (HTTP 400, Linq code 1005), and that second request, the text's words alone, was taken by
 * Linq and delivered: the second request has met the live service, once. No text with a
 * picture has yet been delivered by this code. The cause was found on 2026-12-04, by three
 * requests the build's lead made by hand, outside this code: Linq answered a picture at a
 * dealer's own photo address with HTTP 400, code 1005 and "media URL returned 403 - access
 * denied", although the photo answered 200 from this machine, and took a picture from another
 * dealer's host (201). So some dealers' photo hosts refuse Linq's fetcher, and Linq refuses the
 * whole text. With PHOTO_DELIVERY=upload the app reads each photo itself and hands Linq the
 * bytes through its pre-upload (prepare and upload, below), which has never met Linq. Linq's own
 * words for a refusal are not kept, by design.
 *
 * Still not run by this code: a text with a picture delivered, the pre-upload, the contact card's share,
 * message.failed, and a delivery signed by Linq's own servers. A hand-written probe on 2026-11-27, outside this code, sent one text of words
 * then a photo, which Linq took (docs/listings.md).
 *
 * NEVER RUN: the opt-out override. Written on 2026-11-30 from Linq's documentation as the
 * build's lead read it that day (the iMessage quickstart, Chat Health, Best Practices and Phone
 * Reputation pages on docs.linqapp.com), not from a call: after a recipient sends an opt-out
 * keyword, Linq refuses every send to them with HTTP 403 and code 2024 before queuing, until they
 * send anything that is not one; and one request may set `override_optout: true`, which applies
 * to that request alone, lifts no block, and is recorded by Linq each time. The field's place was
 * read the same day in Linq's published API contract: a property of the request body itself
 * (CreateChatRequest), beside `from`, `to` and `message`. This file puts it there, in the body of
 * POST /v3/chats (post, below), on the one text that confirms a buyer's opt-out
 * (OutboundMessage.confirmsOptOut) and on no other request. Neither the field nor a 2024
 * refusal has met the live service. A 2024 is read as RecipientOptedOut, final for
 * its send, and no second request follows it.
 *
 * NEVER RUN: the reading of a chat's health (readLinqHealth, webhookHealth and the send's answer).
 * Written on 2026-11-30 from Linq's documentation as the stream's lead read it that day (Chat
 * Health, the webhook events of version 2026-02-03 and the answer of POST /v3/chats, where the
 * field is marked BETA), not from a call: `chat.health_status` is { status, doc_url, updated_at },
 * status one of HEALTHY, AT_RISK, CRITICAL and OPTED_OUT, on message.sent, message.received,
 * message.delivered, message.read and message.edited and on the send's answer. No delivery or
 * answer carrying it has met this code. Not documented: whether a tapped reaction counts as a
 * reply, how soon the status moves after a reply, and whether a send's answer or its message.sent
 * already counts that send.
 *
 * NEVER RUN: a text Linq recovered late (`reconciled_at` on message.received). Written from the
 * field's description in Linq's published API contract, read on 2026-12-01 and 2026-12-03, not
 * from a delivery: none carrying the field has ever been seen. One sent more than
 * LINQ_RECONCILED_MAX_AGE_MINUTES before it arrives is marked late on its event, with its sending
 * time when that can be read, and the runner keeps it as history and answers it only when it is a
 * stop or the buyer's first text.
 *
 * NEVER RUN: shareContactCard, written on 2026-11-15 from Linq's contact-card guide and the
 * reference page of the share call. No card was set up and no share was sent. The page
 * documents no answer for a share that worked, so any 2xx is taken as one.
 *
 * The request, response and webhook shapes follow Linq's published Partner API v3
 * documentation and OpenAPI file, read on 2026-11-14 and compared again on 2026-11-15.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { ProviderHealth } from "../db/schema.js";
import {
  isPublicAddress,
  pinnedFetch,
  type SiteFetch,
  type SiteLookup,
  systemLookup,
} from "../dealers/site-net.js";
import { MessageReceived } from "../events/types.js";
import { isPublicHost } from "../listings/desk.js";
import {
  dropPictures,
  PICTURE_ENDING,
  PICTURE_MAX_BYTES,
  pictureTypeOf,
  WITHOUT_PICTURES_KEY_SUFFIX,
  withoutPictures,
} from "./pictures.js";
import {
  type ChatHealth,
  DefiniteFailure,
  isPicturePart,
  isProviderTraceId,
  type MessagingAdapter,
  type OutboundMessage,
  type OutboundPart,
  type PictureLeftOut,
  type PictureSource,
  type PictureType,
  type ProviderRefusal,
  RecipientOptedOut,
  type SendResult,
  type SendUploads,
  type UploadDeletion,
  withUploads,
} from "./types.js";

export const LINQ_DEFAULT_BASE_URL = "https://api.linqapp.com/api/partner";
/** How far a webhook's timestamp may be from our clock, either way. */
export const LINQ_TIMESTAMP_TOLERANCE_SECONDS = 300;
/**
 * A message Linq recovered late is live only if it was sent this recently; an older one is kept as
 * history and marked late. Our own number: Linq's API contract says to treat such a message as
 * history and gives no age (readLinqEvent).
 */
export const LINQ_RECONCILED_MAX_AGE_MINUTES = 15;
/**
 * The oldest sending time a recovered message's `sent_at` is believed at. Our own number, as the
 * 15 minutes is: an older one is taken for a mistake, and the text is kept with no sending time.
 */
export const LINQ_RECONCILED_OLDEST_DAYS = 365;

const WHOLE_DATE_TIME = z.iso.datetime({ offset: true });

/**
 * A recovered message's `sent_at` in milliseconds, or undefined when it is not a whole ISO
 * date-time of a day that exists. Date.parse alone would turn 30 February into a day in March.
 */
function readSentAt(value: unknown): number | undefined {
  if (typeof value !== "string" || !WHOLE_DATE_TIME.safeParse(value).success) {
    return undefined;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}
/** What stands in for the words of a message that had only attachments. */
export const LINQ_MEDIA_ONLY_BODY = "[attachment, no text]";
/** What stands in for words that were too long to keep whole. A cut text is never acted on. */
export const LINQ_TOO_LONG_BODY = "[a message too long to be read here. Its words were not kept]";
/** What marks the place of a part that is not text, a link or an attachment. */
export const LINQ_UNREADABLE_PART_BODY = "[a card or app message, which cannot be read here]";
/** The one webhook layout this file reads. */
export const LINQ_WEBHOOK_VERSION = "2026-02-03";
/** The same pattern the router uses for a customer's number. */
const E164 = /^\+[1-9]\d{6,14}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** An id that is safe to print in a log line: Linq's ids are UUIDs. */
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;

const MAX_KEY_LENGTH = 255;
/** Linq's limit on the words of one message we send. Exported so a fixed text can be held to it. */
export const MAX_BODY_LENGTH = 10_000;
/** Linq's limit on attachments by address in a message we send. Nothing limits what comes in. */
const MAX_MEDIA = 40;
/** Linq's limit on the parts of one message we send. */
const MAX_PARTS = 100;
const MAX_SIGNATURES = 10;

/** Whether an address is one Linq could fetch: https, as the parser reads it, with a host. */
function isHttpsWithHost(url: string): boolean {
  // URL.canParse and not URL.parse, which Node 20 does not have.
  if (!URL.canParse(url)) {
    return false;
  }
  const parsed = new URL(url);
  return parsed.protocol === "https:" && parsed.hostname.length > 0;
}
/** Linq documents its message ids as UUIDs. Nothing else is stored as one. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The answers that prove Linq turned a send down before anything was queued: an HTTP
 * status with the codes Linq's own error pages give for it, where the page describes a
 * fault in the request, the credentials, the permission, the recipient or the attachment.
 * Pages are at https://docs.linqapp.com/channel/imessage/error/codes/<N>xxx/<code>/ and
 * were read on 2026-11-14.
 *
 * Left out on purpose, so they stay "unknown": everything Linq returns with 404, 409 or a
 * 5xx; 4005 and 4008, which arrive later as message.failed; and 1008, 1009, 2018, 2023 and 2028, which are about parts this file never
 * sends. No code's page gives 422 for a send, so 422 has no entry.
 */
const REFUSALS: Readonly<Record<number, readonly number[]>> = {
  400: [
    1001, // a required field is missing
    1002, // a phone number is not E.164
    1003, // the request body is not valid JSON
    1004, // the message's parts are not valid
    1005, // a value is out of range or form (a link in a new chat's first message is this)
    5004, // the attachment's file type is not supported
    5005, // the attachment is too large
    5006, // the attachment's content type does not match its address
    5007, // the attachment's address could not be fetched
  ],
  401: [
    2004, // the token is missing or not valid
  ],
  403: [
    2005, // the token may not use this resource
    2006, // the account may not send from this number
    2008, // the recipient is not on the allowed list (sandbox: the buyer must text first)
    2011, // the feature is not enabled for the account
    2024, // the buyer asked to stop: "returned before the message is queued" (LINQ_OPTED_OUT)
    2026, // the recipient is on our blocklist
    2027, // the line is restricted: "rejected before anything was created or sent"
    2032, // no international plan: "rejected before anything was created or sent"
    2033, // the line is unpublished: a POST that changes a chat "return[s] 403 with error code 2033"
  ],
  429: [
    1007, // rate limited. Linq's page does not say in words that nothing was queued.
  ],
};

/**
 * The refusals, all among REFUSALS under HTTP 400, that can be Linq turning down a text's
 * pictures: the parts or a value not valid (1004, 1005), and the four about an attachment
 * (5004 its type, 5005 its size, 5006 content that does not match its address's ending, 5007
 * an address Linq could not fetch). Linq's documentation, as read on 2026-11-29 (the page
 * "Create a new chat" and the guide "Attachments"), gives each as HTTP 400 in answer to the
 * request itself, and REFUSALS takes each as proof that nothing was queued. On 2026-11-29 two
 * texts with pictures were refused whole with 1005, the second with both its photos at .jpg
 * addresses; on 2026-12-04 the cause was found to be a dealer's photo host refusing Linq's
 * fetcher (docs/listings.md, "Photos sent as bytes").
 */
const PICTURE_REFUSALS: readonly number[] = [1004, 1005, 5004, 5005, 5006, 5007];

/**
 * Linq's refusal of a send to a recipient who sent an opt-out keyword, by its documentation as
 * read on 2026-11-30: every send to them is refused this way, before queuing, until they send
 * anything that is not one. It is read as RecipientOptedOut, never as a refusal of pictures, so
 * nothing is sent after it. Not yet seen from the live service.
 */
const LINQ_OPTED_OUT = { status: 403, code: 2024 } as const;

/**
 * The whole messages after which Linq blocks every send to the number that sent one, by its
 * documentation and its published API contract as read on 2026-11-30. The keyword is the whole
 * trimmed message: these five in exact upper case, and "opt out" (OPT_OUT_ANY_CASING) in any
 * casing, with a space, a hyphen or neither, so "opt out", "Opt-Out" and "optout" all count.
 * Any other message lifts the block. Our own opt-out reader (src/alerts/opt-out.ts) is wider
 * and reads every one of them; the stand-in texting adapter plays Linq's block from
 * isLinqOptOutKeyword (src/channels/fake.ts).
 */
export const LINQ_OPT_OUT_KEYWORDS: readonly string[] = [
  "STOP",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
];

/** The contract's one exception to exact upper case: "opt out" in any casing and joining. */
const OPT_OUT_ANY_CASING = /^opt[ -]?out$/i;

/** Whether Linq, as documented, blocks a number that sent this whole message. */
export function isLinqOptOutKeyword(body: string): boolean {
  const trimmed = body.trim();
  return LINQ_OPT_OUT_KEYWORDS.includes(trimmed) || OPT_OUT_ANY_CASING.test(trimmed);
}

/**
 * Linq's four words for a chat's health, by its Chat Health page as read on 2026-11-30, and ours
 * for each. A Map, so that no word inherited by every object ("toString") can be read as one.
 */
const LINQ_HEALTH: ReadonlyMap<string, ProviderHealth> = new Map([
  ["HEALTHY", "healthy"],
  ["AT_RISK", "at_risk"],
  ["CRITICAL", "critical"],
  ["OPTED_OUT", "opted_out"],
]);

/** An instant as Linq writes one ("2026-02-05T19:52:17.000Z"), with its offset always given. */
const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * Whether the date and time an instant is written with exist: the runtime reads 30 February as 2
 * March, and 24:00 as the next day's midnight, so the written fields are put together again and
 * must come back the same. The offset's hours and minutes must be a real offset too.
 */
function realInstant(written: string): boolean {
  const parts = ISO_INSTANT.exec(written);
  if (!parts) {
    return false;
  }
  const [year, month, day, hour, minute, second, offsetHours, offsetMinutes] = parts
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part)));
  const at = new Date(
    Date.UTC(year ?? 0, (month ?? 0) - 1, day ?? 0, hour ?? 0, minute ?? 0, second ?? 0),
  );
  return (
    at.getUTCFullYear() === year &&
    at.getUTCMonth() + 1 === month &&
    at.getUTCDate() === day &&
    at.getUTCHours() === hour &&
    at.getUTCMinutes() === minute &&
    at.getUTCSeconds() === second &&
    (offsetHours ?? 0) <= 23 &&
    (offsetMinutes ?? 0) <= 59
  );
}

/**
 * Reads Linq's `health_status` object whole, or not at all: `status` exactly one of Linq's four
 * words, and `updated_at` ("when the status last changed") an instant with its offset whose date
 * and time exist as written (realInstant). Anything else, a status in another case or an unknown one, a
 * missing or unreadable time, is no reading: a guessed status could hold a buyer's alerts back,
 * or let them through, on nothing. `doc_url` is not read. NEVER RUN against Linq: written from its
 * documentation as read on 2026-11-30, which marks the field BETA on a send's answer.
 */
export function readLinqHealth(raw: unknown): ChatHealth | undefined {
  if (!isRecord(raw) || typeof raw.status !== "string" || typeof raw.updated_at !== "string") {
    return undefined;
  }
  const status = LINQ_HEALTH.get(raw.status);
  if (!status || !realInstant(raw.updated_at)) {
    return undefined;
  }
  const at = Date.parse(raw.updated_at);
  return Number.isFinite(at) ? { status, updatedAt: new Date(at) } : undefined;
}

/**
 * The chat's health that a verified webhook carries, whatever its event type, or undefined. Taken
 * only from the layout this file reads, for a one-to-one chat (is_group false, as Linq writes it)
 * with an id in the form of a UUID, on our own line when the payload names the line. By Linq's
 * documentation as read on 2026-11-30, message.sent, message.received, message.delivered,
 * message.read and message.edited carry it, and message.failed and the reactions do not. Never
 * throws.
 */
function webhookHealth(raw: unknown, ourNumber: string): LinqHealthReading | undefined {
  try {
    if (!isRecord(raw) || raw.webhook_version !== LINQ_WEBHOOK_VERSION || !isRecord(raw.data)) {
      return undefined;
    }
    const chat = raw.data.chat;
    if (!isRecord(chat) || chat.is_group !== false || typeof chat.id !== "string") {
      return undefined;
    }
    if (!UUID.test(chat.id)) {
      return undefined;
    }
    const owner = isRecord(chat.owner_handle) ? chat.owner_handle.handle : undefined;
    if (owner !== undefined && owner !== ourNumber) {
      return undefined;
    }
    const health = readLinqHealth(chat.health_status);
    return health ? { chatId: chat.id.toLowerCase(), ...health } : undefined;
  } catch {
    return undefined;
  }
}

/** A chat's health as a webhook carried it, with the chat it is about. */
export interface LinqHealthReading extends ChatHealth {
  /** Linq's id for the chat, lower-cased. The conversation is found by it alone. */
  chatId: string;
}

/**
 * A refusal that REFUSALS proves: nothing was queued. Its status and code are kept, as numbers,
 * and Linq's id for the request when it gave one in the shape traceIdOf keeps.
 */
class LinqRefusal extends DefiniteFailure {
  constructor(
    readonly status: number,
    readonly code: number,
    readonly traceId: string | undefined,
  ) {
    super(refusalText(status, code, traceId));
  }
}

/** The fixed words of a refusal Linq made definite, with its numbers and its trace id. */
function refusalText(status: number, code: number, traceId: string | undefined): string {
  return `Linq refused the text and nothing was queued: HTTP ${status}, Linq code ${code}${traceWords(traceId)}`;
}

/** ", Linq trace <id>", or nothing when Linq gave none that could be kept. */
function traceWords(traceId: string | undefined): string {
  return traceId ? `, Linq trace ${traceId}` : "";
}

/**
 * Linq's own id for a request it answered with an error, so that the answer can be looked up with
 * Linq's support: by its API contract (read on 2026-12-04), "Every API response includes an
 * `X-Trace-ID` response header" and "Error responses ... also include `trace_id` in the response
 * body". The body's is taken first and the header's otherwise, each only in the one shape of
 * isProviderTraceId (32 hexadecimal characters), and only when it is nothing we sent: compared
 * without case, the API key does not contain it and it does not contain the key, and it is found
 * in none of the bodies this send has made so far, the first request's included when this is the
 * words-only second, so that an answer that echoes a request (a photo's address holds such tokens)
 * cannot store a word of it. Any other value is dropped. Linq's message beside it is never read.
 */
function traceIdOf(
  body: unknown,
  header: string | null,
  requests: readonly string[],
  apiKey: string,
): string | undefined {
  const key = apiKey.toLowerCase();
  const sent = requests.map((request) => request.toLowerCase());
  const ours = (id: string) => {
    const lower = id.toLowerCase();
    return (
      key.includes(lower) ||
      (key.length > 0 && lower.includes(key)) ||
      sent.some((request) => request.includes(lower))
    );
  };
  for (const candidate of [isRecord(body) ? body.trace_id : undefined, header]) {
    if (isProviderTraceId(candidate) && !ours(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Linq's numeric code in an answer that is not a clear refusal, kept only in the range Linq's
 * codes take: its API contract (read on 2026-12-04) gives `ErrorCode` as an integer with no range,
 * and every code it lists, and every `doc_url` it shows (`.../codes/1xxx/1001/`), is four digits.
 * Anything else (a phone number, a stray count) is not taken for Linq's code.
 */
function linqCodeOf(body: unknown): number | undefined {
  const code = isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
  return typeof code === "number" && Number.isInteger(code) && code >= 1000 && code <= 9999
    ? code
    : undefined;
}

/** The X-Trace-ID header of an answer, or null. Never throws: an answer with none gives null. */
function traceHeaderOf(response: Response): string | null {
  try {
    return response.headers.get("x-trace-id");
  } catch {
    return null;
  }
}

/**
 * Refuses, in our own words, a text that Linq would refuse or that this file will not offer it.
 * Each of these is found before anything is sent, so nothing went out.
 */
function refuseBeforeSending(
  parts: readonly OutboundPart[],
  given: boolean,
  idempotencyKey: string,
  to: string,
): void {
  const texts = parts.flatMap((part) => (part.type === "text" ? [part.value] : []));
  const media = parts.flatMap((part) => (part.type === "media" ? [part.url] : []));
  const pictures = parts.filter(isPicturePart).length;
  if (idempotencyKey.length === 0 || idempotencyKey.length > MAX_KEY_LENGTH) {
    throw new DefiniteFailure("not sent to Linq: the idempotency key must be 1 to 255 characters");
  }
  if (parts.some((part) => part.type !== "text" && !isPicturePart(part))) {
    throw new DefiniteFailure("not sent to Linq: a part is neither words nor a picture");
  }
  // Linq refuses these with 1004 or 1005, which are taken as definite only when Linq says
  // so. Found here, nothing goes out and the refusal is in our words. Only for given parts:
  // a text without them is one text part and its pictures, as it always was.
  if (given) {
    if (parts.length > MAX_PARTS) {
      throw new DefiniteFailure("not sent to Linq: more than 100 parts");
    }
    if (parts.some((part, at) => part.type === "text" && parts[at - 1]?.type === "text")) {
      throw new DefiniteFailure("not sent to Linq: two text parts in a row");
    }
    if (texts.some((value) => value.trim().length === 0)) {
      throw new DefiniteFailure("not sent to Linq: a text part is empty or only white space");
    }
    if (media.some((url) => !isHttpsWithHost(url))) {
      throw new DefiniteFailure(
        "not sent to Linq: an attachment's address is not an https address with a host",
      );
    }
  }
  if (texts.length === 0 || texts.some((value) => value.length === 0)) {
    throw new DefiniteFailure("not sent to Linq: the message has no text");
  }
  // The limit on length is over all the words of the text, however they are split.
  if (texts.reduce((total, value) => total + value.length, 0) > MAX_BODY_LENGTH) {
    throw new DefiniteFailure("not sent to Linq: the text is longer than 10,000 characters");
  }
  // A picture left out, before the send or by the second request, joins the words on either side
  // of it by a blank line (dropPictures, withoutPictures). So the words of a text with pictures
  // must fit one part when every picture is taken out, the most they can ever be joined.
  if (pictures > 0 && withoutPictures(parts).some((part) => part.value.length > MAX_BODY_LENGTH)) {
    throw new DefiniteFailure(
      "not sent to Linq: the text's words, joined without its pictures, are longer than 10,000 characters",
    );
  }
  if (pictures > MAX_MEDIA) {
    throw new DefiniteFailure("not sent to Linq: more than 40 attachments");
  }
  if (media.some((url) => !url.startsWith("https://"))) {
    throw new DefiniteFailure("not sent to Linq: an attachment's address is not https");
  }
  if (!E164.test(to)) {
    throw new DefiniteFailure("not sent to Linq: the recipient's number is not E.164");
  }
}

/**
 * Refuses, before sending, a text that would ask Linq to override an opt-out and carries a
 * picture. The override is for one request (LINQ_OPTED_OUT): a text with a picture can be
 * followed by a second request with its words alone, and the override must never be asked for
 * twice for one opt-out. The confirmation it is for is words alone.
 */
function refuseOverrideWithPictures(parts: readonly OutboundPart[], override: boolean): void {
  if (override && parts.some(isPicturePart)) {
    throw new DefiniteFailure(
      "not sent to Linq: a text that answers an opt-out may not carry a picture",
    );
  }
}

/**
 * The second request after a refusal of the first, or undefined when none may be made. One is
 * made only when Linq definitely refused (a LinqRefusal, so nothing was queued) with a code of
 * PICTURE_REFUSALS, the text had a picture, and the words alone, under the longer key, pass
 * every check the first request passed. An unknown outcome is never a LinqRefusal.
 */
function wordsOnlyRetry(
  error: unknown,
  parts: readonly WirePart[],
  idempotencyKey: string,
  to: string,
): { parts: WirePart[]; key: string; refusal: ProviderRefusal } | undefined {
  if (
    // A recipient's opt-out is final for the send: nothing follows it, as words or otherwise.
    error instanceof RecipientOptedOut ||
    !(error instanceof LinqRefusal) ||
    !PICTURE_REFUSALS.includes(error.code) ||
    !parts.some((part) => part.type === "media")
  ) {
    return undefined;
  }
  const words = withoutPictures(parts);
  const key = `${idempotencyKey}${WITHOUT_PICTURES_KEY_SUFFIX}`;
  try {
    // The key's length among them: past 255 characters, no second request is made.
    refuseBeforeSending(words, true, key, to);
  } catch {
    return undefined;
  }
  return {
    parts: words,
    key,
    refusal: {
      status: error.status,
      code: error.code,
      ...(error.traceId ? { traceId: error.traceId } : {}),
    },
  };
}

/**
 * A part as it goes to Linq: words, a picture by address, or a picture Linq already holds from
 * its pre-upload, named by the attachment id Linq gave it.
 */
type WirePart =
  | { type: "text"; value: string }
  | { type: "media"; url: string }
  | { type: "media"; attachmentId: string };

/** How long the pictures of one text may take to fetch and upload, together. */
export const LINQ_PREPARE_MS = 15_000;

/** How many pictures of one text are fetched and uploaded at once. */
export const LINQ_PICTURES_AT_ONCE = 3;

/**
 * The most pictures one text prepares: a text with cars carries at most ten of them
 * (MessagePayload.cars, src/actions/payloads.ts) and each card at most one photo. A picture past
 * these is left out, never fetched or uploaded ("too_many").
 */
export const LINQ_PICTURES_PER_TEXT = 10;

/** How long the one request to delete a picture uploaded to Linq may take. */
export const LINQ_DELETE_TIMEOUT_MS = 10_000;

/** The most of Linq's answer to a pre-upload that is read; its documented answer is a few hundred bytes. */
const UPLOAD_ANSWER_MAX = 16 * 1024;

/**
 * An answer's body as text, read up to `max` bytes, or undefined when it is longer or came
 * compressed. One that says it is longer is not read at all; one that
 * says nothing is read only up to the limit, and the rest is cancelled. Decoded as response.text()
 * decodes it. A failure while reading is thrown, as response.text() throws it.
 */
async function readAnswer(response: Response, max: number): Promise<string | undefined> {
  const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase();
  const length = Number(response.headers.get("content-length") ?? Number.NaN);
  if ((encoding !== "" && encoding !== "identity") || length > max) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Runs work at most `most` at a time, in the order it was asked for. A finished piece of work
 * hands its place straight to the next waiting one.
 */
function atMost(most: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running < most) {
      running += 1;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        running -= 1;
      }
    }
  };
}

/**
 * Linq's pre-upload, from its published API contract read on 2026-12-04 (POST /v3/attachments,
 * RequestUploadRequest and RequestUploadResult): JSON with the file's name, its content type and
 * its size, answered with an attachment id (a UUID), a presigned `upload_url` the bytes are PUT
 * to with `required_headers` "exactly as returned", for 15 minutes, and `http_method` always PUT.
 * Its errors are 400, 401 and 500, and no idempotency key is documented for it. Only the fields
 * read here are read.
 */
const UploadAnswer = z.object({
  attachment_id: z.string().regex(UUID),
  upload_url: z.string(),
  http_method: z.literal("PUT"),
  required_headers: z.record(z.string(), z.string()),
});

/**
 * The headers of Linq's `required_headers` this file will send, lower-cased: the two its contract
 * shows, and the S3 headers a presigned request can be signed with. Any other name is not sent
 * and the picture is left out. Content-Length is never set here: the transport sets it from the
 * body, whose length is checked against Linq's value first.
 */
function uploadHeaderAllowed(name: string): boolean {
  return /^(content-type|content-length|x-amz-[a-z0-9-]{1,64})$/.test(name.toLowerCase());
}

/** A file name code may give Linq for a picture: our own, plain, with no path in it. */
const PICTURE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The host name of a picture's address, or undefined when it has none to keep. */
function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return /^[a-z0-9.-]{1,253}$/.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

/** A request Linq took, as the send reports it: the message's id, and the chat's health if read. */
function taken(answer: { id: string; health: ChatHealth | undefined }): SendResult {
  return { providerRef: answer.id, ...(answer.health ? { chatHealth: answer.health } : {}) };
}

/** The attachment ids of a request's parts, each once (cards that share a photo share its id). */
function attachmentsIn(parts: readonly WirePart[]): string[] {
  return [...new Set(parts.flatMap((part) => ("attachmentId" in part ? [part.attachmentId] : [])))];
}

export interface LinqMessagingOptions {
  apiKey: string;
  /** Our line's number, E.164. */
  fromNumber: string;
  /** Defaults to https://api.linqapp.com/api/partner */
  baseUrl?: string;
  timeoutMs?: number;
  /** Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
  /**
   * A monotonic clock in milliseconds, read for the send's one time limit. Defaults to
   * performance.now. Tests pass their own.
   */
  now?: () => number;
  /**
   * Set (PHOTO_DELIVERY=upload, the default with Linq's settings), every picture by address is
   * fetched by this source and handed to Linq through its pre-upload, and Linq never fetches an
   * address of ours. Left out (PHOTO_DELIVERY=link), a picture by address goes to Linq as its
   * address, as it always did. A picture given as bytes is uploaded either way.
   */
  pictures?: PictureSource | undefined;
  /** How long the pictures of one text may take, together. Defaults to LINQ_PREPARE_MS. */
  prepareMs?: number;
  /**
   * Looks up the host of the presigned address a picture's bytes are PUT to. Defaults to the
   * system's lookup. Tests pass their own, so nothing reaches the network.
   */
  uploadLookup?: SiteLookup;
  /**
   * Makes the one PUT of a picture's bytes to the checked address of the presigned host
   * (src/dealers/site-net.ts). Defaults to the pinned transport. Tests pass their own.
   */
  uploadFetch?: SiteFetch;
}

export class LinqMessaging implements MessagingAdapter {
  readonly name = "linq";
  /**
   * Linq's sending guide: "If a message with the same key has already been processed, the
   * API returns the original response instead of sending again."
   *
   * Not documented: how long a key is remembered, and whether it is scoped to the account,
   * the line or the chat. So a repeat long after the first try is not covered by that
   * sentence. Nothing in the code reads this flag today: an unknown outcome is never retried.
   */
  readonly idempotent = true;

  private readonly base: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: LinqMessagingOptions) {
    this.base = (options.baseUrl ?? LINQ_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.url = `${this.base}/v3/chats`;
    // The outbox gives every provider 60 seconds and then records "unknown". This stops the
    // request just inside that, so no request is still running after the verdict.
    this.timeoutMs = options.timeoutMs ?? 55_000;
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => performance.now());
    this.prepareMs = options.prepareMs ?? LINQ_PREPARE_MS;
    this.uploadLookup = options.uploadLookup ?? systemLookup;
    this.uploadFetch = options.uploadFetch ?? pinnedFetch;
  }

  private readonly prepareMs: number;
  private readonly uploadLookup: SiteLookup;
  private readonly uploadFetch: SiteFetch;

  /**
   * One message request, and a second only in one case: Linq definitely refused the first,
   * so nothing of it was queued, with a code that can be a refusal of its pictures
   * (PICTURE_REFUSALS), and the text had at least one. The second carries the text's words
   * alone (withoutPictures) under its own key, the text's key with
   * WITHOUT_PICTURES_KEY_SUFFIX, and its outcome is the send's: a text Linq took that way
   * comes back with `picturesLeftOut`, and a refusal or an unknown outcome of it is reported as
   * any other. After an unknown outcome nothing is sent again, ever (AGENTS.md, rule 3), and
   * after a refusal because the recipient opted out (RecipientOptedOut) nothing is either.
   *
   * A text that confirms the buyer's opt-out (`confirmsOptOut`) is one request that asks Linq to
   * override the block, and is refused before sending if it carries a picture.
   *
   * A DefiniteFailure means Linq refused, or the message was never offered to it. Any other
   * error means the outcome is unknown.
   *
   * No error from here carries words that Linq or anything else on the way wrote: only
   * fixed wording, the HTTP status, Linq's numeric code and Linq's id for the request in the
   * one shape traceIdOf keeps, when it is nothing that was sent. An answer can repeat what it
   * was sent, an approval link included.
   */
  async send(message: OutboundMessage, idempotencyKey: string): Promise<SendResult> {
    // Given parts are sent exactly as given, in their order. Without them the text is its
    // body and then every picture, in the order given, so the pictures reach the buyer in
    // the order of the text's lines.
    const parts: OutboundPart[] = message.parts ?? [
      { type: "text", value: message.body },
      ...(message.media ?? []).map((entry) => ({ type: "media" as const, url: entry.url })),
    ];
    refuseBeforeSending(parts, message.parts !== undefined, idempotencyKey, message.to);
    const override = message.confirmsOptOut === true;
    refuseOverrideWithPictures(parts, override);

    // Taken once, when the send starts, so the second request can never restart the limit.
    const deadline = this.now() + this.timeoutMs;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Ends the wait even if the transport ignores the abort signal. One limit for the whole
    // send, the second request included, so that nothing is still running when the outbox's
    // own limit gives its verdict.
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, this.timeoutMs);
    });
    // It is raced against each request below. Between two requests nothing is listening,
    // and a rejection nobody is listening to must not count as an unhandled one.
    tooLong.catch(() => {});
    // Every body this send has made, so that a trace id in the second request's answer is
    // checked against the first request's body as well as its own (traceIdOf).
    const bodies: string[] = [];
    const post = (sent: WirePart[], key: string, withOverride: boolean) =>
      this.post(message.to, sent, key, withOverride, abort.signal, tooLong, bodies);
    // Every picture Linq made an attachment for in this send, and those of them in the request
    // that went out or may have: the rest went out in nothing and can be deleted at once.
    const created: string[] = [];
    let atRisk: string[] = [];
    const uploads = (): { uploads?: SendUploads } =>
      created.length === 0
        ? {}
        : {
            uploads: {
              used: [...atRisk],
              unused: created.filter((id) => !atRisk.includes(id)),
            },
          };
    try {
      // Before the one message request: each picture to be uploaded is fetched and handed to
      // Linq, side by side, inside one limit; one that cannot be is left out, with its words
      // kept, and never tried again. A text is never refused for a picture.
      const prepared = await this.prepare(parts, abort.signal, created);
      const notSent = prepared.leftOut.length > 0 ? { picturesNotSent: prepared.leftOut } : {};
      const wire = prepared.parts;
      // Past the limit already, the text's request is not started: nothing of it has gone out.
      // The clock is read as well as the timer's flag, as before the second request below.
      if (abort.signal.aborted || this.now() >= deadline) {
        throw new DefiniteFailure(
          "not sent to Linq: the send's time limit passed before the text's request was made",
        );
      }
      try {
        atRisk = attachmentsIn(wire);
        // The override, when asked for, goes on this first request and on no other.
        return { ...taken(await post(wire, idempotencyKey, override)), ...notSent, ...uploads() };
      } catch (error) {
        // A definite refusal queued nothing: the first request's pictures went out in nothing.
        if (error instanceof DefiniteFailure) {
          atRisk = [];
        }
        const words = wordsOnlyRetry(error, wire, idempotencyKey, message.to);
        // Past the limit already, a second request could not be answered, and it is not
        // made: the first refusal stands, and nothing went out. The clock is read as well as
        // the timer's flag, because a late event loop can bring this line past the limit
        // before the timer has run.
        if (!words || abort.signal.aborted || this.now() >= deadline) {
          throw error;
        }
        // Never with the override: a text that asks for it has no picture, so it never gets
        // here, and the override is asked for once for one opt-out. It carries no picture.
        return {
          ...taken(await post(words.parts, words.key, false)),
          picturesLeftOut: words.refusal,
          ...notSent,
          ...uploads(),
        };
      }
    } catch (error) {
      // The outbox deletes them: at once those in no request that went out, the rest later.
      throw withUploads(error, uploads().uploads);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One request to POST /v3/chats, and what Linq's answer means (see send): the message's id,
   * and the chat's health when the answer carried one that reads whole.
   */
  private async post(
    to: string,
    parts: WirePart[],
    idempotencyKey: string,
    overrideOptOut: boolean,
    signal: AbortSignal,
    tooLong: Promise<never>,
    bodies: string[],
  ): Promise<{ id: string; health: ChatHealth | undefined }> {
    // message.channel is not sent. Linq picks iMessage, then RCS, then SMS by itself, and
    // its preferred_service field is deprecated.
    const request = JSON.stringify({
      from: this.options.fromNumber,
      to: [to],
      // Only on the one text that confirms the buyer's opt-out (OutboundMessage.confirmsOptOut).
      // Its place beside `message` is this file's reading, not Linq's word: see the notice above.
      ...(overrideOptOut ? { override_optout: true } : {}),
      // Each part rebuilt with only the fields Linq reads, so nothing else a caller put on
      // one is sent.
      message: {
        // A picture is its address or the attachment id Linq gave it, never both (MediaPart:
        // "Either `url` or `attachment_id` must be provided, but not both").
        parts: parts.map((part) =>
          part.type === "text"
            ? { type: "text", value: part.value }
            : "attachmentId" in part
              ? { type: "media", attachment_id: part.attachmentId }
              : { type: "media", url: part.url },
        ),
        idempotency_key: idempotencyKey,
      },
    });
    bodies.push(request);

    let status: number;
    let text: string;
    let traceHeader: string | null;
    try {
      // The signal stays live until the body has been read, so the timeout covers both.
      [status, text, traceHeader] = await Promise.race([
        this.fetch(this.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: request,
          redirect: "error",
          signal,
        }).then(
          async (response) =>
            // Read whole, not through readAnswer: the tests that pin how an answer is classified
            // hand over answers that are only a status and text(), which readAnswer cannot read.
            [response.status, await response.text(), traceHeaderOf(response)] as const,
        ),
        tooLong,
      ]);
    } catch {
      // The transport's own error is not passed on: it is not ours to vouch for. The
      // request may have reached Linq all the same.
      throw new Error(
        signal.aborted
          ? "Linq did not answer in time, so it is not known whether the text went out"
          : "the request to Linq failed on the way, so it is not known whether the text went out",
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }

    if (status >= 200 && status < 300) {
      const id = SentMessage.safeParse(body);
      // Our own key, if it has a UUID's shape, could come back in the id's place.
      if (
        !id.success ||
        id.data.chat.message.id.toLowerCase() === this.options.apiKey.toLowerCase()
      ) {
        throw new Error(
          `Linq answered HTTP ${status} without a message id in the form of a UUID, so the text probably went out and cannot be matched`,
        );
      }
      if (isRecord(body) && (body.success === false || (body.error ?? null) !== null)) {
        throw new Error(
          `Linq answered HTTP ${status} with a message id and an error together, so it is not known whether the text went out`,
        );
      }
      // Accepted by Linq. Whether it was delivered arrives later, by webhook. The chat's health
      // is read from the same answer, by Linq's documentation "always present", and its absence
      // or an unreadable one changes nothing about the send.
      return {
        id: id.data.chat.message.id,
        health:
          isRecord(body) && isRecord(body.chat)
            ? readLinqHealth(body.chat.health_status)
            : undefined,
      };
    }

    // An answer that refuses and names a message at once contradicts itself: the message it
    // names may be queued. It is never taken for a refusal, so nothing is sent after it.
    if (SentMessage.safeParse(body).success) {
      throw new Error(
        `Linq answered HTTP ${status} with an error and a message id together, so it is not known whether the text went out`,
      );
    }
    // Linq's id for this request, kept with the refusal so that it can be looked up with Linq.
    const traceId = traceIdOf(body, traceHeader, bodies, this.options.apiKey);
    const refusal = Refusal.safeParse(body);
    // A refusal is believed only when everything about it agrees: Linq's whole error body,
    // the same status inside it, and a code its docs give for that status.
    if (
      refusal.success &&
      refusal.data.error.status === status &&
      REFUSALS[status]?.includes(refusal.data.error.code)
    ) {
      if (status === LINQ_OPTED_OUT.status && refusal.data.error.code === LINQ_OPTED_OUT.code) {
        throw new RecipientOptedOut(
          refusalText(status, refusal.data.error.code, traceId),
          status,
          refusal.data.error.code,
        );
      }
      throw new LinqRefusal(status, refusal.data.error.code, traceId);
    }
    // Everything else leaves it open. 404 can be a reused key whose message was deleted,
    // 409 a chat that a concurrent request is still creating, a 5xx a failure part-way,
    // and a malformed or contradictory answer may not be Linq's at all. Its trace id is kept
    // too, under the same test, so that Linq can say what became of it.
    const code = linqCodeOf(body);
    const numbers = [
      ...(code !== undefined ? [`Linq code ${code}`] : []),
      ...(traceId ? [`Linq trace ${traceId}`] : []),
    ];
    throw new Error(
      `HTTP ${status} is not a clear refusal by Linq, so it is not known whether the text went out${
        numbers.length > 0 ? ` (${numbers.join(", ")})` : ""
      }`,
    );
  }

  /**
   * The parts as they go to Linq, and the pictures left out before the send. Words go as they
   * are. A picture by address goes as its address unless a picture source was given; then it is
   * fetched by that source and uploaded. A picture given as bytes is uploaded. The pictures to be
   * fetched or uploaded are worked on LINQ_PICTURES_AT_ONCE at a time, at most
   * LINQ_PICTURES_PER_TEXT of them (any after those is left out as "too_many"), inside one limit
   * of `prepareMs` (and the send's own signal): one not ready by then is left out as timed out,
   * and its work is aborted or never started. A picture left out is taken out of the text with its words kept, joined
   * to their neighbours (dropPictures). Each picture is fetched once and uploaded once, never
   * again, whatever came of it, and an address several cards name is one picture: fetched and
   * uploaded once, its attachment shared by every card that names it, and reported once when it
   * is left out. Nothing of a picture outlives the send: its bytes are held in
   * memory only until its upload ends.
   */
  private async prepare(
    parts: readonly OutboundPart[],
    signal: AbortSignal,
    created: string[],
  ): Promise<{ parts: WirePart[]; leftOut: PictureLeftOut[] }> {
    const source = this.options.pictures;
    const work = parts.some(
      (part) => part.type === "picture" || (part.type === "media" && source !== undefined),
    );
    if (!work) {
      return {
        parts: parts.map((part) =>
          part.type === "text"
            ? { type: "text", value: part.value }
            : { type: "media", url: (part as { url: string }).url },
        ),
        leftOut: [],
      };
    }
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        stop.abort();
        resolve("late");
      }, this.prepareMs);
    });
    type Ready = { ok: true; part: WirePart } | { ok: false; leftOut: PictureLeftOut };
    let number = 0;
    const limit = atMost(LINQ_PICTURES_AT_ONCE);
    // One piece of work for each picture, and only one for an address however many of the text's
    // cards name it: the photo is fetched and uploaded once, and its cards share the attachment.
    const shared = new Map<string, Promise<Ready>>();
    try {
      const tasks = parts.map((part): Promise<Ready> | undefined => {
        if (part.type === "text") {
          return undefined;
        }
        if (part.type === "media" && source === undefined) {
          return Promise.resolve({ ok: true, part: { type: "media", url: part.url } });
        }
        const known = part.type === "media" ? shared.get(part.url) : undefined;
        if (known !== undefined) {
          return known;
        }
        number += 1;
        const nth = number;
        const work: Promise<Ready> =
          nth > LINQ_PICTURES_PER_TEXT
            ? Promise.resolve({ ok: false, leftOut: { cause: "too_many" } })
            : // A picture whose turn comes after the limit has passed is not started.
              limit(
                (): Promise<Ready> =>
                  stop.signal.aborted
                    ? Promise.resolve({ ok: false, leftOut: { cause: "timed_out" } })
                    : this.pictureFor(part, nth, source, stop.signal, created),
              ).catch((): Ready => ({ ok: false, leftOut: { cause: "upload_unknown" } }));
        const task = Promise.race([work, late]).then(
          (outcome): Ready =>
            outcome === "late" || stop.signal.aborted
              ? { ok: false, leftOut: { cause: "timed_out" } }
              : outcome,
        );
        if (part.type === "media") {
          shared.set(part.url, task);
        }
        return task;
      });
      const ready = await Promise.all(tasks);
      // A picture left out is reported once, with the host of its address, however many cards
      // named it.
      const reported = new Set<Promise<Ready>>();
      const leftOut: PictureLeftOut[] = [];
      const wire = parts.map((part, index): WirePart => {
        const outcome = ready[index];
        const task = tasks[index];
        if (part.type === "text" || outcome === undefined || task === undefined) {
          return { type: "text", value: (part as { value: string }).value };
        }
        if (!outcome.ok && !reported.has(task)) {
          reported.add(task);
          const host = part.type === "media" ? hostOf(part.url) : undefined;
          leftOut.push(
            host && !outcome.leftOut.host ? { ...outcome.leftOut, host } : outcome.leftOut,
          );
        }
        return outcome.ok ? outcome.part : { type: "media", url: "" };
      });
      return {
        parts: dropPictures(wire, (_, index) => ready[index]?.ok === true),
        leftOut,
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * One picture made ready for Linq: fetched by the source when it is a picture by address, held
   * to the type its own bytes say and to PICTURE_MAX_BYTES, and uploaded. Never throws for
   * anything a host or Linq does.
   */
  private async pictureFor(
    part: Exclude<OutboundPart, { type: "text" }>,
    number: number,
    source: PictureSource | undefined,
    signal: AbortSignal,
    created: string[],
  ): Promise<{ ok: true; part: WirePart } | { ok: false; leftOut: PictureLeftOut }> {
    let bytes: Uint8Array;
    let filename: string;
    if (part.type === "media") {
      if (!source) {
        return { ok: true, part: { type: "media", url: part.url } };
      }
      const fetched = await source.bytesOf(part.url, signal);
      if (!fetched.ok) {
        return fetched;
      }
      bytes = fetched.bytes;
      filename = `photo-${number}${PICTURE_ENDING[fetched.contentType]}`;
    } else {
      bytes = part.bytes;
      filename = PICTURE_FILENAME.test(part.filename)
        ? part.filename
        : `picture-${number}${PICTURE_ENDING[part.contentType] ?? ""}`;
    }
    if (bytes.byteLength === 0 || bytes.byteLength > PICTURE_MAX_BYTES) {
      return { ok: false, leftOut: { cause: "too_large" } };
    }
    // The type is the bytes' own, whatever the caller or the host said.
    const contentType = pictureTypeOf(bytes);
    if (contentType === undefined) {
      return { ok: false, leftOut: { cause: "not_a_type" } };
    }
    const uploaded = await this.upload(bytes, contentType, filename, signal, created);
    return uploaded.ok
      ? { ok: true, part: { type: "media", attachmentId: uploaded.attachmentId } }
      : uploaded;
  }

  /**
   * Linq's pre-upload of one picture: POST /v3/attachments with its name, type and size, then one
   * PUT of its bytes to the presigned address Linq gave, with the headers Linq requires. Each is
   * made once: Linq documents no idempotency key for the first, and a picture whose upload was
   * refused or whose outcome is not known is left out, never uploaded again. A refusal is Linq's
   * error body with the same status (400 or 401), kept as its status, its code and its trace id by
   * the same tests as a text's refusal; everything else is unknown. NEVER RUN against Linq.
   */
  private async upload(
    bytes: Uint8Array,
    contentType: PictureType,
    filename: string,
    signal: AbortSignal,
    created: string[],
  ): Promise<{ ok: true; attachmentId: string } | { ok: false; leftOut: PictureLeftOut }> {
    const unknown = (status?: number): { ok: false; leftOut: PictureLeftOut } => ({
      ok: false,
      leftOut: { cause: "upload_unknown", ...(status !== undefined ? { status } : {}) },
    });
    const request = JSON.stringify({
      filename,
      content_type: contentType,
      size_bytes: bytes.byteLength,
    });
    let status: number;
    let text: string | undefined;
    let traceHeader: string | null;
    try {
      [status, text, traceHeader] = await this.fetch(`${this.base}/v3/attachments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          "Content-Type": "application/json",
          // A compressed answer is not read: its size is not the size of what it holds.
          "Accept-Encoding": "identity",
        },
        body: request,
        redirect: "error",
        signal,
      }).then(
        async (response) =>
          [
            response.status,
            await readAnswer(response, UPLOAD_ANSWER_MAX),
            traceHeaderOf(response),
          ] as const,
      );
    } catch {
      return unknown();
    }
    if (text === undefined) {
      // Too long to read, or compressed: nothing in it is taken for an answer.
      return unknown(status);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (status < 200 || status >= 300) {
      const refusal = Refusal.safeParse(body);
      const code = linqCodeOf(body);
      if (
        refusal.success &&
        refusal.data.error.status === status &&
        (status === 400 || status === 401) &&
        code !== undefined
      ) {
        const traceId = traceIdOf(body, traceHeader, [request], this.options.apiKey);
        return {
          ok: false,
          leftOut: { cause: "upload_refused", status, code, ...(traceId ? { traceId } : {}) },
        };
      }
      return unknown(status);
    }
    const answer = UploadAnswer.safeParse(body);
    if (!answer.success) {
      return unknown(status);
    }
    // Linq has made the attachment, whatever comes of the PUT: it is listed so that it is deleted.
    const attachmentId = answer.data.attachment_id.toLowerCase();
    created.push(attachmentId);
    if (!isHttpsWithHost(answer.data.upload_url)) {
      return unknown(status);
    }
    // The presigned address is held to the public web as a dealer's photo is (rule 8): https on
    // the default port, no credentials, a public host name. Its length is not held to 500
    // characters, since a presigned address carries its signature in the query.
    const target = new URL(answer.data.upload_url);
    if (
      target.username !== "" ||
      target.password !== "" ||
      target.port !== "" ||
      !isPublicHost(target.hostname)
    ) {
      return unknown(status);
    }
    // The headers exactly as Linq requires them, but only of the kinds a presigned PUT is signed
    // with, and only when they say what this picture is.
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(answer.data.required_headers)) {
      const lower = name.toLowerCase();
      if (!uploadHeaderAllowed(lower) || /[\r\n]/.test(value)) {
        return unknown(status);
      }
      if (lower === "content-type" && value !== contentType) {
        return unknown(status);
      }
      if (lower === "content-length") {
        if (value !== String(bytes.byteLength)) {
          return unknown(status);
        }
        continue;
      }
      headers[name] = value;
    }
    // Every address the host leads to must be public, and the PUT is made once to the first of
    // them, with the host's own name for TLS, and follows no redirect (src/dealers/site-net.ts).
    // The lookup cannot be cancelled: node:dns/promises' lookup takes no signal, so one that hangs
    // runs on in the background after the picture is left out as not ready in time.
    let found: readonly { address: string; family: 4 | 6 }[];
    try {
      found = await this.uploadLookup(target.hostname);
    } catch {
      return unknown();
    }
    const pinned = found[0];
    if (
      signal.aborted ||
      pinned === undefined ||
      !found.every((entry) => isPublicAddress(entry.address))
    ) {
      return unknown();
    }
    let putStatus: number;
    try {
      const response = await this.uploadFetch(
        target.href,
        { method: "PUT", headers, body: bytes, signal },
        pinned,
      );
      putStatus = response.status;
      // The answer's body is not needed: none of it is read, and the connection is let go.
      await response.release();
    } catch {
      return unknown();
    }
    if (putStatus >= 200 && putStatus < 300) {
      return { ok: true, attachmentId };
    }
    return putStatus >= 400 && putStatus < 500
      ? { ok: false, leftOut: { cause: "upload_refused", status: putStatus } }
      : unknown(putStatus);
  }

  /**
   * NEVER RUN against Linq. Deletes one picture this adapter uploaded:
   * DELETE /v3/attachments/{attachmentId} (Linq's API contract, "Deleting an Attachment", read
   * 2026-12-04: 204 deleted; 404 "does not exist or is not owned by your account"; 400 not a UUID;
   * 401; 500). One request and never a second, whatever came of it (AGENTS.md, rule 3), inside
   * LINQ_DELETE_TIMEOUT_MS. 204: deleted. 404 with Linq's whole error body for that status: Linq
   * has no such attachment for this account, so it is gone already. Any other 4xx with Linq's
   * whole error body for its status: refused. Everything else, a 5xx included, is unknown. Kept
   * of an answer: its status, Linq's code and Linq's id for the request (traceIdOf); never words.
   * Never throws.
   */
  async deleteUpload(attachmentId: string): Promise<UploadDeletion> {
    // The id goes into the path, so nothing but a UUID is ever put there. Every stored id is one
    // (picture_uploads.attachment_id is a uuid), so this asks nothing and says nothing is known.
    if (!UUID.test(attachmentId)) {
      return { outcome: "unknown" };
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, LINQ_DELETE_TIMEOUT_MS);
    });
    tooLong.catch(() => {});
    const path = `/v3/attachments/${attachmentId.toLowerCase()}`;
    let status: number;
    let text: string | undefined;
    let traceHeader: string | null;
    try {
      [status, text, traceHeader] = await Promise.race([
        this.fetch(`${this.base}${path}`, {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            "Accept-Encoding": "identity",
          },
          redirect: "error",
          signal: abort.signal,
        }).then(
          async (response) =>
            [
              response.status,
              response.status === 204 ? "" : await readAnswer(response, UPLOAD_ANSWER_MAX),
              traceHeaderOf(response),
            ] as const,
        ),
        tooLong,
      ]);
    } catch {
      return { outcome: "unknown" };
    } finally {
      clearTimeout(timer);
    }
    if (status === 204) {
      return { outcome: "deleted" };
    }
    let body: unknown;
    try {
      body = text === undefined ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    const code = linqCodeOf(body);
    const traceId = traceIdOf(body, traceHeader, [path], this.options.apiKey);
    const numbers = {
      ...(code !== undefined ? { code } : {}),
      ...(traceId ? { traceId } : {}),
    };
    const refusal = Refusal.safeParse(body);
    const clear = refusal.success && refusal.data.error.status === status;
    if (clear && status === 404) {
      return { outcome: "gone" };
    }
    if (clear && status >= 400 && status < 500) {
      return { outcome: "refused", status, ...numbers };
    }
    return { outcome: "unknown", status, ...numbers };
  }

  /**
   * NEVER RUN against Linq. Shares the line's contact card into one chat:
   * POST /v3/chats/{chatId}/share_contact_card, with no body. Linq's guide: "A contact
   * card exists for the chat's from number", "The chat is an iMessage conversation" and
   * "There is at least one prior outbound message in the chat". The caller sees to the
   * last two. One request and never a second, with the same rule for errors as send: fixed
   * wording, the status and Linq's code only.
   */
  async shareContactCard(chatId: string): Promise<void> {
    // The id goes into the path, so nothing but a UUID is ever put there.
    if (!UUID.test(chatId)) {
      throw new DefiniteFailure("not sent to Linq: the chat id is not a UUID");
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("timed out"));
      }, this.timeoutMs);
    });
    let status: number;
    let text: string;
    try {
      [status, text] = await Promise.race([
        this.fetch(`${this.url}/${chatId.toLowerCase()}/share_contact_card`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.options.apiKey}` },
          redirect: "error",
          signal: abort.signal,
        }).then(async (response) => [response.status, await response.text()] as const),
        tooLong,
      ]);
    } catch {
      throw new Error(
        abort.signal.aborted
          ? "Linq did not answer in time, so it is not known whether the contact card was shared"
          : "the request to Linq failed on the way, so it is not known whether the contact card was shared",
      );
    } finally {
      clearTimeout(timer);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (status >= 200 && status < 300) {
      if (isRecord(body) && (body.success === false || (body.error ?? null) !== null)) {
        throw new Error(
          `Linq answered HTTP ${status} with an error, so it is not known whether the contact card was shared`,
        );
      }
      return;
    }
    const refusal = Refusal.safeParse(body);
    if (
      refusal.success &&
      refusal.data.error.status === status &&
      CARD_REFUSALS[status]?.includes(refusal.data.error.code)
    ) {
      throw new DefiniteFailure(
        `Linq refused to share the contact card: HTTP ${status}, Linq code ${refusal.data.error.code}`,
      );
    }
    const code = linqCodeOf(body);
    throw new Error(
      `HTTP ${status} is not a clear refusal by Linq, so it is not known whether the contact card was shared${
        code !== undefined ? ` (Linq code ${code})` : ""
      }`,
    );
  }
}

/**
 * The answers that prove Linq turned a share of the contact card down, from the reference
 * page of POST /v3/chats/{chatId}/share_contact_card, read on 2026-11-15. A 404 with 2012
 * is "Contact card not found": no active card is set up for the line. 5xx stays "unknown".
 */
const CARD_REFUSALS: Readonly<Record<number, readonly number[]>> = {
  401: [2004],
  403: [2005],
  404: [2001, 2012],
  429: [1007], // "at most 1 share per chat every 5 minutes"
};

// The id is stored as the action's reference and the message's external id. Only a UUID
// is taken, so that nothing an answer echoes (a link, the buyer's text) can be stored through it.
const SentMessage = z.object({
  chat: z.object({ message: z.object({ id: z.string().regex(UUID) }) }),
});

/**
 * Linq's error body with every field its schema requires. The message and the doc
 * address must be there and are never repeated. Which codes count is in REFUSALS.
 */
const Refusal = z.object({
  success: z.literal(false),
  error: z.object({
    status: z.number(),
    code: z.number(),
    message: z.string(),
    doc_url: z.string(),
  }),
});

/**
 * The key bytes of a webhook signing secret: "whsec_" and then base64. Throws, naming only
 * the setting and never its value, when it is not in that form.
 */
export function decodeLinqSecret(secret: string): Buffer {
  const encoded = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = BASE64.test(encoded) ? Buffer.from(encoded, "base64") : undefined;
  if (!key || key.length < 16) {
    throw new Error(
      "LINQ_WEBHOOK_SECRET must be whsec_ followed by base64 of at least 16 bytes, as Linq returned it",
    );
  }
  return key;
}

export interface LinqSignatureInput {
  secret: string;
  /** The webhook-id header. */
  id: string | undefined;
  /** The webhook-timestamp header: unix seconds. */
  timestamp: string | undefined;
  /** The webhook-signature header: one or more "v1,<base64>" entries, space-separated. */
  signature: string | undefined;
  /** The body exactly as received. */
  body: Uint8Array;
  now: Date;
}

/**
 * Checks a delivery against Linq's signing secret, by the Standard Webhooks scheme. Linq's
 * older X-Webhook-Signature header is not accepted: it is deprecated and how its key is
 * encoded is not documented.
 */
export function verifyLinqSignature(
  input: LinqSignatureInput,
): { ok: true } | { ok: false; reason: string } {
  const { id, timestamp, signature } = input;
  if (!id || !timestamp || !signature) {
    return { ok: false, reason: "a signature header is missing" };
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) {
    return { ok: false, reason: "the timestamp is not unix seconds" };
  }
  // Linq documents only "older than 5 minutes". A timestamp from the future is refused by
  // the same margin, so a captured delivery cannot be given a longer life.
  const apart = Math.abs(input.now.getTime() / 1000 - Number(timestamp));
  if (!(apart <= LINQ_TIMESTAMP_TOLERANCE_SECONDS)) {
    return { ok: false, reason: "the timestamp is too far from now" };
  }
  let key: Buffer;
  try {
    key = decodeLinqSecret(input.secret);
  } catch {
    return { ok: false, reason: "the signing secret is not usable" };
  }
  // Over the bytes as they arrived. Decoding the body to text and back could change them.
  const expected = createHmac("sha256", key)
    .update(Buffer.from(`${id}.${timestamp}.`, "utf8"))
    .update(input.body)
    .digest();
  const entries = signature
    .split(" ")
    .filter((entry) => entry.length > 0)
    .slice(0, MAX_SIGNATURES);
  for (const entry of entries) {
    if (!entry.startsWith("v1,")) {
      continue;
    }
    const encoded = entry.slice(3);
    if (!BASE64.test(encoded)) {
      continue;
    }
    const given = Buffer.from(encoded, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "no signature matched" };
}

export type LinqEvent = (
  | {
      kind: "message";
      event: ReceivedEvent;
      /** How many attachments the message had. Nothing of them is fetched or stored. */
      attachments: number;
    }
  | {
      kind: "ignored";
      reason: string;
      /** Set for message.failed, when both are in a form that is safe to log. */
      failed?: { messageId: string; code: number };
      /**
       * Linq's id for a text of ours whose delivery is settled: delivered (message.delivered), or
       * failed with a code that says it will not arrive (any but LINQ_MAY_STILL_ARRIVE). The pictures
       * it carried are then deleted at Linq (docs/listings.md, "Photos sent as bytes").
       */
      settled?: string;
    }
  | { kind: "unreadable"; reason: string; eventId: string }
) & {
  /**
   * The chat's health the delivery carried, read whole (webhookHealth), whatever its event type:
   * a message.sent or message.delivered that is otherwise ignored still gives it.
   */
  health?: LinqHealthReading;
};

type ReceivedEvent = z.infer<typeof MessageReceived>;

const Handle = z.object({ handle: z.string(), is_me: z.boolean().nullish() });

/** message.received in the 2026-02-03 layout. Fields this file does not use are left out. */
const ReceivedData = z.object({
  // Linq's ids are UUIDs. Anything else is not stored as an event's id.
  id: z.string().regex(PLAIN_ID),
  direction: z.string(),
  sender_handle: Handle,
  parts: z.array(z.looseObject({ type: z.string() })),
  service: z.enum(["iMessage", "SMS", "RCS"]),
  chat: z.object({
    // Used only for sharing the contact card. Never required: a text without it is still the buyer's.
    id: z.unknown().optional(),
    is_group: z.boolean().nullish(),
    owner_handle: Handle.nullish(),
  }),
  // Read only for a message recovered late, by readSentAt, which takes any value: a sending time
  // that is not text must not make the whole delivery unreadable and the buyer's words with it.
  sent_at: z.unknown().optional(),
  reconciled_at: z.unknown().optional(),
});

/**
 * The one code of a message.failed after which the text may still arrive (Linq's API contract,
 * message.failed, read 2026-12-04: "4006 if it may still arrive, never on SMS; a later
 * `message.delivered` can follow a 4006"). Its pictures are not deleted for it.
 */
export const LINQ_MAY_STILL_ARRIVE = 4006;

/** Why a message.failed is called out: see ignoredFailure. */
export const LINQ_FAILED_REASON =
  "message.failed: Linq could not deliver a text it had accepted. The text is marked as not delivered";

/**
 * Turns a verified, parsed webhook payload into the router's message.received event. Call
 * it only after verifyLinqSignature has passed. It never throws.
 *
 * "ignored" is for deliveries that are fine and not for us, which the route acknowledges.
 * "unreadable" is for a message.received that cannot be understood, which the route answers
 * with an error so that Linq retries and the fault shows on Linq's side.
 */
export function readLinqEvent(raw: unknown, options: { ourNumber: string; now: Date }): LinqEvent {
  let event: LinqEvent;
  try {
    event = read(raw, options);
  } catch {
    // Not eventIdOf here: whatever made the reading throw could make that throw too.
    event = { kind: "unreadable", reason: "the payload could not be read", eventId: "unknown" };
  }
  const health = webhookHealth(raw, options.ourNumber);
  return health ? { ...event, health } : event;
}

function eventIdOf(raw: unknown): string {
  const id = isRecord(raw) ? raw.event_id : undefined;
  return typeof id === "string" && PLAIN_ID.test(id) ? id : "unknown";
}

/**
 * A string the database can hold. Postgres refuses a NUL and half of a surrogate pair, and
 * would refuse the whole event on every retry until Linq gave up. Each becomes U+FFFD.
 */
function storable(text: string): string {
  // toWellFormed is in Node 20 and newer than this project's TypeScript library setting.
  const whole = (text as string & { toWellFormed(): string }).toWellFormed();
  return whole.replaceAll(String.fromCharCode(0), String.fromCharCode(0xfffd));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ignoredFailure(data: unknown): LinqEvent {
  // A 2xx on the send meant "accepted". This is Linq saying the text then failed. The
  // action stays recorded as sent, so the route logs this where a person can see it.
  const messageId = isRecord(data) ? data.message_id : undefined;
  const code = isRecord(data) ? data.code : undefined;
  if (typeof messageId === "string" && PLAIN_ID.test(messageId) && Number.isInteger(code)) {
    return {
      kind: "ignored",
      reason: LINQ_FAILED_REASON,
      failed: { messageId, code: code as number },
      ...(code === LINQ_MAY_STILL_ARRIVE ? {} : { settled: messageId }),
    };
  }
  return { kind: "ignored", reason: LINQ_FAILED_REASON };
}

function read(raw: unknown, options: { ourNumber: string; now: Date }): LinqEvent {
  const eventId = eventIdOf(raw);
  const unreadable = (reason: string): LinqEvent => ({ kind: "unreadable", reason, eventId });
  const ignored = (reason: string): LinqEvent => ({ kind: "ignored", reason });

  if (!isRecord(raw) || typeof raw.event_type !== "string") {
    return unreadable("the payload names no event type");
  }
  if (raw.event_type === "message.failed") {
    return ignoredFailure(raw.data);
  }
  if (raw.event_type === "message.delivered") {
    // Delivered to the recipient's device (Linq: "Only available for iMessage conversations with
    // delivery receipts"). Only the message's id is read, for the pictures it carried.
    const id = isRecord(raw.data) ? raw.data.id : undefined;
    return typeof id === "string" && PLAIN_ID.test(id)
      ? { kind: "ignored", reason: "not a message.received event", settled: id }
      : ignored("not a message.received event");
  }
  if (raw.event_type !== "message.received") {
    return ignored("not a message.received event");
  }
  if (raw.webhook_version !== LINQ_WEBHOOK_VERSION) {
    return unreadable(`the webhook is not in the ${LINQ_WEBHOOK_VERSION} layout`);
  }
  const parsed = ReceivedData.safeParse(raw.data);
  if (!parsed.success) {
    return unreadable(`the message does not match the ${LINQ_WEBHOOK_VERSION} layout`);
  }
  const data = parsed.data;

  // First, everything that can never be a customer's text. Each is acknowledged, so Linq
  // does not send it again.
  if (data.direction !== "inbound" || data.sender_handle.is_me === true) {
    return ignored("our own message, echoed back");
  }
  if (data.chat.is_group === true) {
    return ignored("a group thread: the sender cannot be answered alone");
  }
  const owner = data.chat.owner_handle?.handle;
  if (owner !== undefined && owner !== options.ourNumber) {
    return ignored("a message to another line on the account");
  }
  const from = data.sender_handle.handle;
  if (!E164.test(from)) {
    // iMessage can come from an email address, and a customer is known by their phone number.
    return ignored("the sender is not a phone number");
  }
  // When the buyer sent the text, by Linq's own `sent_at`, kept on every event whose time can be
  // believed. Linq's published API contract (linq-api-v3.yaml, the webhook's message schema, read
  // 2026-12-07) says of the timestamps that on "`message.received`: sent_at set", and of the field
  // itself "When the message was sent. Null if not yet sent." It is nullable and not in the
  // schema's required list, so a delivery without it is still the buyer's text, with no time.
  // A gate that must know a reply was sent after its question reads this time and never the
  // arrival: a text recovered inside LINQ_RECONCILED_MAX_AGE_MINUTES arrives as a live one, up to
  // fifteen minutes after it was sent (the Google account's YES, src/account/google-connect.ts).
  const sentAtRead = readSentAt(data.sent_at);
  const nowMs = options.now.getTime();
  const believed =
    sentAtRead !== undefined &&
    sentAtRead <= nowMs + LINQ_TIMESTAMP_TOLERANCE_SECONDS * 1000 &&
    sentAtRead >= nowMs - LINQ_RECONCILED_OLDEST_DAYS * 86_400_000
      ? new Date(sentAtRead).toISOString()
      : undefined;
  // Whether the text came late, and when it was sent: marked on the event, never a reason to drop it.
  let late: { late: true; sentAt?: string } | { sentAt: string } | undefined =
    believed === undefined ? undefined : { sentAt: believed };
  if (data.reconciled_at !== undefined && data.reconciled_at !== null) {
    // Linq's published API contract (linq-api-v3.yaml, linked from docs.linqapp.com/llms.txt),
    // in its description of `reconciled_at` on the received-message webhook, read 2026-12-01 and
    // by the build's lead again on 2026-12-03: such a message "is genuine but is arriving late and
    // out of real-time order, so treat it as history rather than as a live inbound (for example,
    // suppress auto-replies)". Linq's guides do not mention the field. Acting on a stale request
    // could undo something the buyer said since. So a text sent more than
    // LINQ_RECONCILED_MAX_AGE_MINUTES ago, or whose sending time cannot be read, is kept and marked
    // late (rule 7: nothing of the buyer's is dropped), and the runner keeps it as history and
    // answers it only when it is a stop or the buyer's first text. The 15 minutes is our own
    // number: no Linq page gives one. One sent inside it is live, as any text.
    //
    // The sending time is the provider's word and is held to what can be true before it is used:
    // a whole date-time with its offset, a real calendar day, not after now (but for the clocks'
    // tolerance) and not more than LINQ_RECONCILED_OLDEST_DAYS ago. Anything else (no time, a
    // number, a date that does not exist, a time in the future or absurdly long ago) is a late
    // text with no sending time: it is never live, and its time reaches no row and no model.
    if (believed === undefined || sentAtRead === undefined) {
      late = { late: true };
    } else if (sentAtRead < nowMs - LINQ_RECONCILED_MAX_AGE_MINUTES * 60_000) {
      late = { late: true, sentAt: believed };
    }
  }

  const words: string[] = [];
  let attachments = 0;
  // Where among the buyer's words the first card stood, if there was one.
  let cardAt: number | undefined;
  for (const part of data.parts) {
    if (part.type === "text" || part.type === "link") {
      if (typeof part.value !== "string") {
        return unreadable("a text part has no value");
      }
      if (part.value.length > 0) {
        words.push(part.value);
      }
    } else if (part.type === "media") {
      // Counted only. Its address is never read, fetched or stored.
      attachments += 1;
    } else if (cardAt === undefined) {
      // A card from an iMessage app, an app clip, or a kind this file does not know. Its
      // words and addresses are an app's and not the buyer's, so none is copied. One marker, at
      // the place of the first, says something was there.
      cardAt = words.length;
    }
  }
  if (words.length === 0 && attachments === 0 && cardAt === undefined) {
    // No parts at all, or only text parts with nothing in them.
    return ignored("no text and no attachment");
  }

  // Only now, for a message that would become an event. Linq's schema lets both of these
  // be null. A text is taken as a customer's only when it is known to be the buyer's alone and to
  // our line. Not knowing is an error, so that it shows on Linq's side.
  if (data.chat.is_group !== false) {
    return unreadable("the message does not say whether its thread is a group");
  }
  if (owner === undefined) {
    return unreadable("the message does not say which line it was sent to");
  }

  // "Too long" is decided on the buyer's words alone, so a marker can never push them over.
  const buyerText = storable(words.join("\n"));
  const withCard =
    cardAt === undefined
      ? buyerText
      : storable(
          [...words.slice(0, cardAt), LINQ_UNREADABLE_PART_BODY, ...words.slice(cardAt)].join("\n"),
        );
  let body: string;
  if (buyerText.length > MAX_BODY_LENGTH) {
    // The router takes at most 10,000 characters. A cut text could lose the end of what the buyer
    // asked ("...do not pay it"), so none of it is kept and nothing acts on part of it.
    body = LINQ_TOO_LONG_BODY;
  } else if (withCard.length > MAX_BODY_LENGTH) {
    // The buyer's words fit and the card's marker does not. The buyer's words are kept whole without it.
    body = buyerText;
  } else {
    body = withCard;
  }
  if (body.length === 0) {
    body = LINQ_MEDIA_ONLY_BODY;
  }

  const event = MessageReceived.safeParse({
    type: "message.received",
    source: "linq",
    // The message's id, not event_id. Linq's retries keep both, but a manual replay gets a
    // new event_id for the same message, and Linq's docs say to tell replays by this id.
    externalId: data.id,
    // The router's channels have no RCS. It is recorded as sms, and Linq picks the real
    // protocol for the reply whatever is recorded here.
    channel: data.service === "iMessage" ? "imessage" : "sms",
    from,
    body,
    // Linq documents a chat's id as a UUID. Anything else is left out, and the card is
    // then not shared.
    ...(typeof data.chat.id === "string" && UUID.test(data.chat.id)
      ? { chatId: data.chat.id.toLowerCase() }
      : {}),
    ...late,
  });
  if (!event.success) {
    // Checked here so the router never drops, in silence, an event this file built.
    return unreadable("the message could not be put in the router's form");
  }
  return { kind: "message", event: event.data, attachments };
}
