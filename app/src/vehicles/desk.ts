// The one caller of a VIN decoder (docs/vehicles.md, rule 2). What a decoder returns is outside
// content, so the desk reads the named fields of a record and nothing else: the VIN, the model
// year, make, model, trim, body class, primary fuel and error codes of a decode, and the name in a
// list of makes or models, each held to a strict form. No other text of a record is read, kept,
// logged or handed on.
//
// The desk keeps a day's answers in memory, so that a car looked at twice or a list shown to many
// costs one request, makes one request for two asks of the same thing at once, and caps the
// requests of a day, so that a fault cannot hammer a public service that charges nothing. A failure
// is never kept. It knows nothing of a customer: it takes a VIN, a make or a year, and a clock.

import { cleanLabel } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import {
  type DecodedCar,
  VEHICLE_TYPES,
  type VehicleType,
  VIN_CODES,
  type VinCode,
  type VinDecodeResult,
  type VinDecoder,
  type VinListResult,
  VinLookupError,
  type VinNotAsked,
  type VinNotAskedReason,
} from "./types.js";
import { checkVin } from "./vin.js";

const DAY_MS = 86_400_000;
/** How long an answer is kept. */
export const VIN_CACHE_MS = DAY_MS;
/** The most answers kept at once: decodes and lists together. */
export const VIN_CACHE_MAX = 5_000;
/** The most records read from one list. */
export const MOST_LIST_RECORDS = 5_000;
/** The most error codes read from one decode. */
const MOST_CODES = 10;
/**
 * The error codes of a good decode: NHTSA's manual (DOT HS 813 252, "Error Code") counts a VIN as
 * cleanly decoded when it has only one or more of these. 0 is a clean decode, 1 a check digit that
 * does not compute, 10 an off-road vehicle, 400 invalid characters.
 */
export const GOOD_CODES: ReadonlySet<number> = new Set([0, 1, 10, 400]);
/** The first model year GetModelsForMakeYear takes ("greater than 1995", vPIC's API page). */
export const MODELS_FROM_YEAR = 1996;
/** The earliest model year taken at all. */
export const YEAR_MIN = 1900;

/** The longest of each field a car keeps (the CHECK in drizzle/0061_household_cars_rights.sql). */
export const FIELD_MAX = { make: 60, model: 60, trim: 60, bodyClass: 100, fuel: 60 } as const;

const NOT_CONNECTED = "no VIN decoder is connected";
const OVER_CAP =
  "the day's requests to the VIN decoder have reached their cap, so none is asked until tomorrow (UTC)";
const BAD_QUERY =
  "the VIN decoder can take only a checked VIN, a known kind of vehicle, or a make and a model year";
const FAILED = "the request to the VIN decoder failed";
const TIMED_OUT = "the VIN decoder did not answer in time";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A name from the decoder or a person, cleaned as every outside name is (cleanLabel: no link, no
 * markup, no control character) and cut to `max`, or undefined when nothing is left.
 */
export function cleanCarName(value: unknown, max: number): string | undefined {
  const clean = cleanLabel(value, max);
  return clean === "" ? undefined : clean;
}

/**
 * The decoder's error codes, read: a string of whole numbers of one to four digits joined by
 * commas, spaces allowed around them, at most ten. Sorted, once each, joined by commas. Undefined
 * when the string is not of that form.
 */
export function readCodes(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length > MOST_CODES || parts.some((part) => !/^\d{1,4}$/.test(part))) {
    return undefined;
  }
  return [...new Set(parts.map(Number))].sort((a, b) => a - b).join(",");
}

/** Whether every code of a read list is one of GOOD_CODES. */
export function codesAreGood(codes: string): boolean {
  return codes !== "" && codes.split(",").every((code) => GOOD_CODES.has(Number(code)));
}

/** The latest model year taken: next year's, since makers sell a model year early. */
export function latestModelYear(now: Date): number {
  return now.getUTCFullYear() + 1;
}

/** A model year as the decoder writes it ("2003"), from YEAR_MIN to the latest, or undefined. */
function readYear(value: unknown, now: Date): number | undefined {
  if (typeof value !== "string" || !/^\d{4}$/.test(value)) {
    return undefined;
  }
  const year = Number(value);
  return year >= YEAR_MIN && year <= latestModelYear(now) ? year : undefined;
}

/**
 * What a decode's record says, read from its named fields alone, or undefined when the record is
 * not one the desk can read: not an object, or about another VIN than the one asked.
 */
export function readDecode(
  record: unknown,
  vin: string,
  checkedAt: Date,
): Exclude<VinDecodeResult, VinNotAsked> | undefined {
  if (!isRecord(record) || typeof record.VIN !== "string" || record.VIN.toUpperCase() !== vin) {
    return undefined;
  }
  const codes = readCodes(record.ErrorCode);
  const modelYear = readYear(record.ModelYear, checkedAt);
  const make = cleanCarName(record.Make, FIELD_MAX.make);
  const model = cleanCarName(record.Model, FIELD_MAX.model);
  // The rule that a good decode has a year, a make and a model is ours (docs/vehicles.md).
  if (
    codes === undefined ||
    !codesAreGood(codes) ||
    modelYear === undefined ||
    make === undefined ||
    model === undefined
  ) {
    return { outcome: "not_decoded", codes: codes ?? "", checkedAt };
  }
  const car: DecodedCar = {
    vin,
    modelYear,
    make,
    model,
    trim: cleanCarName(record.Trim, FIELD_MAX.trim) ?? null,
    bodyClass: cleanCarName(record.BodyClass, FIELD_MAX.bodyClass) ?? null,
    fuel: cleanCarName(record.FuelTypePrimary, FIELD_MAX.fuel) ?? null,
    codes,
    checkedAt,
  };
  return { outcome: "decoded", car };
}

/**
 * The names of a list, from the one field named, cleaned, once each regardless of letter case, in
 * order. Undefined when the answer is not a list, or holds records and not one readable name.
 */
export function readNames(records: unknown, field: string): string[] | undefined {
  if (!Array.isArray(records)) {
    return undefined;
  }
  const seen = new Map<string, string>();
  for (const record of records.slice(0, MOST_LIST_RECORDS)) {
    if (!isRecord(record)) {
      continue;
    }
    const name = cleanCarName(record[field], FIELD_MAX.model);
    if (name !== undefined && !seen.has(name.toLowerCase())) {
      seen.set(name.toLowerCase(), name);
    }
  }
  if (records.length > 0 && seen.size === 0) {
    return undefined;
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, "en"));
}

export interface VinDeskDeps {
  /** The decoder wired in, or undefined when decoding is off. */
  decoder: VinDecoder | undefined;
  clock: Clock;
  /** VIN_DECODES_DAILY_MAX: the most requests the desk makes in a UTC day, decodes and lists alike. */
  dailyMax: number;
  readTimeoutMs?: number;
  /** The most answers kept. VIN_CACHE_MAX unless a test says otherwise. */
  cacheMax?: number;
  /** Where the desk's one line about the cap goes. The console unless a test says otherwise. */
  log?: (line: string) => void;
}

type KeptDecode = Exclude<VinDecodeResult, VinNotAsked>;
type KeptList = Extract<VinListResult, { outcome: "listed" }>;
type Kept = KeptDecode | KeptList;

export class VinDesk {
  private readonly readTimeoutMs: number;
  private readonly cacheMax: number;
  private readonly log: (line: string) => void;
  /** Answers by key, oldest first, since a Map keeps the order things were put in. */
  private readonly cache = new Map<string, Kept>();
  /** Requests being asked now, so that two at once for the same thing make one request. */
  private readonly asking = new Map<string, Promise<Kept | VinNotAsked>>();
  /** The UTC day the count is for, and the requests made in it. Kept in memory only. */
  private countedFor: string | undefined;
  private requests = 0;
  /** The UTC day the cap's line was last logged, so that it is logged once a day. */
  private capLoggedFor: string | undefined;

  constructor(private readonly deps: VinDeskDeps) {
    this.readTimeoutMs = deps.readTimeoutMs ?? 10_000;
    this.cacheMax = deps.cacheMax ?? VIN_CACHE_MAX;
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  /** Whether a decoder is wired in. */
  get connected(): boolean {
    return this.deps.decoder !== undefined;
  }

  /** How many requests the desk has made to the decoder today (UTC), as it counts them. */
  requestsToday(): number {
    return this.countedFor === this.today() ? this.requests : 0;
  }

  /**
   * What the decoder says of one VIN. Never throws. The VIN must pass code's own check (vin.ts)
   * exactly as given, in upper case; anything else is `bad_query` and nothing is asked. A model
   * year, when given, is sent with it.
   */
  async decode(vin: string, modelYear?: number): Promise<VinDecodeResult> {
    try {
      const checked = typeof vin === "string" ? checkVin(vin) : undefined;
      const now = this.deps.clock.now();
      if (
        !checked?.ok ||
        checked.vin !== vin ||
        (modelYear !== undefined && !isYear(modelYear, YEAR_MIN, latestModelYear(now)))
      ) {
        return notAsked("bad_query", BAD_QUERY, VIN_CODES.badQuery);
      }
      const key = JSON.stringify(["decode", vin, modelYear ?? null]);
      const result = await this.once(key, async (decoder, checkedAt) =>
        readDecode(await decoder.decodeVin(vin, modelYear), vin, checkedAt),
      );
      return result.outcome === "listed" ? notAsked("failed", FAILED, VIN_CODES.failed) : result;
    } catch {
      return notAsked("failed", FAILED, VIN_CODES.failed);
    }
  }

  /** The makes the decoder lists for one kind of vehicle. Never throws. */
  async makes(type: VehicleType): Promise<VinListResult> {
    try {
      if (!(VEHICLE_TYPES as readonly unknown[]).includes(type)) {
        return notAsked("bad_query", BAD_QUERY, VIN_CODES.badQuery);
      }
      return asList(
        await this.once(JSON.stringify(["makes", type]), async (decoder, checkedAt) => {
          const names = readNames(await decoder.makes(type), "MakeName");
          return names ? { outcome: "listed", names, checkedAt } : undefined;
        }),
      );
    } catch {
      return notAsked("failed", FAILED, VIN_CODES.failed);
    }
  }

  /**
   * The models the decoder lists for one make in one model year, from MODELS_FROM_YEAR to the
   * latest. Never throws. The make is asked as given, trimmed.
   */
  async models(make: string, year: number): Promise<VinListResult> {
    try {
      const asked =
        typeof make === "string" ? cleanCarName(make.trim(), FIELD_MAX.make) : undefined;
      if (
        asked === undefined ||
        asked !== make.trim() ||
        !isYear(year, MODELS_FROM_YEAR, latestModelYear(this.deps.clock.now()))
      ) {
        return notAsked("bad_query", BAD_QUERY, VIN_CODES.badQuery);
      }
      return asList(
        await this.once(
          JSON.stringify(["models", asked.toUpperCase(), year]),
          async (decoder, checkedAt) => {
            const names = readNames(await decoder.models(asked, year), "Model_Name");
            return names ? { outcome: "listed", names, checkedAt } : undefined;
          },
        ),
      );
    } catch {
      return notAsked("failed", FAILED, VIN_CODES.failed);
    }
  }

  /**
   * One answer for a key: the cached one, the one being asked now, or one new request. `read` turns
   * the decoder's answer into what is kept, or undefined when it cannot be read.
   */
  private async once(
    key: string,
    read: (decoder: VinDecoder, checkedAt: Date) => Promise<Kept | undefined>,
  ): Promise<Kept | VinNotAsked> {
    const decoder = this.deps.decoder;
    if (!decoder) {
      return notAsked("off", NOT_CONNECTED, VIN_CODES.off);
    }
    const kept = this.fromCache(key);
    if (kept) {
      return kept;
    }
    const pending = this.asking.get(key);
    if (pending) {
      return pending.then((result) => (result.outcome === "not_asked" ? result : copy(result)));
    }
    const asked = this.ask(decoder, key, read);
    this.asking.set(key, asked);
    try {
      return await asked;
    } finally {
      this.asking.delete(key);
    }
  }

  private async ask(
    decoder: VinDecoder,
    key: string,
    read: (decoder: VinDecoder, checkedAt: Date) => Promise<Kept | undefined>,
  ): Promise<Kept | VinNotAsked> {
    if (!this.mayAsk()) {
      return notAsked("over_cap", OVER_CAP, VIN_CODES.overCap);
    }
    const checkedAt = this.deps.clock.now();
    let result: Kept | undefined;
    try {
      // The call and the reading of its answer in one boundary: a decoder other than the JSON one
      // could hand over a record whose field throws when it is read.
      result = await this.read(() => read(decoder, checkedAt));
    } catch (error) {
      // A failure is never cached, and the key is freed by the caller's finally.
      return failureOf(error);
    }
    if (!result) {
      return notAsked("failed", FAILED, VIN_CODES.unreadable);
    }
    this.keep(key, result);
    return copy(result);
  }

  /** A kept answer that has not run out, as a copy, or undefined. */
  private fromCache(key: string): Kept | undefined {
    const kept = this.cache.get(key);
    if (!kept) {
      return undefined;
    }
    if (this.deps.clock.now().getTime() - checkedAtOf(kept).getTime() >= VIN_CACHE_MS) {
      this.cache.delete(key);
      return undefined;
    }
    return copy(kept);
  }

  /** Keeps an answer, putting out the oldest when the map is full. */
  private keep(key: string, result: Kept): void {
    this.cache.delete(key);
    while (this.cache.size >= this.cacheMax) {
      const oldest = this.cache.keys().next();
      if (oldest.done) {
        break;
      }
      this.cache.delete(oldest.value);
    }
    if (this.cacheMax > 0) {
      this.cache.set(key, result);
    }
  }

  /**
   * Whether one more request may go today, counting it when it may. A request that then fails still
   * counts: it was made. Over the cap, one fixed line is logged once a day.
   */
  private mayAsk(): boolean {
    const day = this.today();
    if (this.countedFor !== day) {
      this.countedFor = day;
      this.requests = 0;
    }
    if (this.requests < this.deps.dailyMax) {
      this.requests += 1;
      return true;
    }
    if (this.capLoggedFor !== day) {
      this.capLoggedFor = day;
      this.log(
        `vehicles: the daily cap of ${this.deps.dailyMax} requests to the VIN decoder is reached for ${day}; requests are refused until midnight UTC`,
      );
    }
    return false;
  }

  private today(): string {
    return new Date(Math.floor(this.deps.clock.now().getTime() / DAY_MS) * DAY_MS)
      .toISOString()
      .slice(0, 10);
  }

  /** One call with a time limit, in case a decoder does not keep its own. */
  private async read<T>(work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const gaveUp = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new VinLookupError(TIMED_OUT, { code: VIN_CODES.timeout })),
          this.readTimeoutMs,
        );
        timer.unref?.();
      });
      return await Promise.race([work(), gaveUp]);
    } finally {
      clearTimeout(timer);
    }
  }
}

function isYear(value: unknown, from: number, to: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= from && value <= to;
}

function checkedAtOf(kept: Kept): Date {
  return kept.outcome === "decoded" ? kept.car.checkedAt : kept.checkedAt;
}

/** A list's answer, or a failure for anything kept under a list's key that is not a list. */
function asList(result: Kept | VinNotAsked): VinListResult {
  return result.outcome === "listed" || result.outcome === "not_asked"
    ? result
    : notAsked("failed", FAILED, VIN_CODES.failed);
}

/**
 * A failure as a result. A decoder's error can quote what it was sent, so an adapter's own error is
 * kept with its fixed words only, and any other is replaced. Reading the error is itself guarded,
 * since an error object can throw too.
 */
function failureOf(error: unknown): VinNotAsked {
  try {
    if (error instanceof VinLookupError) {
      const { message } = error;
      const { code, status } = error.details;
      if (typeof message === "string" && typeof code === "number") {
        return notAsked("failed", message, code, status);
      }
    }
  } catch {
    // Falls through to the fixed words.
  }
  return notAsked("failed", FAILED, VIN_CODES.failed);
}

function notAsked(
  reason: VinNotAskedReason,
  message: string,
  code: VinCode,
  status?: number,
): VinNotAsked {
  return {
    outcome: "not_asked",
    reason,
    message,
    code,
    ...(typeof status === "number" && Number.isInteger(status) ? { status } : {}),
  };
}

/** A copy, so that a caller who changes what it was given changes nothing kept. */
function copy(result: Kept): Kept {
  switch (result.outcome) {
    case "decoded":
      return {
        outcome: "decoded",
        car: { ...result.car, checkedAt: new Date(result.car.checkedAt) },
      };
    case "not_decoded":
      return { ...result, checkedAt: new Date(result.checkedAt) };
    case "listed":
      return { ...result, names: [...result.names], checkedAt: new Date(result.checkedAt) };
  }
}
