// NHTSA's public recalls API (https://api.nhtsa.gov), keyless read-only GET requests, behind
// the recalls seam (docs/recalls.md).
//
// Written from NHTSA's documentation (nhtsa.gov/nhtsa-datasets-and-apis, its Recalls section,
// read on 29 November 2026) and from one investigation's hand-made requests of the same day,
// about forty keyless GETs made outside this code: recallsByVehicle for a handful of model
// years, makes and models and their spellings, the helper lists of years, makes and models,
// and one lookup by campaign number.
//
// THIS FILE HAS NOT MET THE LIVE SERVICE. No request has been sent by this code to NHTSA.
//
// What the investigation saw, and this file relies on:
// - `GET /recalls/recallsByVehicle?make=..&model=..&modelYear=..` answers HTTP 200 with
//   `{"Count": n, "Message": "...", "results": [...]}`. Parameter names are case sensitive;
//   values were not (honda and HONDA gave the same records).
// - A make or model spelt in a way NHTSA does not know ("CRV" for "CR-V", "f150" for "F-150",
//   a name with spaces around it) answered HTTP 400 with a body that still said
//   `{"Count":0,"Message":"Results returned successfully","results":[]}`. A missing or
//   impossible model year answered the same.
//
// What is not known:
// - How a model NHTSA knows with no recall at all answers: no such model was found to try, so
//   whether it is a 200 with a count of 0 is not confirmed. This file takes a 200 with no
//   results as a model that is known and lists nothing.
// - Whether a 400 always means a name NHTSA does not know. This file takes a 400 with the
//   zero-count body as "not matched", and any other 400 as an error.
// - Whether NHTSA reads "+" in a query as a space. Spaces are sent as %20, which every server
//   reads as a space (see `recallParams`).
// - Rate limits: NHTSA publishes none for this API. The desk caps the day's requests.
// - Whether the API's data is refreshed daily, as the recall data files are.
// Keep this notice true as more is run.

import {
  RECALL_CODES,
  type RecallAnswer,
  RecallLookupError,
  type RecallProvider,
  type RecallQuery,
} from "./types.js";

export interface NhtsaOptions {
  /** NHTSA_BASE_URL. Defaults to https://api.nhtsa.gov, and must be https. */
  baseUrl?: string;
  timeoutMs?: number;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

export const NHTSA_DEFAULT_BASE_URL = "https://api.nhtsa.gov";
/**
 * The most of an answer that is read, in bytes. The investigation's longest list, 30 records
 * for a 2019 Ram 1500, is far under this.
 */
export const NHTSA_ANSWER_MAX = 1_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The query of one lookup, in the documented order. Make and model go in as the listing
 * stores them, trimmed: NHTSA matches them as spelt, hyphens and spaces included. A space is
 * written as %20 rather than URLSearchParams' "+": a "+" means a space only to a server that
 * decodes the query as a form, and whether NHTSA's does is not known. URLSearchParams writes
 * a real "+" as %2B, so every "+" in its output is a space.
 */
export function recallParams(query: RecallQuery): string {
  const params = new URLSearchParams();
  params.set("make", query.make.trim());
  params.set("model", query.model.trim());
  params.set("modelYear", String(query.year));
  return params.toString().replaceAll("+", "%20");
}

/**
 * NHTSA, behind the recalls seam. One GET a lookup, 10 seconds, no retry. Nothing from here
 * carries words NHTSA or the runtime wrote: only fixed wording, the HTTP status and one of
 * RECALL_CODES.
 */
export class NhtsaRecalls implements RecallProvider {
  readonly name = "nhtsa";
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: NhtsaOptions = {}) {
    const baseUrl = (options.baseUrl ?? NHTSA_DEFAULT_BASE_URL).replace(/\/+$/, "");
    // The settings check this too. A lookup names a buyer's car, so it never goes in the clear.
    if (!baseUrl.startsWith("https://") || !URL.canParse(baseUrl)) {
      throw new RecallLookupError("the recalls provider's address must be https", {
        code: RECALL_CODES.notHttps,
      });
    }
    this.baseUrl = baseUrl;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async byVehicle(query: RecallQuery): Promise<RecallAnswer> {
    // Looked up at call time, so a test that replaces the global one is honoured.
    const send = this.options.fetch ?? globalThis.fetch;
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await send(`${this.baseUrl}/recalls/recallsByVehicle?${recallParams(query)}`, {
        method: "GET",
        headers: { accept: "application/json" },
        // A redirect could lead the lookup off https or to another host. None is documented.
        redirect: "error",
        signal,
      });
      text = await readBounded(response);
    } catch (error) {
      if (error instanceof RecallLookupError) {
        throw error;
      }
      // The runtime's own error can repeat the address, and so the car asked about.
      throw signal.aborted
        ? new RecallLookupError("the recalls provider did not answer in time", {
            code: RECALL_CODES.timeout,
          })
        : new RecallLookupError("the recalls provider could not be reached", {
            code: RECALL_CODES.unreachable,
          });
    }
    const status = response.status;
    if (status === 200) {
      const body = readBody(text);
      if (!body) {
        throw new RecallLookupError("the recalls provider's answer could not be read", {
          status,
          code: RECALL_CODES.unreadable,
        });
      }
      // Returned as they came: the desk reads the named fields and cleans them.
      return { kind: "records", records: body.results };
    }
    if (status === 400) {
      const body = readBody(text);
      if (body && body.count === 0 && body.results.length === 0) {
        return { kind: "not_matched" };
      }
    }
    throw new RecallLookupError("the recalls provider refused the lookup", {
      status,
      code: RECALL_CODES.refused,
    });
  }
}

/**
 * The documented envelope, `{"Count": n, "Message": "...", "results": [...]}`, or undefined.
 * Only `Count` and `results` are read. The message is the provider's own words and is not.
 */
function readBody(text: string): { count: number | undefined; results: unknown[] } | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(body) || !Array.isArray(body.results)) {
    return undefined;
  }
  return {
    count: typeof body.Count === "number" ? body.Count : undefined,
    results: body.results,
  };
}

/**
 * The answer's body as text, read only up to NHTSA_ANSWER_MAX bytes: past that the rest is
 * not read and the lookup fails, so a fault on the other side cannot fill the memory.
 */
async function readBounded(response: Response): Promise<string> {
  const tooLong = () =>
    new RecallLookupError("the recalls provider's answer was too long to read", {
      status: response.status,
      code: RECALL_CODES.tooLong,
    });
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > NHTSA_ANSWER_MAX) {
    await response.body?.cancel().catch(() => {});
    throw tooLong();
  }
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let read = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    read += value.byteLength;
    if (read > NHTSA_ANSWER_MAX) {
      await reader.cancel().catch(() => {});
      throw tooLong();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
