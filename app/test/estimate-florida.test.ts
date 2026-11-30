// Florida's table (src/estimate/florida.ts): the 67 counties' surtaxes for 2026 and 2027, the
// state's figures, the year an instant falls in, and that every figure says where it came from.

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FLORIDA_COUNTIES,
  FLORIDA_FEES_NO_PLATE,
  FLORIDA_FEES_PLATE_MOVED,
  FLORIDA_MEDIAN_DEALER_FEE,
  FLORIDA_SALES_TAX,
  FLORIDA_SURTAX_CAP,
  FLORIDA_TYPICAL_DEALER_FEE,
  floridaFeeTable,
  floridaYear,
  highestCountyRate,
  surtaxCounties,
} from "../src/estimate/florida.js";
import type { FigureSource } from "../src/estimate/types.js";
import { floridaZipCodes, floridaZipCounties } from "../src/estimate/zips.js";

const rate = (name: string, year: 2026 | 2027) => {
  const county = [...FLORIDA_COUNTIES.values()].find((each) => each.name === name);
  if (!county) {
    throw new Error(`no county ${name}`);
  }
  return (year === 2026 ? county.rate2026 : county.rate2027).value;
};

describe("Florida's county surtaxes", () => {
  it("holds the 67 counties, each once, and every county the ZIP table names", () => {
    expect(FLORIDA_COUNTIES.size).toBe(67);
    const names = [...FLORIDA_COUNTIES.values()].map((county) => county.name);
    expect(new Set(names).size).toBe(67);
    for (const zip of floridaZipCodes()) {
      for (const county of floridaZipCounties(zip) ?? []) {
        expect(FLORIDA_COUNTIES.has(county.fips), `${zip} ${county.fips}`).toBe(true);
      }
    }
    expect(FLORIDA_COUNTIES.get("12086")?.name).toBe("Miami-Dade");
    expect(FLORIDA_COUNTIES.get("12025")).toBeUndefined();
  });

  it("has the 2026 rates of DR-15DSS, from none to 2%", () => {
    expect(rate("Citrus", 2026)).toBe(0);
    expect(rate("Collier", 2026)).toBe(0);
    expect(rate("Hamilton", 2026)).toBe(200);
    expect(rate("Miami-Dade", 2026)).toBe(100);
    expect(rate("Hillsborough", 2026)).toBe(150);
    expect(rate("Orange", 2026)).toBe(50);
    expect(rate("Palm Beach", 2026)).toBe(50);
    expect(highestCountyRate(2026)).toBe(200);
    for (const county of FLORIDA_COUNTIES.values()) {
      expect([0, 50, 100, 150, 200]).toContain(county.rate2026.value);
    }
  });

  it("raises four counties on 1 January 2027 and lowers none", () => {
    const changes = [...FLORIDA_COUNTIES.values()]
      .filter((county) => county.rate2027.value !== county.rate2026.value)
      .map((county) => [county.name, county.rate2026.value, county.rate2027.value]);
    expect(changes).toEqual([
      ["Broward", 100, 125],
      ["Gadsden", 150, 200],
      ["Gilchrist", 100, 200],
      ["Gulf", 100, 150],
    ]);
    expect(highestCountyRate(2027)).toBe(200);
    for (const name of ["Broward", "Gadsden", "Gilchrist", "Gulf"]) {
      const county = [...FLORIDA_COUNTIES.values()].find((each) => each.name === name);
      expect(county?.rate2027.source.citation).toMatch(/TIP 26A01-1[4789] \(2026-11-20\)/);
    }
  });

  it("matches the research's count of ZIP codes whose counties' rates differ", () => {
    // The research counted, by every county a ZIP has land in, 97 of the 137 at 2026's rates
    // and 99 at 2027's. A wrong rate in the table would very likely move one of the two.
    const differing = (year: 2026 | 2027) =>
      floridaZipCodes().filter((zip) => {
        const rates = (floridaZipCounties(zip) ?? []).map((county) => {
          const row = FLORIDA_COUNTIES.get(county.fips);
          return year === 2026 ? row?.rate2026.value : row?.rate2027.value;
        });
        return new Set(rates).size > 1;
      }).length;
    expect(differing(2026)).toBe(97);
    expect(differing(2027)).toBe(99);
  });

  it("names the counties that count for a ZIP code's surtax, with their rates", () => {
    expect(surtaxCounties("33101", 2026)).toEqual([{ name: "Miami-Dade", rateBp: 100 }]);
    expect(surtaxCounties("33556", 2026)).toEqual([
      { name: "Hillsborough", rateBp: 150 },
      { name: "Pasco", rateBp: 100 },
    ]);
    expect(surtaxCounties("33004", 2027)).toEqual([{ name: "Broward", rateBp: 125 }]);
    expect(surtaxCounties("32004", 2026)).toBeUndefined();
  });
});

describe("the year an instant falls in", () => {
  it("turns at midnight on 1 January 2027 on Florida's eastern clock", () => {
    expect(floridaYear(new Date("2026-12-31T23:59:59-05:00"))).toBe(2026);
    expect(floridaYear(new Date("2027-01-01T04:59:59.999Z"))).toBe(2026);
    expect(floridaYear(new Date("2027-01-01T00:00:00-05:00"))).toBe(2027);
    expect(floridaYear(new Date("2027-01-01T05:00:00Z"))).toBe(2027);
  });

  it("gives 2026's figures before 2026 and 2027's from 2028 on, the last year read", () => {
    expect(floridaYear(new Date("2025-06-01T12:00:00Z"))).toBe(2026);
    expect(floridaYear(new Date("2026-11-29T12:00:00Z"))).toBe(2026);
    expect(floridaYear(new Date("2028-03-01T12:00:00Z"))).toBe(2027);
    expect(floridaYear(new Date("2031-01-01T12:00:00Z"))).toBe(2027);
    expect(() => floridaYear(new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe("the table for a year", () => {
  const in2026 = floridaFeeTable(new Date("2026-11-29T12:00:00Z"));
  const in2027 = floridaFeeTable(new Date("2027-02-01T12:00:00Z"));

  it("has the state's figures", () => {
    expect(in2026.state).toBe("FL");
    expect(in2026.year).toBe(2026);
    expect(in2027.year).toBe(2027);
    expect(in2026.salesTaxRate.value).toBe(600);
    expect(in2026.surtaxCapDollars.value).toBe(5_000);
    expect(in2026.stateFees.plateMoved.value).toEqual({ low: 80, high: 97 });
    expect(in2026.stateFees.noPlate.value).toEqual({ low: 356, high: 391 });
    expect(in2026.typicalDealerFee.value).toEqual({ low: 1_000, high: 1_300 });
    expect(FLORIDA_MEDIAN_DEALER_FEE.value).toBe(1_299);
  });

  it("gives each ZIP code a low and a high rate from the counties that count", () => {
    const zips = in2026.surtaxByZip.value;
    expect(Object.keys(zips).length).toBe(1_013);
    expect(zips["33101"]).toEqual({ low: 100, high: 100 });
    expect(zips["34102"]).toEqual({ low: 0, high: 0 });
    expect(zips["32052"]).toEqual({ low: 200, high: 200 });
    expect(zips["33556"]).toEqual({ low: 100, high: 150 });
    // Seminole holds 0.2% of 32810: under the 5%, so Orange's rate alone.
    expect(zips["32810"]).toEqual({ low: 50, high: 50 });
    // Martin and Palm Beach are both 0.5%: one figure.
    expect(zips["33438"]).toEqual({ low: 50, high: 50 });
    expect(zips["33004"]).toEqual({ low: 100, high: 100 });
    expect(in2027.surtaxByZip.value["33004"]).toEqual({ low: 125, high: 125 });
    for (const zip of ["32004", "constructor", "__proto__", "toString"]) {
      expect(Object.hasOwn(zips, zip), zip).toBe(false);
      expect(zips[zip], zip).toBeUndefined();
    }
  });
});

describe("where every figure came from", () => {
  const sources: [string, FigureSource][] = [
    ["sales tax", FLORIDA_SALES_TAX.source],
    ["surtax cap", FLORIDA_SURTAX_CAP.source],
    ["plate moved", FLORIDA_FEES_PLATE_MOVED.source],
    ["no plate", FLORIDA_FEES_NO_PLATE.source],
    ["typical dealer fee", FLORIDA_TYPICAL_DEALER_FEE.source],
    ["median dealer fee", FLORIDA_MEDIAN_DEALER_FEE.source],
    ["surtax by ZIP, 2026", floridaFeeTable(new Date("2026-06-01T12:00:00Z")).surtaxByZip.source],
    ["surtax by ZIP, 2027", floridaFeeTable(new Date("2027-06-01T12:00:00Z")).surtaxByZip.source],
    ...[...FLORIDA_COUNTIES.values()].flatMap((county): [string, FigureSource][] => [
      [`${county.name} 2026`, county.rate2026.source],
      [`${county.name} 2027`, county.rate2027.source],
    ]),
  ];

  it("carries a citation and the day it was read", () => {
    expect(sources.length).toBe(8 + 2 * 67);
    for (const [what, source] of sources) {
      expect(source.citation.length, what).toBeGreaterThan(20);
      expect(source.readOn, what).toBe("2026-11-29");
    }
  });

  it("cites DR-15DSS 2026 for the counties, and the TIP for each change", () => {
    for (const county of FLORIDA_COUNTIES.values()) {
      expect(county.rate2026.source.citation, county.name).toMatch(/DR-15DSS.*2026.*R\. 11\/25/);
      expect(county.rate2027.source.citation, county.name).toMatch(/DR-15DSS 2026|TIP 26A01-/);
    }
    expect(FLORIDA_FEES_PLATE_MOVED.source.citation).toMatch(/\$4\.60.*tax collectors/);
    expect(FLORIDA_TYPICAL_DEALER_FEE.source.citation).toMatch(/CarEdge.*2026-11-29/);
  });

  it("uses none of the figures that have no source", () => {
    const folder = new URL("../src/estimate/", import.meta.url);
    for (const name of readdirSync(folder)) {
      const text = readFileSync(new URL(name, folder), "utf8");
      for (const unsourced of [/\b899\b/, /1,?499/, /1,?500 to \$?3,?000/]) {
        expect(unsourced.test(text), `${name} ${unsourced}`).toBe(false);
      }
    }
  });
});
