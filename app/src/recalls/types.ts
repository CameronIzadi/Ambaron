// The seam to a provider of safety recalls (docs/recalls.md). The provider is NHTSA's public
// recalls API (nhtsa.ts); the stand-in is fake.ts, and the desk that cleans what either
// returns, caches it and caps the day's requests is desk.ts.
//
// What a provider returns is outside content: a manufacturer wrote it and a public agency
// passed it on. Only RecallDesk calls a provider, and it reads only the four fields the
// contract names. A provider returns its records as they came.
//
// NHTSA has no public API that says whether one car (one VIN) has an open recall. It answers
// by model year, make and model, and nearly every campaign covers only some cars of a model
// year. So what this seam can give is "the safety agency lists N campaigns for this model
// year, make and model": never that one car has an open recall, and never that it has none.

/** What is looked up: a model year, a make and a model, spelt as the listing stores them. */
export interface RecallQuery {
  year: number;
  make: string;
  model: string;
}

/**
 * What a provider answers. `records` holds the provider's records as they came, for the desk
 * to clean. `not_matched` is the provider saying it does not know the make or model as
 * spelt: NHTSA answers that with HTTP 400 and a body that still says zero results, so it is
 * kept apart from a list that is empty, and must never be read as "no recalls".
 */
export type RecallAnswer = { kind: "records"; records: unknown[] } | { kind: "not_matched" };

export interface RecallProvider {
  readonly name: string;
  /** One lookup: one request, no retry. Throws RecallLookupError and nothing else. */
  byVehicle(query: RecallQuery): Promise<RecallAnswer>;
}

/**
 * The numeric codes a RecallLookupError and a lookup that could not be asked carry. NHTSA
 * gives no codes of its own, so these are ours: a code says which of our fixed sentences was
 * used, and never anything the provider said.
 */
export const RECALL_CODES = {
  /** The request did not reach the provider. */
  unreachable: 1,
  /** The provider did not answer inside the time limit. */
  timeout: 2,
  /** The provider answered with a status this code does not take. */
  refused: 3,
  /** The answer was not in the documented shape. */
  unreadable: 4,
  /** The answer was longer than the most this code reads. */
  tooLong: 5,
  /** The provider's address was not https. */
  notHttps: 6,
  /** Something else failed. */
  failed: 7,
  /** No provider is connected. */
  off: 20,
  /** The day's requests have reached RECALLS_DAILY_MAX. */
  overCap: 21,
  /** The query was not one a provider could take. */
  badQuery: 22,
} as const;

export type RecallCode = (typeof RECALL_CODES)[keyof typeof RECALL_CODES];

/**
 * What an adapter throws. Its message is fixed wording set in the adapter, with the HTTP
 * status when there was one and one of RECALL_CODES: never the provider's or the runtime's
 * own words. The desk keeps this error's words and replaces any other error's.
 */
export class RecallLookupError extends Error {
  override readonly name = "RecallLookupError";

  constructor(
    message: string,
    readonly details: { status?: number | undefined; code: RecallCode },
  ) {
    super(message);
  }
}

/**
 * What the desk hands on about one model year, make and model, every field worked out by code
 * from the provider's records.
 */
export interface RecallFacts {
  /**
   * False when the provider did not recognise the make or model as spelt. Then the other
   * fields count nothing, and nothing may be said about recalls from them.
   */
  matched: boolean;
  /**
   * How many distinct vehicle campaigns the provider lists. Equipment campaigns (another
   * company's replacement parts) are not counted. Each campaign may cover only some cars of
   * the model year: this is never a count of recalls open on one car.
   */
  campaigns: number;
  /**
   * Whether any counted campaign carries a "do not drive" or "park outside" advisory, which
   * covers only some cars. False is not evidence that no such advisory exists: the research of
   * 2026-11-29 found the flags missing on older campaigns that NHTSA lists as do-not-drive.
   */
  parkWarning: boolean;
  /** The newest report date among the counted campaigns, as YYYY-MM-DD, or null. */
  newestReportedOn: string | null;
  /** When the provider was asked. A cached answer keeps the time it was first asked. */
  checkedAt: Date;
}

/** Why a lookup could not be asked. None of them says anything about recalls. */
export type RecallNotAskedReason = "off" | "over_cap" | "bad_query" | "failed";

/**
 * What a lookup gives its caller: three outcomes, kept apart so that a failure can never be
 * read as zero recalls.
 *
 * - `listed`: the provider knew the model, and `facts` says what it lists. `campaigns` may be
 *   0 (a model the provider knows with no campaign listed, or only equipment campaigns).
 * - `not_matched`: the provider did not know the make or model as spelt. `facts.matched` is
 *   false and its counts are zero only because nothing was counted.
 * - `not_asked`: no answer at all: off, over the day's cap, a query no provider would take,
 *   or a failure. `message` is fixed wording; `status` is the provider's HTTP status when
 *   there was one.
 */
export type RecallResult =
  | { outcome: "listed"; facts: RecallFacts & { matched: true } }
  | {
      outcome: "not_matched";
      facts: RecallFacts & {
        matched: false;
        campaigns: 0;
        parkWarning: false;
        newestReportedOn: null;
      };
    }
  | {
      outcome: "not_asked";
      reason: RecallNotAskedReason;
      message: string;
      status?: number | undefined;
      code: RecallCode;
    };

/**
 * One counted campaign, from the same four fields and nothing else: the campaign number, the
 * report date and the two advisory flags. Like the counts, it is a campaign listed for a model
 * year, make and model, never one open on a given car.
 */
export interface RecallCampaign {
  /** The campaign number, of the strict form 19V865000. */
  campaign: string;
  /** The report date as YYYY-MM-DD, or null when no record of it carried one in strict form. */
  reportedOn: string | null;
  /**
   * Whether any of the campaign's records carries a "do not drive" or "park outside" advisory.
   * False is not evidence that it has none (see RecallFacts.parkWarning).
   */
  parkWarning: boolean;
}

/**
 * What lookUpCampaigns gives: the same three outcomes as RecallResult, with the list of counted
 * campaigns beside a `listed` answer, newest report first. The list holds exactly the
 * campaigns `facts.campaigns` counts.
 */
export type RecallCampaignsResult =
  | (Extract<RecallResult, { outcome: "listed" }> & { list: RecallCampaign[] })
  | Extract<RecallResult, { outcome: "not_matched" | "not_asked" }>;
