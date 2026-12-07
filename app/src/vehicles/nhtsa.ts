// NHTSA's vPIC (https://vpic.nhtsa.dot.gov/api/), keyless read-only GET requests, behind the VIN
// decoder's seam (docs/vehicles.md).
//
// Written from vPIC's API page, its FAQ and "About vPIC" (read on 6 December 2026), and from three
// answers to `DecodeVinValues` fetched by hand that day outside this code, which are kept as test
// fixtures (test/fixtures/vpic-decodevinvalues-*.json).
//
// THIS FILE HAS NOT MET THE LIVE SERVICE. No request has been sent by this code to vPIC.
//
// What the three answers showed, and this file relies on:
// - `GET /vehicles/DecodeVinValues/{VIN}?format=json[&modelyear=YYYY]` answers HTTP 200 with
//   `{"Count": 1, "Message": "...", "SearchCriteria": "...", "Results": [{...}]}`, one flat record of
//   strings, empty when unknown. The record's `VIN` is the VIN asked about.
// - `ErrorCode` is a string; NHTSA's manual (DOT HS 813 252) says several codes are joined by commas.
//
// What is not known:
// - The answers of `GetMakesForVehicleType/{type}` and `GetModelsForMakeYear/make/{make}/modelyear/
//   {year}`: no answer of either was fetched. This file takes the same envelope, with each name in
//   `MakeName` and `Model_Name` respectively, as vPIC's API page shows its examples; if the names are
//   elsewhere, the desk finds no name, counts the answer as unreadable and caches nothing, and the
//   page falls back to free text.
// - How vPIC answers a VIN it cannot decode at all, a status other than 200, or its rate control.
//   Any status but 200 is an error here.
// - Whether vPIC reads "+" as a space in a path. A make is written into the path escaped by
//   encodeURIComponent, so a space is %20.
// Keep this notice true as more is run.

import { type VehicleType, VIN_CODES, type VinDecoder, VinLookupError } from "./types.js";

export interface VpicOptions {
  /** VPIC_BASE_URL. Defaults to https://vpic.nhtsa.dot.gov/api, and must be https. */
  baseUrl?: string;
  timeoutMs?: number;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

export const VPIC_DEFAULT_BASE_URL = "https://vpic.nhtsa.dot.gov/api";
/** The most of an answer that is read, in bytes. A decode's answer is about 4 KB. */
export const VPIC_ANSWER_MAX = 1_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * vPIC, behind the decoder's seam. One GET a request, 10 seconds, no retry. Nothing from here
 * carries words vPIC or the runtime wrote: only fixed wording, the HTTP status and one of VIN_CODES.
 */
export class NhtsaVpic implements VinDecoder {
  readonly name = "nhtsa";
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: VpicOptions = {}) {
    const baseUrl = (options.baseUrl ?? VPIC_DEFAULT_BASE_URL).replace(/\/+$/, "");
    // The settings check this too. A decode names a customer's car, so it never goes in the clear.
    if (!baseUrl.startsWith("https://") || !URL.canParse(baseUrl)) {
      throw new VinLookupError("the VIN decoder's address must be https", {
        code: VIN_CODES.notHttps,
      });
    }
    this.baseUrl = baseUrl;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async decodeVin(vin: string, modelYear?: number): Promise<unknown> {
    // The desk has checked the VIN (17 letters and digits); it is escaped all the same.
    const year = modelYear === undefined ? "" : `&modelyear=${modelYear}`;
    const results = await this.get(
      `/vehicles/DecodeVinValues/${encodeURIComponent(vin)}?format=json${year}`,
    );
    if (results.length !== 1 || !isRecord(results[0])) {
      throw unreadable();
    }
    return results[0];
  }

  async makes(type: VehicleType): Promise<unknown[]> {
    return this.get(`/vehicles/GetMakesForVehicleType/${encodeURIComponent(type)}?format=json`);
  }

  async models(make: string, year: number): Promise<unknown[]> {
    return this.get(
      `/vehicles/GetModelsForMakeYear/make/${encodeURIComponent(make)}/modelyear/${year}?format=json`,
    );
  }

  /** One GET, and the answer's `Results` when its envelope is the documented one. */
  private async get(path: string): Promise<unknown[]> {
    // Looked up at call time, so a test that replaces the global one is honoured.
    const send = this.options.fetch ?? globalThis.fetch;
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await send(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { accept: "application/json" },
        // A redirect could lead the request off https or to another host. None is documented.
        redirect: "error",
        signal,
      });
    } catch {
      // The runtime's own error can repeat the address, and so the VIN asked about.
      throw signal.aborted
        ? new VinLookupError("the VIN decoder did not answer in time", { code: VIN_CODES.timeout })
        : new VinLookupError("the VIN decoder could not be reached", {
            code: VIN_CODES.unreachable,
          });
    }
    const status = response.status;
    let text: string;
    try {
      text = await readBounded(response);
    } catch (error) {
      if (error instanceof VinLookupError) {
        throw error;
      }
      throw signal.aborted
        ? new VinLookupError("the VIN decoder did not answer in time", {
            status,
            code: VIN_CODES.timeout,
          })
        : new VinLookupError("the VIN decoder's answer could not be read", {
            status,
            code: VIN_CODES.unreadable,
          });
    }
    if (status !== 200) {
      throw new VinLookupError("the VIN decoder refused the request", {
        status,
        code: VIN_CODES.refused,
      });
    }
    const results = readResults(text);
    if (!results) {
      throw unreadable(status);
    }
    return results;
  }
}

function unreadable(status?: number): VinLookupError {
  return new VinLookupError("the VIN decoder's answer could not be read", {
    ...(status === undefined ? {} : { status }),
    code: VIN_CODES.unreadable,
  });
}

/**
 * The `Results` of an answer, or undefined when its body is not the envelope seen: `Count` a whole
 * number equal to the length of `Results`. The message is never read, since what is returned can be
 * cached.
 */
function readResults(text: string): unknown[] | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(body) || !Array.isArray(body.Results)) {
    return undefined;
  }
  const count = body.Count;
  if (typeof count !== "number" || !Number.isInteger(count) || count !== body.Results.length) {
    return undefined;
  }
  return body.Results;
}

/**
 * The answer's body as text, read only up to VPIC_ANSWER_MAX bytes: past that the rest is not read
 * and the request fails, so a fault on the other side cannot fill the memory.
 */
async function readBounded(response: Response): Promise<string> {
  const tooLong = () =>
    new VinLookupError("the VIN decoder's answer was too long to read", {
      status: response.status,
      code: VIN_CODES.tooLong,
    });
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > VPIC_ANSWER_MAX) {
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
    if (read > VPIC_ANSWER_MAX) {
      await reader.cancel().catch(() => {});
      throw tooLong();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
