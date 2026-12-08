// Telnyx's messaging API, for texts to dealers (docs/reaching.md, "The provider: Telnyx"). One
// request a text, never a second after any outcome (AGENTS.md, rule 3). Plain fetch: Telnyx's own
// Node SDK retries on its own (maxRetries 2 by default), which this file must never do.
//
// NEVER RUN AGAINST TELNYX. Every answer it reads was written from Telnyx's pages, read on
// 2026-12-08 (the research file named in docs/reaching.md): "Send a message", "Idempotency",
// "Messaging error codes", "Advanced opt-in/out" and the unified error catalogue. Its tests hand
// it answers of their own.
//
// What is kept of an answer: the message's id, and of a refusal its HTTP status and Telnyx's
// numeric code. Never Telnyx's words: a refusal's detail names both numbers ("Messages cannot be
// sent from '{from}' to '{to}' ..."), and a thrown message is stored with the action.

import { DefiniteFailure } from "../channels/types.js";
import { type DealerTextProvider, DealerTextStopped, type OutgoingDealerText } from "./provider.js";

export const TELNYX_DEFAULT_BASE_URL = "https://api.telnyx.com/v2";
/** How long one send may take, answer included. Telnyx states no time of its own. */
export const TELNYX_SEND_TIMEOUT_MS = 15_000;

/** A number of the North American plan, the only kind Ambaron texts a dealer at or from. */
const NANP = /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/;
/**
 * Telnyx's Idempotency-Key, by its send page: 1 to 255 of letters, digits, hyphens and
 * underscores. Its idempotency page also allows colons; the narrower of the two is kept.
 */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,255}$/;
/** A UUID, the form Telnyx gives a message's id ("Send a message": data.id, format uuid). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Telnyx's code for an opt-out block, and the title that has to come with it. Telnyx's pages give
 * 40300 six meanings ("Blocked due to STOP message" in its API catalogue and opt-out guide;
 * "Number not registered for 10DLC", "Invalid destination", "Destination unreachable" and
 * "Number not assigned to messaging profile" elsewhere), so the code alone records no stop.
 */
const STOP_CODE = 40300;
const STOP_TITLE = "blocked due to stop message";
/** Telnyx's code for a keyed request that is still in progress: 409, "Retry later". */
const IN_PROGRESS_CODE = 10036;
/**
 * Codes that refuse for the whole account (the error catalogue: 10009 "Authentication failed",
 * 10010 "Authorization failed", 40314 "Messaging disabled on account"). Only the owner can fix
 * those, so the refusal is marked for him (DefiniteFailure.accountRefused).
 */
const ACCOUNT_CODES: ReadonlySet<number> = new Set([10009, 10010, 40314]);

export interface TelnyxDealerTextsOptions {
  apiKey: string;
  /** The messaging profile our dealer numbers are on; its webhook settings carry the reports. */
  messagingProfileId: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

/** What is read of a refusal: Telnyx's first error's code, as a number, and its title. */
interface TelnyxError {
  code: number;
  title: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Telnyx's numeric code, given as a string of digits (every example on its pages) or as a whole
 * number. Anything else is no code.
 */
export function telnyxCode(value: unknown): number | undefined {
  if (typeof value === "string" && /^[0-9]{1,6}$/.test(value)) {
    return Number(value);
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 999_999) {
    return value;
  }
  return undefined;
}

/** The first error of Telnyx's envelope, `{"errors":[{"code","title",...}]}`, or undefined. */
function firstError(body: unknown): TelnyxError | undefined {
  if (!isRecord(body) || !Array.isArray(body.errors) || body.errors.length === 0) {
    return undefined;
  }
  const first: unknown = body.errors[0];
  if (!isRecord(first)) {
    return undefined;
  }
  const code = telnyxCode(first.code);
  if (code === undefined) {
    return undefined;
  }
  return { code, title: typeof first.title === "string" ? first.title : undefined };
}

export class TelnyxDealerTexts implements DealerTextProvider {
  readonly name = "telnyx" as const;
  private readonly fetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly url: string;

  constructor(private readonly options: TelnyxDealerTextsOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? TELNYX_SEND_TIMEOUT_MS;
    this.url = `${options.baseUrl ?? TELNYX_DEFAULT_BASE_URL}/messages`;
  }

  async send(text: OutgoingDealerText): Promise<{ providerRef: string }> {
    // Refused in our own words before anything is offered to Telnyx, so nothing went out.
    if (!NANP.test(text.from) || !NANP.test(text.to)) {
      throw new DefiniteFailure("the text was not sent: a number is not +1 and ten digits");
    }
    if (text.text.trim().length === 0) {
      throw new DefiniteFailure("the text was not sent: it has no words");
    }
    if (!IDEMPOTENCY_KEY.test(text.idempotencyKey)) {
      throw new DefiniteFailure("the text was not sent: its key is not one Telnyx takes");
    }

    const body = JSON.stringify({
      from: text.from,
      to: text.to,
      text: text.text,
      messaging_profile_id: this.options.messagingProfileId,
      // The profile's own webhook address carries the reports, so no address of ours is sent.
      use_profile_webhooks: true,
    });
    const abort = new AbortController();
    let status: number;
    let answer: string;
    try {
      [status, answer] = await withDeadline(
        this.timeoutMs,
        abort,
        this.fetch(this.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "Idempotency-Key": text.idempotencyKey,
          },
          body,
          redirect: "error",
          signal: abort.signal,
          // The answer is read under the same deadline, so the time limit covers it too.
        }).then(async (response) => [response.status, await response.text()] as const),
      );
    } catch {
      // The transport's own words are not passed on. The request may have reached Telnyx.
      throw new Error(
        abort.signal.aborted
          ? "Telnyx did not answer in time, so it is not known whether the text went out"
          : "the request to Telnyx failed on the way, so it is not known whether the text went out",
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(answer);
    } catch {
      parsed = undefined;
    }

    if (status >= 200 && status < 300) {
      return { providerRef: this.sentId(status, parsed, text) };
    }

    const error = firstError(parsed);
    if (status >= 400 && status < 500 && error !== undefined && isStop(error)) {
      // The number opted out at Telnyx, which blocks before queuing (its opt-out guide: "the API
      // returns"). The dealer's side, not ours: no failure code. Believed at any 4xx, 409 among
      // them, since Telnyx's pages do not agree on its status.
      throw new DealerTextStopped(refusalWords(status, error.code));
    }
    if (
      status < 400 ||
      status >= 500 ||
      status === 408 ||
      status === 409 ||
      error === undefined ||
      error.code === IN_PROGRESS_CODE
    ) {
      // 409 is a keyed request still in progress (10036, "Retry later with the same key"), 408 a
      // request cut off, a 5xx a failure part-way, and an answer outside Telnyx's envelope may not
      // be Telnyx's at all. None says nothing went out.
      throw new Error(
        `HTTP ${status} is not a clear refusal by Telnyx, so it is not known whether the text went out${
          error ? ` (Telnyx code ${error.code})` : ""
        }`,
      );
    }
    // A 4xx in Telnyx's own envelope: answered before anything is queued ("returned immediately
    // in the API response", its error codes page), so nothing went out. Every such refusal is of
    // our account, our numbers or our request (docs/reaching.md, "Choices made here that Cameron
    // should confirm"); the account's own are marked for the owner.
    throw new DefiniteFailure(refusalWords(status, error.code), {
      failureCode: "provider_refused",
      accountRefused: status === 401 || status === 403 || ACCOUNT_CODES.has(error.code),
    });
  }

  /** The message's id in a 2xx answer, or an unknown outcome in fixed words. */
  private sentId(status: number, body: unknown, text: OutgoingDealerText): string {
    const data = isRecord(body) ? body.data : undefined;
    const id = isRecord(data) ? data.id : undefined;
    const unmatched = () =>
      new Error(
        `Telnyx answered HTTP ${status} without a message id in its form, so the text probably went out and cannot be matched`,
      );
    if (
      !isRecord(data) ||
      typeof id !== "string" ||
      !UUID.test(id) ||
      // Our own values, if one had a UUID's shape, could come back in the id's place.
      id.toLowerCase() === this.options.apiKey.toLowerCase() ||
      id.toLowerCase() === text.idempotencyKey.toLowerCase()
    ) {
      throw unmatched();
    }
    if (data.record_type !== undefined && data.record_type !== "message") {
      throw unmatched();
    }
    if (isRecord(body) && body.errors !== undefined) {
      throw new Error(
        `Telnyx answered HTTP ${status} with a message id and an error together, so it is not known whether the text went out`,
      );
    }
    // The answer names the number it queued for: one that is not ours is not taken as this text.
    const to = Array.isArray(data.to) && isRecord(data.to[0]) ? data.to[0].phone_number : undefined;
    if (to !== undefined && to !== text.to) {
      throw new Error(
        `Telnyx answered HTTP ${status} for another number, so it is not known whether the text went out`,
      );
    }
    return id.toLowerCase();
  }
}

/**
 * Runs `work` to the deadline: past it, `abort` is aborted and the promise rejects, even when the
 * work does not heed the signal. The timer is cleared either way.
 */
export async function withDeadline<T>(
  ms: number,
  abort: AbortController,
  work: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error("deadline"));
    }, ms);
  });
  try {
    return await Promise.race([work, tooLong]);
  } finally {
    clearTimeout(timer);
    // A late rejection of the abandoned work is not anyone's to handle.
    work.catch(() => {});
  }
}

/** The fixed words of a refusal: its status and Telnyx's code, never Telnyx's own words. */
function refusalWords(status: number, code: number): string {
  return `Telnyx refused the text and nothing went out: HTTP ${status}, Telnyx code ${code}`;
}

/** Whether a refusal is Telnyx's opt-out block: its code and its title together. */
function isStop(error: TelnyxError): boolean {
  return error.code === STOP_CODE && error.title?.trim().toLowerCase() === STOP_TITLE;
}
