// The check eval's grader and its case format (scripts/eval-check.ts), on one hand-made case with
// no picture (test/check-eval-tiny-case.json). Nothing here reads a picture or reaches a model.

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type EvalCase,
  grade,
  inputOf,
  missingFiles,
  readCase,
  readCases,
  renderTables,
  tallyByField,
  tallyOf,
} from "../scripts/eval-check.js";
import type { Reading, RepairReading } from "../src/check/types.js";

const TINY = join(process.cwd(), "test", "check-eval-tiny-case.json");

/** The tiny case in a cases folder of its own, as the eval finds cases. */
function casesFolder(): string {
  const root = mkdtempSync(join(tmpdir(), "check-eval-"));
  mkdirSync(join(root, "tiny-repair"));
  copyFileSync(TINY, join(root, "tiny-repair", "case.json"));
  return root;
}

function tinyCase(): EvalCase {
  return readCase(join(casesFolder(), "tiny-repair"));
}

function expectedRepair(): RepairReading {
  const expected = tinyCase().expected;
  if (expected.kind !== "repair") {
    throw new Error("the tiny case is a repair");
  }
  return expected.reading;
}

/** The key with a change made to a copy of its reading. */
function readingWith(edit: (reading: RepairReading) => void): Reading {
  const reading = structuredClone(expectedRepair());
  edit(reading);
  return { kind: "repair", reading };
}

function outcomesOf(expected: Reading, actual: Reading, field: string) {
  return grade(expected, actual)
    .fields.filter((graded) => graded.field === field)
    .map((graded) => graded.outcome);
}

describe("the case format", () => {
  it("reads the tiny case, and says which pictures it lacks", () => {
    const folder = casesFolder();
    const [one] = readCases(folder, undefined);
    expect(one?.id).toBe("tiny-repair");
    expect(one?.kindHint).toBe("repair");
    expect(one?.input).toEqual({ pages: ["page-1.jpg"] });
    expect(missingFiles([one as EvalCase])).toEqual(["tiny-repair/page-1.jpg"]);
    // A dry run stands in for a missing picture; a real run never does.
    expect(inputOf(one as EvalCase, true)).toMatchObject({ pages: [{ type: "image/jpeg" }] });
    expect(() => inputOf(one as EvalCase, false)).toThrow(/no file page-1.jpg/);
    writeFileSync(join(folder, "tiny-repair", "page-1.jpg"), "not really a picture");
    expect(missingFiles([one as EvalCase])).toEqual([]);
  });

  it("refuses a case whose id is not its folder's, a path out of its folder, or a key off the schema", () => {
    const json = JSON.parse(readFileSync(TINY, "utf8"));
    const write = (name: string, value: unknown) => {
      const root = mkdtempSync(join(tmpdir(), "check-eval-"));
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "case.json"), JSON.stringify(value));
      return join(root, name);
    };
    expect(() => readCase(write("other-name", json))).toThrow(/has the id tiny-repair/);
    expect(() =>
      readCase(write("tiny-repair", { ...json, input: { pages: ["../secret.jpg"] } })),
    ).toThrow(/case format/);
    expect(() =>
      readCase(write("tiny-repair", { ...json, input: { pages: ["page.gif"] } })),
    ).toThrow(/case format/);
    const offSchema = structuredClone(json);
    offSchema.expected.reading.total.amountCents = 337.07;
    expect(() => readCase(write("tiny-repair", offSchema))).toThrow(/expected/);
    expect(() => readCases(casesFolder(), ["no-such-case"])).toThrow(/no case is named/);
  });
});

describe("the grader", () => {
  it("finds a reading the same as its key right in every field", () => {
    const expected: Reading = { kind: "repair", reading: expectedRepair() };
    const graded = grade(expected, structuredClone(expected));
    const tally = tallyOf(graded.fields);
    expect(tally).toEqual({
      right: graded.fields.length,
      wrong: 0,
      wrongly_unreadable: 0,
      invented: 0,
    });
    expect(graded.linesMissing).toBe(0);
    expect(graded.linesExtra).toBe(0);
    // Fields, labels, categories and plain values are each graded; code's page count is not.
    const fields = graded.fields.map((field) => field.field);
    expect(fields).toContain("total");
    expect(fields).toContain("total.label");
    expect(fields).toContain("fees[].category");
    expect(fields).toContain("taxes[].rate");
    expect(fields).toContain("parts[].unitPrice");
    expect(fields).toContain("vehicle.condition");
    expect(fields).toContain("documentType");
    expect(fields).not.toContain("pagesReceived");
  });

  it("holds money to the cent and reads words without case or spacing", () => {
    const expected = readingWith(() => undefined);
    const actual = readingWith((reading) => {
      reading.total = { ...reading.total, printed: "$337.08", amountCents: 33_708 };
      reading.shop.city = { ...reading.shop.city, value: "  ORLANDO " };
      reading.subtotal = { ...reading.subtotal, label: "sub  total" };
    });
    expect(outcomesOf(expected, actual, "total")).toEqual(["wrong"]);
    expect(outcomesOf(expected, actual, "shop.city")).toEqual(["right"]);
    expect(outcomesOf(expected, actual, "subtotal.label")).toEqual(["wrong"]);
  });

  it("counts a value where the key has none as invented, and a figure not read as wrongly unreadable", () => {
    const expected = readingWith(() => undefined);
    const actual = readingWith((reading) => {
      // The key says not on the document and unreadable; the reading has values for both.
      reading.amountPaid = {
        state: "read",
        printed: "$0.00",
        amountCents: 0,
        label: "Paid",
        page: 1,
      };
      reading.balanceDue = {
        ...reading.balanceDue,
        state: "read",
        printed: "$337.07",
        amountCents: 33_707,
      };
      reading.vehicle.vin = { state: "read", value: "4T1B11HK0JU000000", page: 1 };
      // The key reads it; the reading could not.
      reading.subtotal = { ...reading.subtotal, state: "unreadable", amountCents: null };
      // The key says not on the document; the reading says the line is there but unreadable.
      reading.partsSubtotal = { ...reading.partsSubtotal, state: "unreadable" };
    });
    expect(outcomesOf(expected, actual, "amountPaid")).toEqual(["invented"]);
    expect(outcomesOf(expected, actual, "balanceDue")).toEqual(["invented"]);
    expect(outcomesOf(expected, actual, "vehicle.vin")).toEqual(["invented"]);
    expect(outcomesOf(expected, actual, "subtotal")).toEqual(["wrongly_unreadable"]);
    expect(outcomesOf(expected, actual, "partsSubtotal")).toEqual(["wrong"]);
    expect(tallyOf(grade(expected, actual).fields).invented).toBe(3);
  });

  it("matches lines whatever their order, and counts lines missing and lines invented", () => {
    const expected = readingWith((reading) => {
      reading.fees.push({
        ...(reading.fees[0] as RepairReading["fees"][number]),
        printed: "$5.00",
        amountCents: 500,
        label: "Disposal",
        category: "environmental",
      });
    });
    const reordered = readingWith((reading) => {
      const shop = reading.fees[0] as RepairReading["fees"][number];
      reading.fees = [
        {
          ...shop,
          printed: "$5.00",
          amountCents: 500,
          label: "Disposal",
          category: "environmental",
        },
        shop,
      ];
    });
    expect(tallyOf(grade(expected, reordered).fields)).toMatchObject({ wrong: 0, invented: 0 });

    const oneMissingOneExtra = readingWith((reading) => {
      reading.parts.push(structuredClone(reading.parts[0] as RepairReading["parts"][number]));
    });
    const graded = grade(expected, oneMissingOneExtra);
    expect(graded.linesMissing).toBe(1);
    expect(graded.linesExtra).toBe(1);
    // The fee line the reading lacks is wrong in each field; the part it added is invented.
    expect(
      graded.fields.filter((field) => field.field === "fees[]").map((field) => field.outcome),
    ).toEqual(["right", "wrong"]);
    expect(
      graded.fields.filter(
        (field) => field.field.startsWith("parts[]") && field.outcome === "invented",
      ),
    ).toHaveLength(4);
  });

  it("finds every value of a reading of the wrong kind invented, and every field of the key wrong", () => {
    const expected: Reading = {
      kind: "none",
      documentType: "not_a_quote_or_estimate",
      legibility: "clear",
    };
    const actual = readingWith(() => undefined);
    const graded = grade(expected, actual);
    expect(graded.fields[0]).toEqual({ field: "kind", outcome: "wrong" });
    expect(tallyOf(graded.fields).invented).toBeGreaterThan(15);
    expect(tallyOf(graded.fields).right).toBe(0);

    const missed = grade(actual, expected);
    expect(tallyOf(missed.fields)).toMatchObject({ right: 0, invented: 0 });
    expect(tallyOf(missed.fields).wrong).toBe(missed.fields.length);

    const none: Reading = { kind: "none", documentType: "unreadable", legibility: "unreadable" };
    expect(tallyOf(grade(expected, none).fields)).toEqual({
      right: 1,
      wrong: 2,
      wrongly_unreadable: 0,
      invented: 0,
    });
  });

  it("adds up by field across reads, and renders the tables with the invented count", () => {
    const expected = readingWith(() => undefined);
    const inventing = readingWith((reading) => {
      reading.amountPaid = {
        state: "read",
        printed: "$10.00",
        amountCents: 1_000,
        label: "Paid",
        page: 1,
      };
    });
    const first = grade(expected, expected).fields;
    const second = grade(expected, inventing).fields;
    const byField = tallyByField([first, second]);
    expect(byField.get("amountPaid")).toEqual({
      right: 1,
      wrong: 0,
      wrongly_unreadable: 0,
      invented: 1,
    });
    expect([...byField.keys()][0]).toBe("kind");
    const lines = renderTables([
      {
        case: "tiny-repair",
        run: 1,
        ok: true,
        cause: null,
        httpStatus: null,
        tally: tallyOf(second),
        linesMissing: 0,
        linesExtra: 0,
        costMicros: 2_500,
        ms: 10,
        fields: second,
        reading: inventing,
      },
      {
        case: "tiny-repair",
        run: 2,
        ok: false,
        cause: "refused",
        httpStatus: null,
        tally: null,
        linesMissing: 0,
        linesExtra: 0,
        costMicros: null,
        ms: 10,
        fields: [],
        reading: null,
      },
    ]);
    const text = lines.join("\n");
    expect(text).toContain("INVENTED: 1");
    expect(text).toContain("of which 1 failed (refused 1)");
    expect(text).toContain("with 1 reads of unknown cost");
    expect(text).toMatch(/amountPaid\s+0\s+0\s+0\s+1/);
  });
});
