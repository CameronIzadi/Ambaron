// The VIN's own check, the vPIC adapter with its own fetch, the desk and the stand-in
// (docs/vehicles.md). Nothing here reaches the network: the answers are the three vPIC answers
// fetched by hand on 6 December 2026 (test/fixtures/vpic-decodevinvalues-*.json) and made-up ones.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import {
  codesAreGood,
  MODELS_FROM_YEAR,
  readCodes,
  readDecode,
  readNames,
  VIN_CACHE_MAX,
  VinDesk,
} from "../src/vehicles/desk.js";
import { FAKE_VINS, FakeVinDecoder, fakeVinRecord } from "../src/vehicles/fake.js";
import { NhtsaVpic, VPIC_ANSWER_MAX, VPIC_DEFAULT_BASE_URL } from "../src/vehicles/nhtsa.js";
import { VIN_CODES, VinLookupError } from "../src/vehicles/types.js";
import { checkDigitOf, checkVin } from "../src/vehicles/vin.js";

type Fetch = typeof globalThis.fetch;

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/vpic-decodevinvalues-${name}.json`, import.meta.url), "utf8"),
  );
const resultOf = (name: string): Record<string, unknown> =>
  (fixture(name) as { Results: Record<string, unknown>[] }).Results[0] ?? {};

// Words the decoder's answers carry in these tests. No error or result may hold them.
const DECODER_WORDS = "DECODER-WORDS-7a21";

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

async function thrown(work: Promise<unknown>): Promise<VinLookupError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(VinLookupError);
    return error as VinLookupError;
  }
  throw new Error("nothing was thrown");
}

function said(error: VinLookupError): string {
  return [error.message, String(error), error.stack ?? "", JSON.stringify(error.details)].join(
    "\n",
  );
}

describe("the VIN's own check (49 CFR 565)", () => {
  it("works out the check digit as the regulation does, X for a remainder of ten", () => {
    expect(checkDigitOf("1HGCM82653A004353")).toBe("5");
    expect(checkDigitOf("1M8GDM9AXKP042788")).toBe("X");
    // The well-known example VIN carries 3 where its digit is 5, as vPIC's code 1 said.
    expect(checkDigitOf("1HGCM82633A004353")).toBe("5");
    for (const vin of Object.values(FAKE_VINS)) {
      expect(checkVin(vin), vin).toEqual({ ok: true, vin });
    }
  });

  it("takes a VIN as people copy it, and refuses one that is not a VIN before anything is asked", () => {
    expect(checkVin(" 1hgcm82653a004353 ")).toEqual({ ok: true, vin: "1HGCM82653A004353" });
    expect(checkVin("1HG-CM8 2653A004353")).toEqual({ ok: true, vin: "1HGCM82653A004353" });
    expect(checkVin("1HGCM82633A004353")).toEqual({ ok: false, problem: "check_digit" });
    expect(checkVin("1HGCM82653A00435")).toEqual({ ok: false, problem: "length" });
    expect(checkVin("5UXWX7C5*BA")).toEqual({ ok: false, problem: "length" });
    expect(checkVin("")).toEqual({ ok: false, problem: "length" });
    expect(checkVin("1".repeat(41))).toEqual({ ok: false, problem: "length" });
    expect(checkVin("1HGCM8265OA004353")).toEqual({ ok: false, problem: "letters_ioq" });
    expect(checkVin("IHGCM82653A004353")).toEqual({ ok: false, problem: "letters_ioq" });
    expect(checkVin("1HGCM82653A00435Q")).toEqual({ ok: false, problem: "letters_ioq" });
    expect(checkVin("1HGCM82653A00435!")).toEqual({ ok: false, problem: "characters" });
    expect(checkVin("1HGCM82653A00435é")).toEqual({ ok: false, problem: "characters" });
    expect(checkVin(42 as unknown as string)).toEqual({ ok: false, problem: "length" });
  });
});

describe("what the desk reads of a decode", () => {
  const at = new Date("2026-12-06T12:00:00Z");

  it("reads the three fixtures: clean, a check digit that does not compute, and an incomplete VIN", () => {
    expect(readDecode(resultOf("clean"), "1HGCM82653A004353", at)).toEqual({
      outcome: "decoded",
      car: {
        vin: "1HGCM82653A004353",
        modelYear: 2003,
        make: "HONDA",
        model: "Accord",
        trim: "EX-V6",
        bodyClass: "Coupe",
        fuel: "Gasoline",
        codes: "0",
        checkedAt: at,
      },
    });
    // Code 1 is among NHTSA's clean codes: make, model and trim still decode.
    expect(readDecode(resultOf("checkdigit-error"), "1HGCM82633A004353", at)).toMatchObject({
      outcome: "decoded",
      car: { codes: "1", make: "HONDA", model: "Accord", modelYear: 2003 },
    });
    // Code 6 is not, though its make and model are filled.
    expect(readDecode(resultOf("partial"), "5UXWX7C5*BA", at)).toEqual({
      outcome: "not_decoded",
      codes: "6",
      checkedAt: at,
    });
  });

  it("is about the VIN asked, or nothing it can read", () => {
    expect(readDecode(resultOf("clean"), "1HGCM82633A004353", at)).toBeUndefined();
    expect(readDecode({ ...resultOf("clean"), VIN: 4 }, "1HGCM82653A004353", at)).toBeUndefined();
    expect(readDecode("text", "1HGCM82653A004353", at)).toBeUndefined();
    expect(readDecode([resultOf("clean")], "1HGCM82653A004353", at)).toBeUndefined();
  });

  it("is good only with every code one of 0, 1, 10 and 400, and a year, a make and a model", () => {
    const vin = "1HGCM82653A004353";
    const with_ = (fields: Record<string, unknown>) =>
      readDecode({ ...resultOf("clean"), ...fields }, vin, at)?.outcome;
    expect(with_({ ErrorCode: "0, 400" })).toBe("decoded");
    expect(with_({ ErrorCode: "10" })).toBe("decoded");
    expect(with_({ ErrorCode: "1,400,10,0" })).toBe("decoded");
    expect(with_({ ErrorCode: "0,7" })).toBe("not_decoded");
    expect(with_({ ErrorCode: "" })).toBe("not_decoded");
    expect(with_({ ErrorCode: 0 })).toBe("not_decoded");
    expect(with_({ ErrorCode: "0 - clean" })).toBe("not_decoded");
    expect(with_({ Make: "" })).toBe("not_decoded");
    expect(with_({ Model: "   " })).toBe("not_decoded");
    expect(with_({ ModelYear: "" })).toBe("not_decoded");
    expect(with_({ ModelYear: "1899" })).toBe("not_decoded");
    expect(with_({ ModelYear: "2028" })).toBe("not_decoded");
    expect(with_({ ModelYear: "2027" })).toBe("decoded");
    expect(with_({ ModelYear: 2003 })).toBe("not_decoded");
  });

  it("keeps no link, markup or control character of a field, and says an empty one is unknown", () => {
    const read = readDecode(
      {
        ...resultOf("clean"),
        Make: "HONDA​",
        Model: "Accord https://bad.example/x <b>",
        Trim: "",
        BodyClass: "Sport Utility Vehicle [SUV]/Multipurpose Vehicle [MPV]",
        FuelTypePrimary: `Gasoline ${"y".repeat(100)}`,
        Note: DECODER_WORDS,
      },
      "1HGCM82653A004353",
      at,
    );
    expect(read?.outcome).toBe("decoded");
    const car = read?.outcome === "decoded" ? read.car : undefined;
    expect(car?.make).toBe("HONDA");
    expect(car?.model).toBe("Accord b");
    expect(car?.trim).toBeNull();
    expect(car?.bodyClass).toBe("Sport Utility Vehicle SUV /Multipurpose Vehicle MPV");
    expect(car?.fuel?.length).toBeLessThanOrEqual(60);
    expect(JSON.stringify(read)).not.toContain(DECODER_WORDS);
  });

  it("reads the error codes as whole numbers joined by commas, sorted and once each", () => {
    expect(readCodes("0")).toBe("0");
    expect(readCodes("400, 0,1,0")).toBe("0,1,400");
    expect(readCodes("007")).toBe("7");
    expect(readCodes("")).toBeUndefined();
    expect(readCodes("1,,2")).toBeUndefined();
    expect(readCodes("12345")).toBeUndefined();
    expect(readCodes(Array.from({ length: 11 }, () => "0").join(","))).toBeUndefined();
    expect(codesAreGood("0,1,10,400")).toBe(true);
    expect(codesAreGood("0,6")).toBe(false);
    expect(codesAreGood("")).toBe(false);
  });

  it("reads a list's names from its one field, cleaned, once each, in order", () => {
    expect(
      readNames(
        [{ MakeName: "TOYOTA" }, { MakeName: "honda" }, { MakeName: "HONDA" }, "x", { Other: 1 }],
        "MakeName",
      ),
    ).toEqual(["honda", "TOYOTA"]);
    expect(readNames([], "MakeName")).toEqual([]);
    expect(readNames([{ Model_Name: "Accord" }], "MakeName")).toBeUndefined();
    expect(readNames({ Results: [] }, "MakeName")).toBeUndefined();
  });
});

describe("the vPIC adapter", () => {
  it("says at its top that it has not met the live service, and what is not known", () => {
    const text = readFileSync(new URL("../src/vehicles/nhtsa.ts", import.meta.url), "utf8");
    const top = text.slice(0, text.indexOf("import "));
    expect(top).toContain("THIS FILE HAS NOT MET THE LIVE SERVICE");
    expect(top).toContain("6 December 2026");
    expect(top).toContain("What is not known");
  });

  it("asks one GET of DecodeVinValues, with the model year when given, and returns the one record", async () => {
    const { fetch, seen } = answering(200, fixture("clean"));
    const vpic = new NhtsaVpic({ fetch });
    expect(await vpic.decodeVin("1HGCM82653A004353")).toEqual(resultOf("clean"));
    await vpic.decodeVin("1HGCM82653A004353", 2003);
    expect(seen.map((one) => one.url)).toEqual([
      `${VPIC_DEFAULT_BASE_URL}/vehicles/DecodeVinValues/1HGCM82653A004353?format=json`,
      `${VPIC_DEFAULT_BASE_URL}/vehicles/DecodeVinValues/1HGCM82653A004353?format=json&modelyear=2003`,
    ]);
    expect(seen[0]?.init).toMatchObject({
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
    });
  });

  it("asks the lists of makes and models, the make escaped in the path", async () => {
    const { fetch, seen } = answering(200, { Count: 1, Message: "", Results: [{ MakeName: "X" }] });
    const vpic = new NhtsaVpic({ fetch, baseUrl: "https://vpic.example/api/" });
    expect(await vpic.makes("mpv")).toEqual([{ MakeName: "X" }]);
    await vpic.models("LAND ROVER", 2019);
    expect(seen.map((one) => one.url)).toEqual([
      "https://vpic.example/api/vehicles/GetMakesForVehicleType/mpv?format=json",
      "https://vpic.example/api/vehicles/GetModelsForMakeYear/make/LAND%20ROVER/modelyear/2019?format=json",
    ]);
  });

  it("takes only https", () => {
    for (const baseUrl of ["http://vpic.nhtsa.dot.gov/api", "vpic.nhtsa.dot.gov", "https://"]) {
      expect(() => new NhtsaVpic({ baseUrl }), baseUrl).toThrow(VinLookupError);
    }
  });

  it("throws in fixed words, with our code and the status, and none of the decoder's words", async () => {
    const cases: [number, unknown, Record<string, number>][] = [
      [500, DECODER_WORDS, { status: 500, code: VIN_CODES.refused }],
      [
        404,
        { Count: 0, Message: DECODER_WORDS, Results: [] },
        { status: 404, code: VIN_CODES.refused },
      ],
      [200, `${DECODER_WORDS} not json`, { status: 200, code: VIN_CODES.unreadable }],
      [
        200,
        { Count: 2, Message: DECODER_WORDS, Results: [{}] },
        { status: 200, code: VIN_CODES.unreadable },
      ],
      [200, { Message: DECODER_WORDS, Results: [{}] }, { status: 200, code: VIN_CODES.unreadable }],
      [
        200,
        { Count: 1, Message: DECODER_WORDS, Results: {} },
        { status: 200, code: VIN_CODES.unreadable },
      ],
      // A decode's envelope must hold exactly one record that is an object.
      [
        200,
        { Count: 1, Message: DECODER_WORDS, Results: [DECODER_WORDS] },
        { code: VIN_CODES.unreadable },
      ],
      [200, { Count: 0, Message: DECODER_WORDS, Results: [] }, { code: VIN_CODES.unreadable }],
    ];
    for (const [status, body, details] of cases) {
      const { fetch } = answering(status, body);
      const error = await thrown(new NhtsaVpic({ fetch }).decodeVin("1HGCM82653A004353"));
      expect(error.details, JSON.stringify(body)).toEqual(details);
      expect(said(error)).not.toContain(DECODER_WORDS);
    }
  });

  it("reads at most its bound of an answer, declared or streamed", async () => {
    const long = `{"Count":1,"Results":[{"x":"${"a".repeat(VPIC_ANSWER_MAX)}"}]}`;
    const { fetch } = answering(200, long);
    const error = await thrown(new NhtsaVpic({ fetch }).decodeVin("1HGCM82653A004353"));
    expect(error.details).toEqual({ status: 200, code: VIN_CODES.tooLong });
    const declared = (async () =>
      new Response("{}", { status: 200, headers: { "content-length": "2000000" } })) as Fetch;
    expect(
      (await thrown(new NhtsaVpic({ fetch: declared }).decodeVin("1HGCM82653A004353"))).details
        .code,
    ).toBe(VIN_CODES.tooLong);
  });

  it("says a network error and a timeout in its own words, never the runtime's", async () => {
    const broken = (async () => {
      throw new Error(`${DECODER_WORDS} https://vpic.nhtsa.dot.gov/api/vehicles/1HGCM82653A004353`);
    }) as Fetch;
    const error = await thrown(new NhtsaVpic({ fetch: broken }).decodeVin("1HGCM82653A004353"));
    expect(error.details).toEqual({ code: VIN_CODES.unreachable });
    expect(said(error)).not.toContain(DECODER_WORDS);
    expect(said(error)).not.toContain("1HGCM82653A004353");
    const slow = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(DECODER_WORDS)));
      })) as Fetch;
    const late = await thrown(
      new NhtsaVpic({ fetch: slow, timeoutMs: 20 }).decodeVin("1HGCM82653A004353"),
    );
    expect(late.details).toEqual({ code: VIN_CODES.timeout });
  });
});

describe("the VIN desk", () => {
  const desk = (
    decoder = new FakeVinDecoder(),
    more: { dailyMax?: number; cacheMax?: number } = {},
  ) => {
    const clock = new ManualClock("2026-12-06T15:00:00Z");
    const lines: string[] = [];
    const made = new VinDesk({
      decoder,
      clock,
      dailyMax: more.dailyMax ?? 100,
      ...(more.cacheMax === undefined ? {} : { cacheMax: more.cacheMax }),
      log: (line) => lines.push(line),
    });
    return { desk: made, decoder, clock, lines };
  };

  it("decodes the stand-in's cars, and says when the decoder answered with no good decode", async () => {
    const { desk: d } = desk();
    expect(await d.decode(FAKE_VINS.rav4)).toMatchObject({
      outcome: "decoded",
      car: { modelYear: 2021, make: "TOYOTA", model: "RAV4", trim: "XLE", codes: "0" },
    });
    expect(await d.decode(FAKE_VINS.model3)).toMatchObject({
      outcome: "decoded",
      car: { make: "TESLA", model: "Model 3", trim: null, fuel: "Electric" },
    });
    expect(await d.decode(FAKE_VINS.noDetail)).toMatchObject({
      outcome: "not_decoded",
      codes: "8",
    });
    expect(await d.decode("1M8GDM9AXKP042788")).toMatchObject({
      outcome: "not_decoded",
      codes: "7",
    });
  });

  it("asks nothing for a VIN that fails code's check, is not written as checked, or a year out of range", async () => {
    const { desk: d, decoder } = desk();
    for (const vin of ["1HGCM82633A004353", "1hgcm82653a004353", "1HGCM82653A00435", ""]) {
      expect(await d.decode(vin), vin).toMatchObject({
        outcome: "not_asked",
        reason: "bad_query",
        code: VIN_CODES.badQuery,
      });
    }
    expect(await d.decode(FAKE_VINS.accord, 1899)).toMatchObject({ reason: "bad_query" });
    expect(await d.decode(FAKE_VINS.accord, 2003.5)).toMatchObject({ reason: "bad_query" });
    expect(await d.models("HONDA", MODELS_FROM_YEAR - 1)).toMatchObject({ reason: "bad_query" });
    expect(await d.models(" ", 2020)).toMatchObject({ reason: "bad_query" });
    expect(await d.models("A<b>", 2020)).toMatchObject({ reason: "bad_query" });
    expect(await d.makes("boat" as "car")).toMatchObject({ reason: "bad_query" });
    expect(decoder.calls).toBe(0);
  });

  it("is off with no decoder", async () => {
    const d = new VinDesk({ decoder: undefined, clock: new ManualClock(), dailyMax: 10 });
    expect(d.connected).toBe(false);
    expect(await d.decode(FAKE_VINS.accord)).toMatchObject({ reason: "off", code: VIN_CODES.off });
    expect(await d.makes("car")).toMatchObject({ reason: "off" });
  });

  it("keeps a day's answers, a miss among them, makes one request for two asks at once, and hands out copies", async () => {
    const { desk: d, decoder, clock } = desk();
    const [one, two] = await Promise.all([d.decode(FAKE_VINS.accord), d.decode(FAKE_VINS.accord)]);
    expect(one).toEqual(two);
    expect(decoder.calls).toBe(1);
    if (one.outcome === "decoded") {
      one.car.make = "CHANGED";
    }
    expect(await d.decode(FAKE_VINS.accord)).toMatchObject({ car: { make: "HONDA" } });
    await d.decode(FAKE_VINS.noDetail);
    await d.decode(FAKE_VINS.noDetail);
    expect(decoder.calls).toBe(2);
    // The same VIN with a model year is another question.
    await d.decode(FAKE_VINS.accord, 2003);
    expect(decoder.calls).toBe(3);
    const makes = await d.makes("car");
    if (makes.outcome === "listed") {
      makes.names.push("CHANGED");
    }
    expect(await d.makes("car")).toMatchObject({
      names: ["FORD", "HONDA", "MAZDA", "TESLA", "TOYOTA"],
    });
    expect(await d.models("honda", 2020)).toMatchObject({
      names: ["Accord", "Civic", "CR-V", "Pilot"],
    });
    expect(await d.models("HONDA", 2020)).toMatchObject({ outcome: "listed" });
    expect(decoder.calls).toBe(5);
    clock.advanceMinutes(24 * 60);
    await d.decode(FAKE_VINS.accord);
    expect(decoder.calls).toBe(6);
  });

  it("never keeps a failure, and keeps an adapter's fixed words and replaces any other error's", async () => {
    const { desk: d, decoder } = desk();
    decoder.failNext();
    expect(await d.decode(FAKE_VINS.accord)).toEqual({
      outcome: "not_asked",
      reason: "failed",
      message: "the stand-in VIN decoder was told to fail",
      code: VIN_CODES.refused,
      status: 503,
    });
    expect(await d.decode(FAKE_VINS.accord)).toMatchObject({ outcome: "decoded" });
    decoder.failNext(new Error(`${DECODER_WORDS} ${FAKE_VINS.rav4}`));
    const failed = await d.decode(FAKE_VINS.rav4);
    expect(failed).toMatchObject({
      outcome: "not_asked",
      reason: "failed",
      code: VIN_CODES.failed,
    });
    expect(JSON.stringify(failed)).not.toContain(DECODER_WORDS);
    // An answer about another VIN, or a record that throws when read, is a failure not kept.
    decoder.setAnswer(
      FAKE_VINS.cx5,
      fakeVinRecord(FAKE_VINS.rav4, { year: "2021", make: "X", model: "Y" }),
    );
    expect(await d.decode(FAKE_VINS.cx5)).toMatchObject({
      outcome: "not_asked",
      code: VIN_CODES.unreadable,
    });
    const throwing = {
      get VIN(): string {
        throw new Error(DECODER_WORDS);
      },
    };
    decoder.setAnswer(FAKE_VINS.model3, throwing);
    const [a, b] = await Promise.all([d.decode(FAKE_VINS.model3), d.decode(FAKE_VINS.model3)]);
    expect(a).toMatchObject({ outcome: "not_asked", reason: "failed" });
    expect(b).toEqual(a);
    expect(JSON.stringify(a)).not.toContain(DECODER_WORDS);
    const before = decoder.calls;
    await d.decode(FAKE_VINS.model3);
    expect(decoder.calls).toBe(before + 1);
  });

  it("caps the day's requests, decodes and lists together, logs once a day and starts again at midnight UTC", async () => {
    const { desk: d, decoder, clock, lines } = desk(new FakeVinDecoder(), { dailyMax: 2 });
    await d.decode(FAKE_VINS.accord);
    await d.makes("car");
    expect(await d.decode(FAKE_VINS.rav4)).toMatchObject({
      outcome: "not_asked",
      reason: "over_cap",
      code: VIN_CODES.overCap,
    });
    await d.models("HONDA", 2020);
    expect(lines).toEqual([
      "vehicles: the daily cap of 2 requests to the VIN decoder is reached for 2026-12-06; requests are refused until midnight UTC",
    ]);
    // A cached answer costs nothing past the cap.
    expect(await d.decode(FAKE_VINS.accord)).toMatchObject({ outcome: "decoded" });
    expect(decoder.calls).toBe(2);
    expect(d.requestsToday()).toBe(2);
    clock.advanceMinutes(9 * 60);
    expect(await d.decode(FAKE_VINS.rav4)).toMatchObject({ outcome: "decoded" });
    const none = new VinDesk({ decoder, clock, dailyMax: 0, log: () => {} });
    expect(await none.decode(FAKE_VINS.cx5)).toMatchObject({ reason: "over_cap" });
  });

  it("keeps at most its bound of answers, the oldest put out first", async () => {
    expect(VIN_CACHE_MAX).toBe(5_000);
    const { desk: d, decoder } = desk(new FakeVinDecoder(), { cacheMax: 2 });
    await d.decode(FAKE_VINS.accord);
    await d.decode(FAKE_VINS.rav4);
    await d.decode(FAKE_VINS.cx5);
    await d.decode(FAKE_VINS.cx5);
    await d.decode(FAKE_VINS.rav4);
    expect(decoder.calls).toBe(3);
    await d.decode(FAKE_VINS.accord);
    expect(decoder.calls).toBe(4);
  });

  it("asks the decoder through the adapter end to end, from a fixture", async () => {
    const { fetch } = answering(200, fixture("clean"));
    const d = new VinDesk({
      decoder: new NhtsaVpic({ fetch }),
      clock: new ManualClock("2026-12-06T15:00:00Z"),
      dailyMax: 10,
    });
    expect(await d.decode("1HGCM82653A004353")).toMatchObject({
      outcome: "decoded",
      car: { make: "HONDA", model: "Accord", trim: "EX-V6", modelYear: 2003 },
    });
  });
});

describe("the files of the decoder", () => {
  it("import nothing of the database, a model, a tool or a customer", () => {
    for (const name of ["types", "vin", "nhtsa", "fake", "desk"]) {
      const text = readFileSync(new URL(`../src/vehicles/${name}.ts`, import.meta.url), "utf8");
      const imports = [...text.matchAll(/from "([^"]+)"/g)].map((match) => match[1] ?? "");
      expect(
        imports.filter((path) => !path.startsWith("./") && !path.startsWith("../core/")),
        name,
      ).toEqual([]);
    }
  });
});
