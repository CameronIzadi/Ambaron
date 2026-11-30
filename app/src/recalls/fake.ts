// A stand-in for the recalls provider, for tests, the demo and local development. It holds a
// few made-up answers in memory and reaches nothing. Every campaign number, date and sentence
// in it is invented: any likeness to a real campaign is chance, and none of it says anything
// about a real car. It answers in the shape of NHTSA's records, free text and all, so that the
// desk's cleaning is exercised as it is for the real provider. Production refuses it
// (src/app.ts and src/config.ts).

import {
  RECALL_CODES,
  type RecallAnswer,
  RecallLookupError,
  type RecallProvider,
  type RecallQuery,
} from "./types.js";

/** One record in the provider's raw shape, with the fields NHTSA's records carry. */
export interface FakeRecallRecord {
  Manufacturer?: unknown;
  NHTSACampaignNumber?: unknown;
  parkIt?: unknown;
  parkOutSide?: unknown;
  overTheAirUpdate?: unknown;
  ReportReceivedDate?: unknown;
  Component?: unknown;
  Summary?: unknown;
  Consequence?: unknown;
  Remedy?: unknown;
  Notes?: unknown;
  ModelYear?: unknown;
  Make?: unknown;
  Model?: unknown;
  [other: string]: unknown;
}

/** A made-up record for a campaign, with made-up words where the provider has its own. */
export function fakeRecord(
  query: RecallQuery,
  campaign: string,
  reported: string,
  flags: { parkIt?: unknown; parkOutSide?: unknown } = { parkIt: false, parkOutSide: false },
): FakeRecallRecord {
  return {
    Manufacturer: `${query.make} (made-up maker for tests)`,
    NHTSACampaignNumber: campaign,
    ...flags,
    overTheAirUpdate: false,
    ReportReceivedDate: reported,
    Component: "MADE-UP COMPONENT",
    Summary: "A made-up summary for the stand-in. It describes no real recall.",
    Consequence: "A made-up consequence.",
    Remedy: "A made-up remedy.",
    Notes: "Made-up notes.",
    ModelYear: String(query.year),
    Make: query.make.toUpperCase(),
    Model: query.model.toUpperCase(),
  };
}

const crv = (year: number) => ({ year, make: "Honda", model: "CR-V" });

/**
 * The stand-in's answers, the same every time, so that tests and the demo can rely on them
 * (docs/recalls.md, "The stand-in"). The stand-in listings hold Honda CR-Vs of 2019 to 2024
 * and Toyota RAV4s of 2020 to 2025.
 *
 * - Honda CR-V 2019: three vehicle campaigns, one with a park-outside advisory, plus an
 *   equipment campaign and a malformed record, neither of which counts.
 * - Honda CR-V 2020: two campaigns, one of them listed twice.
 * - Honda CR-V 2021: two campaigns, one with a do-not-drive advisory.
 * - Honda CR-V 2022: three campaigns, one with no report date the desk can read.
 * - Honda CR-V 2023 and 2024: one campaign each.
 * - Toyota RAV4 2020 to 2025: matched, with no campaign listed.
 * - Anything else, the Mazda CX-5 among them: not matched, as NHTSA answers a spelling it does
 *   not know.
 */
function madeUpAnswers(): Map<string, RecallAnswer> {
  const answers = new Map<string, RecallAnswer>();
  const records = (query: RecallQuery, list: FakeRecallRecord[]) => {
    answers.set(keyOf(query), { kind: "records", records: list });
  };
  records(crv(2019), [
    fakeRecord(crv(2019), "19V990101", "05/12/2019"),
    fakeRecord(crv(2019), "20V990102", "14/03/2020", { parkIt: false, parkOutSide: true }),
    fakeRecord(crv(2019), "22V990103", "22/08/2022"),
    // Another company's replacement part: an equipment campaign, not counted.
    fakeRecord(crv(2019), "19E990104", "01/02/2023"),
    // A record the provider might send in a broken form: dropped by the desk.
    { ...fakeRecord(crv(2019), "19V990105", "01/01/2024"), NHTSACampaignNumber: 19_990_105 },
  ]);
  records(crv(2020), [
    fakeRecord(crv(2020), "20V990201", "09/06/2020"),
    fakeRecord(crv(2020), "21V990202", "30/11/2021"),
    fakeRecord(crv(2020), "21V990202", "30/11/2021"),
  ]);
  records(crv(2021), [
    fakeRecord(crv(2021), "21V990301", "17/02/2021", { parkIt: true, parkOutSide: false }),
    fakeRecord(crv(2021), "23V990302", "04/07/2023"),
  ]);
  records(crv(2022), [
    fakeRecord(crv(2022), "22V990401", "11/01/2022"),
    fakeRecord(crv(2022), "23V990402", "2023-05-19"),
    fakeRecord(crv(2022), "24V990403", "28/02/2024"),
  ]);
  records(crv(2023), [fakeRecord(crv(2023), "24V990501", "12/09/2024")]);
  records(crv(2024), [fakeRecord(crv(2024), "25V990601", "03/03/2025")]);
  for (let year = 2020; year <= 2025; year += 1) {
    records({ year, make: "Toyota", model: "RAV4" }, []);
  }
  return answers;
}

/**
 * The key an answer is held by: the year and the names in lower case, trimmed, as a JSON
 * tuple, so that no name can hold a separator that makes two queries one key.
 */
function keyOf(query: RecallQuery): string {
  return JSON.stringify([
    query.year,
    query.make.trim().toLowerCase(),
    query.model.trim().toLowerCase(),
  ]);
}

export class FakeRecalls implements RecallProvider {
  readonly name = "stand-in";
  /** Every query received, including ones that then failed. */
  readonly queries: RecallQuery[] = [];
  private readonly answers = madeUpAnswers();
  private failure: RecallLookupError | Error | undefined;

  /** How many lookups the stand-in has been asked. */
  get calls(): number {
    return this.queries.length;
  }

  /**
   * Sets what the stand-in answers for one model year, make and model: records in the
   * provider's raw shape (anything at all, to test the desk), or "not_matched".
   */
  setAnswer(query: RecallQuery, answer: readonly unknown[] | "not_matched"): void {
    this.answers.set(
      keyOf(query),
      answer === "not_matched"
        ? { kind: "not_matched" }
        : { kind: "records", records: [...answer] },
    );
  }

  /**
   * Makes the next lookup fail, once. By default as the adapter fails when the provider is
   * down; a test may pass any error, to see that the desk keeps none of its words.
   */
  failNext(
    error: RecallLookupError | Error = new RecallLookupError(
      "the stand-in recalls provider was told to fail",
      { status: 503, code: RECALL_CODES.refused },
    ),
  ): void {
    this.failure = error;
  }

  async byVehicle(query: RecallQuery): Promise<RecallAnswer> {
    this.queries.push({ ...query });
    const failure = this.failure;
    if (failure) {
      this.failure = undefined;
      throw failure;
    }
    const answer = this.answers.get(keyOf(query));
    if (!answer) {
      return { kind: "not_matched" };
    }
    return answer.kind === "records"
      ? { kind: "records", records: structuredClone(answer.records) }
      : { kind: "not_matched" };
  }
}
