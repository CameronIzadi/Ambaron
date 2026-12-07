// The seam to a decoder of VINs (docs/vehicles.md). The decoder is NHTSA's vPIC (nhtsa.ts); the
// stand-in is fake.ts, and the desk that checks what either returns, caches it and caps the day's
// requests is desk.ts. The VIN's own check, before anything is asked, is vin.ts.
//
// What a decoder returns is outside content: a manufacturer filed it and a public agency passed it
// on. Only VinDesk calls a decoder, and it reads only the fields the contract names. A decoder
// returns its records as they came.

/** The kinds of vehicle whose makes are listed for the no-VIN path (vPIC's names, read 2026-12-06). */
export const VEHICLE_TYPES = ["car", "mpv", "truck"] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export interface VinDecoder {
  readonly name: string;
  /**
   * One decode: one request, no retry. Returns the one record of the answer as it came (vPIC's
   * `Results[0]`), for the desk to read. Throws VinLookupError and nothing else.
   */
  decodeVin(vin: string, modelYear?: number): Promise<unknown>;
  /** The makes vPIC lists for one kind of vehicle, as they came (`Results`). */
  makes(type: VehicleType): Promise<unknown[]>;
  /** The models vPIC lists for one make in one model year, as they came (`Results`). */
  models(make: string, year: number): Promise<unknown[]>;
}

/**
 * The numeric codes a VinLookupError and a request that could not be asked carry. vPIC's own error
 * codes are about the VIN and are read as data; these are ours, and say which of our fixed
 * sentences was used, never anything the decoder said.
 */
export const VIN_CODES = {
  /** The request did not reach the decoder. */
  unreachable: 1,
  /** The decoder did not answer inside the time limit. */
  timeout: 2,
  /** The decoder answered with a status this code does not take. */
  refused: 3,
  /** The answer was not in the documented shape. */
  unreadable: 4,
  /** The answer was longer than the most this code reads. */
  tooLong: 5,
  /** The decoder's address was not https. */
  notHttps: 6,
  /** Something else failed. */
  failed: 7,
  /** No decoder is connected. */
  off: 20,
  /** The day's requests have reached VIN_DECODES_DAILY_MAX. */
  overCap: 21,
  /** The VIN, year or make was not one a decoder could take. */
  badQuery: 22,
} as const;

export type VinCode = (typeof VIN_CODES)[keyof typeof VIN_CODES];

/**
 * What an adapter throws. Its message is fixed wording set in the adapter, with the HTTP status
 * when there was one and one of VIN_CODES: never the decoder's or the runtime's own words. The
 * desk keeps this error's words and replaces any other error's.
 */
export class VinLookupError extends Error {
  override readonly name = "VinLookupError";

  constructor(
    message: string,
    readonly details: { status?: number | undefined; code: VinCode },
  ) {
    super(message);
  }
}

/** Why a request could not be asked. None of them says anything about the car. */
export type VinNotAskedReason = "off" | "over_cap" | "bad_query" | "failed";

/** A request that was not answered: fixed words, our code, and the decoder's status when there was one. */
export interface VinNotAsked {
  outcome: "not_asked";
  reason: VinNotAskedReason;
  message: string;
  code: VinCode;
  status?: number | undefined;
}

/** What a good decode gives, every field read by code from the decoder's record. */
export interface DecodedCar {
  /** The VIN asked about, in upper case. */
  vin: string;
  modelYear: number;
  /** As the decoder writes it: vPIC writes makes in upper case ("HONDA"). */
  make: string;
  model: string;
  /** Null when the decoder gave none: unknown, never "base". */
  trim: string | null;
  bodyClass: string | null;
  fuel: string | null;
  /** The decoder's error codes, sorted and joined by commas: every one of 0, 1, 10 and 400. */
  codes: string;
  /** When the decoder was asked. A cached answer keeps the time it was first asked. */
  checkedAt: Date;
}

/**
 * What a decode gives its caller.
 *
 * - `decoded`: a good decode (docs/vehicles.md, "A good decode").
 * - `not_decoded`: the decoder answered, and it was not a good decode: a code other than 0, 1, 10
 *   and 400, or no year, make or model. `codes` is what code read of its error codes, or "" when
 *   none could be read. Nothing of the car may be said from it.
 * - `not_asked`: no answer at all.
 */
export type VinDecodeResult =
  | { outcome: "decoded"; car: DecodedCar }
  | { outcome: "not_decoded"; codes: string; checkedAt: Date }
  | VinNotAsked;

/** What a list of makes or models gives its caller: names, cleaned, once each, in order. */
export type VinListResult = { outcome: "listed"; names: string[]; checkedAt: Date } | VinNotAsked;
