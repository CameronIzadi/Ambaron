// Telnyx's Number Lookup, to learn what kind of line a business's number is before it is called
// (docs/reaching.md, "The provider: Telnyx"). A call made with an artificial voice to a mobile
// number needs the called party's prior express consent (FCC 24-17), so only a number the lookup
// names a landline, toll-free or VoIP is ever called, and anything it cannot name is "unknown".
//
// NEVER RUN AGAINST TELNYX. Written from Telnyx's API reference, "Lookup phone number data", read
// on 2026-12-08: GET /v2/number_lookup/{phone_number}?type=carrier, answered with
// data.carrier.type and data.portability.line_type, each one of twelve values. One request a
// lookup, never a second; it throws on anything it cannot read.

import { telnyxCode, withDeadline } from "../reaching/telnyx.js";
import type { LineLookup, LineType } from "./provider.js";

export const TELNYX_LOOKUP_DEFAULT_BASE_URL = "https://api.telnyx.com/v2";
/** How long one lookup may take, answer included. */
export const TELNYX_LOOKUP_TIMEOUT_MS = 10_000;

const E164 = /^\+[1-9][0-9]{6,14}$/;

/**
 * Telnyx's line types and ours. Every value its reference lists is here; those that do not say
 * plainly what the line is ("fixed line or mobile" above all) are "unknown", never called.
 */
const LINE_TYPES: Readonly<Record<string, LineType>> = {
  "fixed line": "landline",
  mobile: "mobile",
  voip: "voip",
  "toll free": "toll_free",
  "fixed line or mobile": "unknown",
  "premium rate": "unknown",
  "shared cost": "unknown",
  "personal number": "unknown",
  pager: "unknown",
  uan: "unknown",
  voicemail: "unknown",
  unknown: "unknown",
};

export interface TelnyxLineLookupOptions {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  baseUrl?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One of Telnyx's line types, mapped, or undefined for a value its reference does not list. */
function mapped(value: unknown): LineType | undefined {
  return typeof value === "string" && Object.hasOwn(LINE_TYPES, value)
    ? LINE_TYPES[value]
    : undefined;
}

export class TelnyxLineLookup implements LineLookup {
  readonly name = "telnyx" as const;
  private readonly fetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(private readonly options: TelnyxLineLookupOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? TELNYX_LOOKUP_TIMEOUT_MS;
    this.baseUrl = options.baseUrl ?? TELNYX_LOOKUP_DEFAULT_BASE_URL;
  }

  async lineType(phone: string): Promise<LineType> {
    if (!E164.test(phone)) {
      throw new Error("the number was not looked up: it is not in E.164");
    }
    const abort = new AbortController();
    let status: number;
    let answer: string;
    try {
      [status, answer] = await withDeadline(
        this.timeoutMs,
        abort,
        // The number is only "+" and digits, checked above, so it goes into the path as it is,
        // as Telnyx's reference writes it.
        this.fetch(`${this.baseUrl}/number_lookup/${phone}?type=carrier`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            Accept: "application/json",
          },
          redirect: "error",
          signal: abort.signal,
        }).then(async (response) => [response.status, await response.text()] as const),
      );
    } catch {
      throw new Error(
        abort.signal.aborted
          ? "Telnyx's number lookup did not answer in time"
          : "the request to Telnyx's number lookup failed on the way",
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(answer);
    } catch {
      body = undefined;
    }
    if (status !== 200) {
      const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];
      const first: unknown = errors[0];
      const code = isRecord(first) ? telnyxCode(first.code) : undefined;
      throw new Error(
        `Telnyx's number lookup answered HTTP ${status}${code === undefined ? "" : `, Telnyx code ${code}`}`,
      );
    }
    const data = isRecord(body) ? body.data : undefined;
    const unreadable = new Error("Telnyx's number lookup answered in a form that cannot be read");
    if (!isRecord(data) || data.phone_number !== phone) {
      // An answer about another number is no answer about this one.
      throw unreadable;
    }
    if (data.valid_number === false) {
      // A number Telnyx calls invalid is never called.
      return "unknown";
    }
    const carrier = isRecord(data.carrier) ? mapped(data.carrier.type) : undefined;
    if (carrier === undefined) {
      throw unreadable;
    }
    const portability = isRecord(data.portability) ? data.portability.line_type : undefined;
    if (portability !== undefined && portability !== null) {
      // Two readings that disagree (a landline ported to a mobile carrier, say) leave it unknown.
      const ported = mapped(portability);
      if (ported === undefined || ported !== carrier) {
        return "unknown";
      }
    }
    return carrier;
  }
}
