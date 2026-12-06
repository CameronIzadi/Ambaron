// The state rules of the free check (src/check/rules.ts): every figure has its citation and the
// day it was read, the dated figures apply only on their dates, and the states whose figure was
// not read have no cap.

import { describe, expect, it } from "vitest";
import {
  CAP_NOT_READ,
  DOC_FEE_NOTICES,
  type DocFeeLookup,
  dayIn,
  docFeeTable,
  repairTaxTable,
  tableRules,
} from "../src/check/rules.js";

const NOW = new Date("2026-12-06T17:00:00Z");

function shape(lookup: DocFeeLookup) {
  if (lookup.status !== "rule") {
    throw new Error(`expected a rule, got ${lookup.status}`);
  }
  return lookup.rule.shape;
}

describe("every figure has a source", () => {
  it("each documentation fee step, repair rule, add-on rule and notice has a citation and readOn", () => {
    const sources = [
      ...docFeeTable().flatMap((entry) => entry.sources),
      ...[...repairTaxTable().values()].map((rule) => rule.source),
      tableRules.usuallyOptionalAddOns().source,
      tableRules.californiaAddOns(NOW).creditSale,
      tableRules.californiaAddOns(NOW).carsAct,
      tableRules.floridaRepairFeeStatement(),
      tableRules.floridaTradeInCredit(),
      ...[...DOC_FEE_NOTICES.values()].map((notice) => notice.source),
    ];
    expect(sources.length).toBeGreaterThan(30);
    for (const source of sources) {
      expect(source?.citation.length).toBeGreaterThan(10);
      expect(source?.readOn).toBe("2026-12-06");
    }
  });

  it("names the thirteen states with a required notice, as data", () => {
    expect([...DOC_FEE_NOTICES.keys()].sort()).toEqual(
      ["AR", "FL", "IA", "IL", "IN", "LA", "MD", "MN", "MO", "NY", "OH", "PA", "WA"].sort(),
    );
  });
});

describe("documentation fee caps on 2026-12-06", () => {
  it.each([
    ["AR", 12_900],
    ["NY", 17_500],
    ["IA", 18_000],
    ["WA", 20_000],
    ["LA", 43_600],
    ["MD", 80_000],
    ["MO", 62_079],
  ])("%s caps it at %i cents", (state, cap) => {
    expect(shape(tableRules.docFeeRule(state, NOW))).toEqual({ kind: "flat", capCents: cap });
  });

  it("gives the two-tier and lesser-of states", () => {
    expect(shape(tableRules.docFeeRule("CA", NOW))).toMatchObject({
      kind: "two_tiers",
      highCents: 8_500,
      lowCents: 7_000,
    });
    expect(shape(tableRules.docFeeRule("OR", NOW))).toMatchObject({
      highCents: 25_000,
      lowCents: 20_000,
    });
    expect(shape(tableRules.docFeeRule("PA", NOW))).toMatchObject({
      highCents: 49_000,
      lowCents: 40_900,
    });
    expect(shape(tableRules.docFeeRule("MN", NOW))).toEqual({
      kind: "lesser_of",
      capCents: 35_000,
      percentBp: 1_000,
    });
    expect(shape(tableRules.docFeeRule("MI", NOW))).toEqual({
      kind: "lesser_of",
      capCents: 28_000,
      percentBp: 500,
    });
  });

  it("gives Indiana's enforcement level, Texas's filing level and Florida's no cap", () => {
    expect(shape(tableRules.docFeeRule("IN", NOW))).toEqual({
      kind: "enforcement_level",
      levelCents: 26_172,
    });
    expect(shape(tableRules.docFeeRule("TX", NOW))).toEqual({
      kind: "cost_filing",
      levelCents: 22_500,
    });
    expect(shape(tableRules.docFeeRule("fl", NOW))).toEqual({ kind: "no_cap" });
  });

  it("has no cap for Illinois, Ohio and Rhode Island, with the reason", () => {
    for (const state of ["IL", "OH", "RI"]) {
      const lookup = tableRules.docFeeRule(state, NOW);
      expect(lookup.status).toBe("cap_not_read");
      expect(CAP_NOT_READ.get(state)?.reason.length).toBeGreaterThan(20);
    }
    expect(docFeeTable().map((entry) => entry.state)).not.toContain("IL");
  });

  it("has nothing for a state not read", () => {
    expect(tableRules.docFeeRule("GA", NOW)).toEqual({ status: "not_read" });
    expect(tableRules.docFeeRule("", NOW)).toEqual({ status: "not_read" });
  });
});

describe("figures by date", () => {
  it("chooses Pennsylvania's figure by the year on the state's clock", () => {
    expect(shape(tableRules.docFeeRule("PA", new Date("2025-06-01T12:00:00Z")))).toMatchObject({
      highCents: 47_700,
    });
    // 2026-01-01 at 04:30 UTC is still 2025 in Pennsylvania.
    expect(shape(tableRules.docFeeRule("PA", new Date("2026-01-01T04:30:00Z")))).toMatchObject({
      highCents: 47_700,
    });
    expect(shape(tableRules.docFeeRule("PA", new Date("2026-01-01T05:30:00Z")))).toMatchObject({
      highCents: 49_000,
    });
  });

  it("applies no figure past the years read", () => {
    const next = new Date("2027-03-01T12:00:00Z");
    for (const state of ["PA", "MO", "LA", "MI"]) {
      expect(tableRules.docFeeRule(state, next).status).toBe("no_figure_for_date");
    }
    // Flat caps that are not indexed hold.
    expect(tableRules.docFeeRule("NY", next).status).toBe("rule");
  });

  it("starts Indiana's level on 2026-07-01 and Maryland's $800 on 2024-07-01", () => {
    expect(tableRules.docFeeRule("IN", new Date("2026-06-30T12:00:00Z")).status).toBe(
      "no_figure_for_date",
    );
    expect(shape(tableRules.docFeeRule("MD", new Date("2024-06-30T12:00:00Z")))).toEqual({
      kind: "flat",
      capCents: 50_000,
    });
    expect(tableRules.docFeeRule("MN", new Date("2025-06-30T12:00:00Z")).status).toBe(
      "no_figure_for_date",
    );
  });

  it("turns on the CARS Act on 2026-10-01 in California", () => {
    expect(tableRules.californiaAddOns(new Date("2026-09-30T12:00:00Z")).carsAct).toBeNull();
    expect(tableRules.californiaAddOns(new Date("2026-10-01T12:00:00Z")).carsAct).not.toBeNull();
  });

  it("refuses an instant that is not a time", () => {
    expect(() => dayIn(new Date(Number.NaN), "America/New_York")).toThrow(RangeError);
  });
});

describe("repair labour tax", () => {
  it("names the states that do not tax separately stated labour", () => {
    for (const state of ["TX", "IL", "GA", "MI"]) {
      expect(tableRules.repairLabourTax(state, "not_stated")?.kind).toBe("labour_exempt");
    }
  });

  it("exempts California's labour on a used car only", () => {
    expect(tableRules.repairLabourTax("CA", "used")?.kind).toBe("labour_exempt");
    expect(tableRules.repairLabourTax("CA", "certified")?.kind).toBe("labour_exempt");
    expect(tableRules.repairLabourTax("CA", "new")).toBeUndefined();
    expect(tableRules.repairLabourTax("CA", "not_stated")).toBeUndefined();
  });

  it("names the states that tax the whole bill, and leaves Ohio unsettled", () => {
    for (const state of ["FL", "NY", "NC", "PA"]) {
      expect(tableRules.repairLabourTax(state, "used")?.kind).toBe("whole_bill");
    }
    expect(tableRules.repairLabourTax("OH", "used")).toBeUndefined();
  });

  it("calls three add-on kinds usually optional, from the CFPB", () => {
    expect(tableRules.usuallyOptionalAddOns().value).toEqual([
      "service_contract",
      "gap",
      "credit_insurance",
    ]);
    expect(tableRules.usuallyOptionalAddOns().source.citation).toContain("CFPB");
  });
});
