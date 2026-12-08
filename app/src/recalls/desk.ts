// The one caller of a recalls provider (docs/recalls.md, rule 2). What a provider returns is
// outside content, so the desk reads four fields of a record and nothing else: the campaign
// number, the report date and the two advisory flags, each held to a strict form. No free
// text of a record (its summary, consequence, remedy, component, notes or manufacturer) is
// read, kept, logged or handed on: nothing here needs it, and it is someone else's words.
//
// The desk keeps a day's answers in memory, since many buyers' cars share a model year, make
// and model, and caps the requests of a day, so that a fault cannot hammer a public service
// that charges nothing. It knows nothing of a buyer: it takes a query and a clock.

import { cleanRef } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import {
  RECALL_CODES,
  type RecallCampaign,
  type RecallCampaignsResult,
  type RecallCode,
  type RecallFacts,
  RecallLookupError,
  type RecallNotAskedReason,
  type RecallProvider,
  type RecallQuery,
  type RecallResult,
} from "./types.js";

const DAY_MS = 86_400_000;
/** How long an answer is kept. The provider's data is refreshed daily, by its own metadata. */
export const RECALLS_CACHE_MS = DAY_MS;
/** The most answers kept at once. Far more than the model years, makes and models in use. */
export const RECALLS_CACHE_MAX = 5_000;
/** The most records read from one answer. The research's longest list was 30. */
export const MOST_RECORDS = 500;
const NAME_MAX = 60;
/** The earliest model year NHTSA's own list of years began with, read on 2026-11-29. */
const YEAR_MIN = 1949;

// Two digits, a capital letter and six digits, as in 19V865000.
const CAMPAIGN = /^\d{2}[A-Z]\d{6}$/;
// The report date as the API writes it, day first: "05/12/2019" is 5 December 2019.
const REPORT_DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;

const NOT_CONNECTED = "no recalls provider is connected";
const OVER_CAP =
  "the day's lookups of safety recalls have reached their cap, so none is asked until tomorrow (UTC)";
const BAD_QUERY = "a recall lookup needs a model year, a make and a model";
const FAILED = "the recall lookup failed";
const TIMED_OUT = "the recalls provider did not answer in time";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a campaign is of the vehicle itself. The provider's list for a model year also
 * holds other companies' recalls of replacement equipment, such as aftermarket lamps
 * (06E023000). The pattern, V as the third character for a vehicle campaign and E for
 * equipment, was observed in the provider's answers on 2026-11-29: no NHTSA page read that
 * day states it.
 */
export function isVehicleCampaign(campaign: string): boolean {
  return campaign[2] === "V";
}

/**
 * A report date as YYYY-MM-DD, or null. The API writes DD/MM/YYYY (the research's evidence:
 * "25/03/2021", and 19V865000's "05/12/2019", which fits its remedy starting in January 2020),
 * so it is read strictly as that, and anything else, a day that does not exist among it, is no
 * date.
 */
export function readReportDate(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = REPORT_DATE.exec(value);
  if (!match) {
    return null;
  }
  const [, dd, mm, yyyy] = match as unknown as [string, string, string, string];
  const day = Number(dd);
  const month = Number(mm);
  const year = Number(yyyy);
  const check = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC carries a 31 June into July. Such a date is not taken.
  if (
    year < 1900 ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * What a provider's records say, worked out from the four fields alone. A record that is not
 * an object, or whose campaign number is not of the strict form, is dropped and the rest are
 * kept. A campaign is counted once, however many times it is listed. A flag counts only when
 * it is the boolean true: a string, a number or a missing key is not a warning, and not
 * evidence that there is none either.
 */
export function factsFrom(
  records: readonly unknown[],
): Pick<RecallFacts, "campaigns" | "parkWarning" | "newestReportedOn"> {
  const campaigns = new Set<string>();
  let parkWarning = false;
  let newest: string | null = null;
  for (const raw of records.slice(0, MOST_RECORDS)) {
    if (!isRecord(raw)) {
      continue;
    }
    const campaign = raw.NHTSACampaignNumber;
    if (typeof campaign !== "string" || !CAMPAIGN.test(campaign) || !isVehicleCampaign(campaign)) {
      continue;
    }
    campaigns.add(campaign);
    if (raw.parkIt === true || raw.parkOutSide === true) {
      parkWarning = true;
    }
    const reported = readReportDate(raw.ReportReceivedDate);
    // YYYY-MM-DD compares as text in the order of the days.
    if (reported !== null && (newest === null || reported > newest)) {
      newest = reported;
    }
  }
  return { campaigns: campaigns.size, parkWarning, newestReportedOn: newest };
}

/**
 * The counted campaigns themselves, by the same reading as factsFrom and nothing more: the
 * same records kept, the same campaigns counted, each once. A campaign listed more than once
 * carries the newest report date among its records and a warning when any of them has one.
 * Newest report first, then by campaign number, so that the order never depends on the
 * provider's.
 */
export function campaignsFrom(records: readonly unknown[]): RecallCampaign[] {
  const byNumber = new Map<string, RecallCampaign>();
  for (const raw of records.slice(0, MOST_RECORDS)) {
    if (!isRecord(raw)) {
      continue;
    }
    const campaign = raw.NHTSACampaignNumber;
    if (typeof campaign !== "string" || !CAMPAIGN.test(campaign) || !isVehicleCampaign(campaign)) {
      continue;
    }
    const reported = readReportDate(raw.ReportReceivedDate);
    const warns = raw.parkIt === true || raw.parkOutSide === true;
    const seen = byNumber.get(campaign);
    if (!seen) {
      byNumber.set(campaign, { campaign, reportedOn: reported, parkWarning: warns });
      continue;
    }
    if (reported !== null && (seen.reportedOn === null || reported > seen.reportedOn)) {
      seen.reportedOn = reported;
    }
    seen.parkWarning ||= warns;
  }
  return [...byNumber.values()].sort((a, b) => {
    const left = a.reportedOn ?? "";
    const right = b.reportedOn ?? "";
    if (left !== right) {
      return left < right ? 1 : -1;
    }
    return a.campaign < b.campaign ? -1 : a.campaign > b.campaign ? 1 : 0;
  });
}

export interface RecallDeskDeps {
  /** The provider wired in, or undefined when recalls are off. */
  provider: RecallProvider | undefined;
  clock: Clock;
  /** RECALLS_DAILY_MAX: the most requests the desk makes in a UTC day. */
  dailyMax: number;
  readTimeoutMs?: number;
  /** The most answers kept. RECALLS_CACHE_MAX unless a test says otherwise. */
  cacheMax?: number;
  /** Where the desk's one line about the cap goes. The console unless a test says otherwise. */
  log?: (line: string) => void;
}

type Kept = Extract<RecallResult, { outcome: "listed" | "not_matched" }>;
type NotAsked = Extract<RecallResult, { outcome: "not_asked" }>;
/** An answer as it is kept: the result every caller gets, and the campaigns behind it. */
interface Entry {
  result: Kept;
  list: readonly RecallCampaign[];
}

export class RecallDesk {
  private readonly readTimeoutMs: number;
  private readonly cacheMax: number;
  private readonly log: (line: string) => void;
  /** Answers by key, oldest first, since a Map keeps the order things were put in. */
  private readonly cache = new Map<string, Entry>();
  /** Lookups being asked now, so that two at once for the same car make one request. */
  private readonly asking = new Map<string, Promise<Entry | NotAsked>>();
  /** The UTC day the count is for, and the requests made in it. Kept in memory only. */
  private countedFor: string | undefined;
  private requests = 0;
  /** The UTC day the cap's line was last logged, so that it is logged once a day. */
  private capLoggedFor: string | undefined;

  constructor(private readonly deps: RecallDeskDeps) {
    this.readTimeoutMs = deps.readTimeoutMs ?? 10_000;
    this.cacheMax = deps.cacheMax ?? RECALLS_CACHE_MAX;
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  /** Whether a provider is wired in. */
  get connected(): boolean {
    return this.deps.provider !== undefined;
  }

  /** How many requests the desk has made to the provider today (UTC), as it counts them. */
  requestsToday(): number {
    return this.countedFor === this.today() ? this.requests : 0;
  }

  /**
   * What the provider lists for one model year, make and model. Never throws: anything that
   * goes wrong is a `not_asked` result, which says nothing about recalls. One request at most,
   * with the make and model asked exactly as given (trimmed): no other spelling is tried, so a
   * miss is `not_matched`.
   */
  async lookUp(query: RecallQuery): Promise<RecallResult> {
    try {
      const found = await this.lookUpOnce(query);
      return "list" in found ? copy(found.result) : found;
    } catch {
      // The last boundary: a query whose fields throw when read, say. Every known failure is
      // already a result by here, and this keeps the promise that lookUp never throws.
      return notAsked("failed", FAILED, RECALL_CODES.failed);
    }
  }

  /**
   * The same lookup as lookUp, from the same cache and under the same cap, with the counted
   * campaigns beside a `listed` answer (docs/recalls.md, "The campaigns behind a count"). For
   * the owner's alerts, which need to know which campaigns are new; lookUp's callers get
   * exactly what they got before. Never throws.
   */
  async lookUpCampaigns(query: RecallQuery): Promise<RecallCampaignsResult> {
    try {
      const found = await this.lookUpOnce(query);
      if (!("list" in found)) {
        return found;
      }
      const result = copy(found.result);
      if (result.outcome !== "listed") {
        return result;
      }
      return { ...result, list: found.list.map((one) => ({ ...one })) };
    } catch {
      return notAsked("failed", FAILED, RECALL_CODES.failed);
    }
  }

  private async lookUpOnce(query: RecallQuery): Promise<Entry | NotAsked> {
    const asked = checkQuery(query, this.deps.clock.now());
    if (!asked) {
      return notAsked("bad_query", BAD_QUERY, RECALL_CODES.badQuery);
    }
    const provider = this.deps.provider;
    if (!provider) {
      return notAsked("off", NOT_CONNECTED, RECALL_CODES.off);
    }
    // A tuple written as JSON, so that no make or model can hold the separator: joined with
    // "|", make "A|B" with model "C" and make "A" with model "B|C" were one key.
    const key = JSON.stringify([asked.year, asked.make.toLowerCase(), asked.model.toLowerCase()]);
    const kept = this.fromCache(key);
    if (kept) {
      return kept;
    }
    // Both the cached and the shared answer are copied by the public methods on the way out.
    const pending = this.asking.get(key);
    if (pending) {
      return pending;
    }
    const lookup = this.ask(provider, asked, key);
    this.asking.set(key, lookup);
    try {
      return await lookup;
    } finally {
      this.asking.delete(key);
    }
  }

  private async ask(
    provider: RecallProvider,
    query: RecallQuery,
    key: string,
  ): Promise<Entry | NotAsked> {
    if (!this.mayAsk()) {
      return notAsked("over_cap", OVER_CAP, RECALL_CODES.overCap);
    }
    const checkedAt = this.deps.clock.now();
    let result: Entry | undefined;
    try {
      const answer: unknown = await this.read(() => provider.byVehicle(query));
      // Read inside the same boundary as the call: the seam takes raw objects, and a provider
      // other than the JSON one could hand over a record whose field throws when it is read.
      result = resultOf(answer, checkedAt);
    } catch (error) {
      // A failure is never cached, and the key is freed by the caller's finally.
      return failureOf(error);
    }
    if (!result) {
      return notAsked("failed", FAILED, RECALL_CODES.unreadable);
    }
    this.keep(key, result);
    return result;
  }

  /** A kept answer that has not run out, or undefined. The public methods copy it. */
  private fromCache(key: string): Entry | undefined {
    const kept = this.cache.get(key);
    if (!kept) {
      return undefined;
    }
    if (
      this.deps.clock.now().getTime() - kept.result.facts.checkedAt.getTime() >=
      RECALLS_CACHE_MS
    ) {
      this.cache.delete(key);
      return undefined;
    }
    return kept;
  }

  /** Keeps an answer, putting out the oldest when the map is full. */
  private keep(key: string, result: Entry): void {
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
   * Whether one more request may go today, counting it when it may. A request that then fails
   * still counts: it was made. Over the cap, one fixed line is logged once a day.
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
        `recalls: the daily cap of ${this.deps.dailyMax} requests is reached for ${day}; lookups are refused until midnight UTC`,
      );
    }
    return false;
  }

  private today(): string {
    return new Date(Math.floor(this.deps.clock.now().getTime() / DAY_MS) * DAY_MS)
      .toISOString()
      .slice(0, 10);
  }

  /** One call with a time limit, in case a provider does not keep its own. */
  private async read<T>(work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const gaveUp = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new RecallLookupError(TIMED_OUT, { code: RECALL_CODES.timeout })),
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

/**
 * The query as it is asked, or undefined when no provider could take it: a whole model year
 * from 1949 to next year, and a make and a model of 1 to 60 characters, trimmed, with no
 * control or invisible character. The make and model are not otherwise changed, since the
 * provider matches them as spelt.
 */
function checkQuery(query: RecallQuery, now: Date): RecallQuery | undefined {
  if (!isRecord(query)) {
    return undefined;
  }
  const { year } = query;
  const nextYear = now.getUTCFullYear() + 1;
  if (typeof year !== "number" || !Number.isInteger(year) || year < YEAR_MIN || year > nextYear) {
    return undefined;
  }
  const make = typeof query.make === "string" ? cleanRef(query.make.trim(), NAME_MAX) : undefined;
  const model =
    typeof query.model === "string" ? cleanRef(query.model.trim(), NAME_MAX) : undefined;
  if (make === undefined || model === undefined) {
    return undefined;
  }
  return { year, make, model };
}

/** What a provider's answer says, or undefined when it is not one of the seam's two shapes. */
function resultOf(answer: unknown, checkedAt: Date): Entry | undefined {
  if (isRecord(answer) && answer.kind === "not_matched") {
    return {
      result: {
        outcome: "not_matched",
        facts: {
          matched: false,
          campaigns: 0,
          parkWarning: false,
          newestReportedOn: null,
          checkedAt,
        },
      },
      list: [],
    };
  }
  if (isRecord(answer) && answer.kind === "records" && Array.isArray(answer.records)) {
    return {
      result: {
        outcome: "listed",
        facts: { matched: true, ...factsFrom(answer.records), checkedAt },
      },
      list: campaignsFrom(answer.records),
    };
  }
  return undefined;
}

/**
 * A failure as a result. A provider's error can quote what it was sent or what it holds, so an
 * adapter's own error is kept with its fixed words only, and any other is replaced. Reading the
 * error is itself guarded, since an error object can throw too.
 */
function failureOf(error: unknown): NotAsked {
  try {
    if (error instanceof RecallLookupError) {
      const { message } = error;
      const { code, status } = error.details;
      if (typeof message === "string" && typeof code === "number") {
        return notAsked("failed", message, code, status);
      }
    }
  } catch {
    // Falls through to the fixed words.
  }
  return notAsked("failed", FAILED, RECALL_CODES.failed);
}

function notAsked(
  reason: RecallNotAskedReason,
  message: string,
  code: RecallCode,
  status?: number,
): NotAsked {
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
  return {
    ...result,
    facts: { ...result.facts, checkedAt: new Date(result.facts.checkedAt) },
  } as Kept;
}
