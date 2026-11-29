// The NHTSA recalls adapter, tested with its own fetch: nothing here reaches the network. The
// answers are made up, in the shapes the investigation of 29 November 2026 recorded.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NHTSA_ANSWER_MAX, NhtsaRecalls, recallParams } from "../src/recalls/nhtsa.js";
import { RECALL_CODES, RecallLookupError, type RecallQuery } from "../src/recalls/types.js";

type Fetch = typeof globalThis.fetch;

// Words the provider's answers carry in these tests. No error may hold them.
const PROVIDER_WORDS = "PROVIDER-WORDS-4c1e";

const CRV: RecallQuery = { year: 2019, make: "honda", model: "CR-V" };

interface Seen {
  url: string;
  init: RequestInit | undefined;
}

function answering(status: number, body: unknown): { fetch: Fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as Fetch;
  return { fetch: fake, seen };
}

/** One record as the investigation saw it, with made-up words. */
function record(campaign: string) {
  return {
    Manufacturer: "Made-up maker",
    NHTSACampaignNumber: campaign,
    parkIt: false,
    parkOutSide: false,
    overTheAirUpdate: false,
    ReportReceivedDate: "05/12/2019",
    Component: "MADE-UP",
    Summary: "Made-up summary.\r\nSecond line.",
    Consequence: "Made-up.",
    Remedy: "Made-up.",
    Notes: "Made-up.",
    ModelYear: "2019",
    Make: "HONDA",
    Model: "CR-V",
  };
}

const ZERO_BODY = { Count: 0, Message: "Results returned successfully", results: [] };

async function refusal(work: Promise<unknown>): Promise<RecallLookupError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(RecallLookupError);
    return error as RecallLookupError;
  }
  throw new Error("nothing was thrown");
}

function said(error: RecallLookupError): string {
  return [error.message, String(error), error.stack ?? "", JSON.stringify(error.details)].join(
    "\n",
  );
}

describe("the NHTSA adapter's notice", () => {
  it("says at its top that it has not met the live service, and what is not known", () => {
    const text = readFileSync(new URL("../src/recalls/nhtsa.ts", import.meta.url), "utf8");
    const top = text.slice(0, text.indexOf("import "));
    expect(top).toContain("THIS FILE HAS NOT MET THE LIVE SERVICE");
    expect(top).toContain("29 November 2026");
    expect(top).toContain("What is not known");
    expect(top).toContain("Rate limits");
  });
});

describe("the NHTSA adapter's request", () => {
  it("is one GET to recallsByVehicle with make, model and modelYear", async () => {
    const { fetch, seen } = answering(200, { Count: 1, Message: "x", results: [record("19V1")] });
    await new NhtsaRecalls({ fetch }).byVehicle(CRV);
    expect(seen).toHaveLength(1);
    const [request] = seen as [Seen];
    expect(request.url).toBe(
      "https://api.nhtsa.gov/recalls/recallsByVehicle?make=honda&model=CR-V&modelYear=2019",
    );
    expect(request.init?.method).toBe("GET");
    // Keyless: nothing but what it accepts.
    expect(request.init?.headers).toEqual({ accept: "application/json" });
    // A redirect is not followed: it could lead off https.
    expect(request.init?.redirect).toBe("error");
  });

  it("writes a hyphen as it is, a space as %20 and an ampersand escaped", () => {
    const cases: [RecallQuery, string][] = [
      [{ year: 2019, make: "ford", model: "F-150" }, "make=ford&model=F-150&modelYear=2019"],
      [
        { year: 2019, make: "jeep", model: "Grand Cherokee" },
        "make=jeep&model=Grand%20Cherokee&modelYear=2019",
      ],
      [
        { year: 2019, make: "tesla", model: "Model 3" },
        "make=tesla&model=Model%203&modelYear=2019",
      ],
      [
        { year: 2019, make: "Rolls & Sons", model: "A+B=C" },
        "make=Rolls%20%26%20Sons&model=A%2BB%3DC&modelYear=2019",
      ],
      [
        { year: 2019, make: " mercedes-benz ", model: " C300 " },
        "make=mercedes-benz&model=C300&modelYear=2019",
      ],
    ];
    for (const [query, expected] of cases) {
      expect(recallParams(query)).toBe(expected);
      const parsed = new URLSearchParams(expected);
      expect(parsed.get("make")).toBe(query.make.trim());
      expect(parsed.get("model")).toBe(query.model.trim());
    }
  });

  it("asks at the base address given, without a doubled slash", async () => {
    const { fetch, seen } = answering(200, ZERO_BODY);
    await new NhtsaRecalls({ fetch, baseUrl: "https://nhtsa.example/" }).byVehicle(CRV);
    expect(seen[0]?.url.startsWith("https://nhtsa.example/recalls/recallsByVehicle?")).toBe(true);
  });

  it("refuses an address that is not https, in fixed words", () => {
    for (const baseUrl of ["http://api.nhtsa.gov", "api.nhtsa.gov", "ftp://api.nhtsa.gov", ""]) {
      expect(() => new NhtsaRecalls({ baseUrl }), baseUrl).toThrow(
        new RecallLookupError("the recalls provider's address must be https", {
          code: RECALL_CODES.notHttps,
        }),
      );
    }
  });
});

describe("the NHTSA adapter's answers", () => {
  it("returns a 200's records as they came", async () => {
    const results = [record("19V865000"), record("06E023000"), { odd: true }, "text"];
    const { fetch } = answering(200, {
      Count: 4,
      Message: "Results returned successfully",
      results,
    });
    expect(await new NhtsaRecalls({ fetch }).byVehicle(CRV)).toEqual({
      kind: "records",
      records: results,
    });
  });

  it("takes a 200 with no results as a known model with nothing listed", async () => {
    const { fetch } = answering(200, ZERO_BODY);
    expect(await new NhtsaRecalls({ fetch }).byVehicle(CRV)).toEqual({
      kind: "records",
      records: [],
    });
  });

  it("takes a 400 with the zero-count body as not matched", async () => {
    const { fetch } = answering(400, ZERO_BODY);
    expect(await new NhtsaRecalls({ fetch }).byVehicle({ ...CRV, model: "CRV" })).toEqual({
      kind: "not_matched",
    });
  });

  it("takes any other refusal as an error in fixed words, with its status and none of the provider's words", async () => {
    const cases: [number, unknown][] = [
      [400, { Count: 1, Message: PROVIDER_WORDS, results: [] }],
      [400, { Count: 0, Message: PROVIDER_WORDS, results: [record("19V1")] }],
      [400, { Count: 0, Message: PROVIDER_WORDS }],
      [400, { error: PROVIDER_WORDS }],
      [400, `${PROVIDER_WORDS} not json`],
      [400, ""],
      [404, ZERO_BODY],
      [429, { Message: PROVIDER_WORDS }],
      [500, `<html>${PROVIDER_WORDS}</html>`],
      [503, ZERO_BODY],
      [201, ZERO_BODY],
      [302, ""],
    ];
    for (const [status, body] of cases) {
      const { fetch } = answering(status, body);
      const error = await refusal(new NhtsaRecalls({ fetch }).byVehicle(CRV));
      expect(error.message, `${status} ${JSON.stringify(body)}`).toBe(
        "the recalls provider refused the lookup",
      );
      expect(error.details).toEqual({ status, code: RECALL_CODES.refused });
      expect(said(error)).not.toContain(PROVIDER_WORDS);
    }
  });

  it("takes a 200 that is not the documented shape as unreadable", async () => {
    for (const body of [
      `${PROVIDER_WORDS} not json`,
      "",
      "[]",
      "null",
      JSON.stringify({ Count: 1, Message: PROVIDER_WORDS }),
      JSON.stringify({ Count: 1, results: { 0: record("19V1") } }),
      JSON.stringify([record("19V1")]),
    ]) {
      const { fetch } = answering(200, body);
      const error = await refusal(new NhtsaRecalls({ fetch }).byVehicle(CRV));
      expect(error.message, body).toBe("the recalls provider's answer could not be read");
      expect(error.details).toEqual({ status: 200, code: RECALL_CODES.unreadable });
      expect(said(error)).not.toContain(PROVIDER_WORDS);
    }
  });

  it("reads no more than its bound of an answer", async () => {
    const long = JSON.stringify({
      Count: 1,
      Message: PROVIDER_WORDS,
      results: [{ Summary: "x".repeat(NHTSA_ANSWER_MAX) }],
    });
    // Once with no length declared, as a body sent in pieces, and once with one.
    let pulled = 0;
    const streamed = (async () => {
      const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
        },
      });
      return new Response(stream, { status: 200 });
    }) as Fetch;
    const error = await refusal(new NhtsaRecalls({ fetch: streamed }).byVehicle(CRV));
    expect(error.message).toBe("the recalls provider's answer was too long to read");
    expect(error.details).toEqual({ status: 200, code: RECALL_CODES.tooLong });
    // It stopped soon after the bound, not at the end of an endless body.
    expect(pulled * 64 * 1024).toBeLessThan(NHTSA_ANSWER_MAX + 3 * 64 * 1024);

    const declared = (async () =>
      new Response(long, {
        status: 200,
        headers: { "content-length": String(new TextEncoder().encode(long).byteLength) },
      })) as Fetch;
    const second = await refusal(new NhtsaRecalls({ fetch: declared }).byVehicle(CRV));
    expect(second.details.code).toBe(RECALL_CODES.tooLong);
    expect(said(second)).not.toContain(PROVIDER_WORDS);

    // Just under the bound is read.
    const under = JSON.stringify({
      Count: 1,
      Message: "x",
      results: [{ Summary: "y".repeat(NHTSA_ANSWER_MAX - 100) }],
    });
    const { fetch } = answering(200, under);
    expect((await new NhtsaRecalls({ fetch }).byVehicle(CRV)).kind).toBe("records");
  });

  it("gives up after its time limit", async () => {
    const fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(PROVIDER_WORDS)));
      })) as Fetch;
    const error = await refusal(new NhtsaRecalls({ fetch, timeoutMs: 20 }).byVehicle(CRV));
    expect(error.message).toBe("the recalls provider did not answer in time");
    expect(error.details).toEqual({ code: RECALL_CODES.timeout });
    expect(said(error)).not.toContain(PROVIDER_WORDS);
  });

  it("gives up on a body that stops arriving", async () => {
    const fetch = ((_input: unknown, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"Count":1,'));
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    }) as Fetch;
    const error = await refusal(new NhtsaRecalls({ fetch, timeoutMs: 20 }).byVehicle(CRV));
    expect(error.details.code).toBe(RECALL_CODES.timeout);
  });

  it("reports a network error in fixed words, without the runtime's", async () => {
    const fetch = (async () => {
      throw new TypeError(`fetch failed: ${PROVIDER_WORDS} https://api.nhtsa.gov/...`);
    }) as Fetch;
    const error = await refusal(new NhtsaRecalls({ fetch }).byVehicle(CRV));
    expect(error.message).toBe("the recalls provider could not be reached");
    expect(error.details).toEqual({ code: RECALL_CODES.unreachable });
    expect(said(error)).not.toContain(PROVIDER_WORDS);
  });
});
