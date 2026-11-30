// The table of Florida ZIP codes and their counties (src/estimate/florida-zips.ts), checked as
// committed, without the Census file it was built from. When CENSUS_ZCTA_COUNTY_FILE names that
// file, the table is also rebuilt from it and compared byte for byte.

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { floridaZipsSource, readFloridaZips } from "../scripts/build-florida-zips.js";
import { FLORIDA_ZIP_ROWS, FLORIDA_ZIPS_SOURCE } from "../src/estimate/florida-zips.js";
import {
  COUNTY_SHARE_MIN_BP,
  countingCounties,
  floridaZipCount,
  floridaZipCounties,
} from "../src/estimate/zips.js";

// Florida's 67 counties by FIPS code: the odd numbers 001 to 133, with Dade's old 025 replaced by
// Miami-Dade's 086 (Census Bureau county codes).
const FLORIDA_COUNTIES = new Set(
  [...Array.from({ length: 67 }, (_, at) => 2 * at + 1).filter((code) => code !== 25), 86].map(
    (code) => `12${String(code).padStart(3, "0")}`,
  ),
);

describe("the Florida ZIP code table", () => {
  it("holds about as many ZIP codes as the research counted, sorted and each once", () => {
    // The research counted 1,013 ZCTAs touching Florida, 137 of them in more than one county.
    expect(FLORIDA_COUNTIES.size).toBe(67);
    expect(floridaZipCount()).toBe(1_013);
    expect(FLORIDA_ZIP_ROWS.length).toBe(1_013);
    const zips = FLORIDA_ZIP_ROWS.map((row) => row.split(" ")[0]);
    expect([...zips].sort()).toEqual(zips);
    expect(new Set(zips).size).toBe(zips.length);
    const crossing = FLORIDA_ZIP_ROWS.filter((row) => row.split(" ").length > 2);
    expect(crossing.length).toBe(137);
  });

  it("gives only Florida's counties, with shares that add up to all of each ZIP code", () => {
    for (const row of FLORIDA_ZIP_ROWS) {
      const zip = row.split(" ")[0] ?? "";
      expect(zip).toMatch(/^3[234]\d{3}$/);
      const counties = floridaZipCounties(zip) ?? [];
      expect(counties.length, zip).toBeGreaterThan(0);
      for (const county of counties) {
        expect(FLORIDA_COUNTIES.has(county.fips), `${zip} ${county.fips}`).toBe(true);
        expect(Number.isSafeInteger(county.shareBp) && county.shareBp >= 0, zip).toBe(true);
      }
      // Each share is rounded down on its own, so the sum falls short of 10000 by less than one
      // basis point a county, and is never over.
      const sum = counties.reduce((total, county) => total + county.shareBp, 0);
      expect(sum, zip).toBeLessThanOrEqual(10_000);
      expect(10_000 - sum, zip).toBeLessThan(counties.length);
      const shares = counties.map((county) => county.shareBp);
      expect(
        [...shares].sort((a, b) => b - a),
        zip,
      ).toEqual(shares);
    }
  });

  it("puts ZIP codes that can be checked by hand in their counties", () => {
    // From the Census file: each of these has all its land in one county.
    const one = (zip: string) => floridaZipCounties(zip)?.map((county) => county.fips);
    expect(one("33101")).toEqual(["12086"]); // Miami, Miami-Dade
    expect(one("34102")).toEqual(["12021"]); // Naples, Collier
    expect(one("34465")).toEqual(["12017"]); // Beverly Hills, Citrus
    expect(one("32052")).toEqual(["12047"]); // Jasper, Hamilton
    expect(one("33004")).toEqual(["12011"]); // Dania Beach, Broward
    // Odessa: about 53% Hillsborough and 47% Pasco by land.
    expect(floridaZipCounties("33556")).toEqual([
      { fips: "12057", shareBp: 5_335 },
      { fips: "12101", shareBp: 4_664 },
    ]);
  });

  it("counts a county for the surtax only from 5% of the ZIP code's land", () => {
    expect(COUNTY_SHARE_MIN_BP).toBe(500);
    // 32810, Orlando: Seminole holds 0.2% of the land, so Orange counts alone.
    expect(floridaZipCounties("32810")?.length).toBe(2);
    expect(countingCounties("32810")?.map((county) => county.fips)).toEqual(["12095"]);
    // 33440, Clewiston: Palm Beach holds 4.7%, under the line.
    expect(countingCounties("33440")?.map((county) => county.fips)).toEqual(["12051"]);
    // 32008, Branford: four counties, the smallest with 5.4%, so all four count.
    expect(countingCounties("32008")?.length).toBe(4);
    expect(countingCounties("33556")?.length).toBe(2);
  });

  it("does not hold a ZIP code of post-office boxes, nor anything that is not a ZIP code", () => {
    // 32004, Ponte Vedra Beach: a Florida ZIP code of post-office boxes, with no ZCTA.
    for (const zip of ["32004", "30301", "99999", "", "3310", "331011", "__proto__", "toString"]) {
      expect(floridaZipCounties(zip), zip).toBeUndefined();
      expect(countingCounties(zip), zip).toBeUndefined();
    }
  });

  it("says where it came from and when it was read", () => {
    expect(FLORIDA_ZIPS_SOURCE.citation).toMatch(/Census Bureau/);
    expect(FLORIDA_ZIPS_SOURCE.readOn).toBe("2026-11-29");
  });
});

describe("rebuilding the table", () => {
  const census = process.env.CENSUS_ZCTA_COUNTY_FILE;
  const present = census !== undefined && census !== "" && existsSync(census);

  it.skipIf(!present)("gives the committed file byte for byte from the Census file", () => {
    const rebuilt = floridaZipsSource(readFloridaZips(readFileSync(census as string, "utf8")));
    const committed = readFileSync(
      new URL("../src/estimate/florida-zips.ts", import.meta.url),
      "utf8",
    );
    expect(rebuilt === committed).toBe(true);
  });

  const header =
    String.fromCharCode(0xfeff) +
    "OID_ZCTA5_20|GEOID_ZCTA5_20|NAMELSAD_ZCTA5_20|AREALAND_ZCTA5_20|AREAWATER_ZCTA5_20|MTFCC_ZCTA5_20|CLASSFP_ZCTA5_20|FUNCSTAT_ZCTA5_20|OID_COUNTY_20|GEOID_COUNTY_20|NAMELSAD_COUNTY_20|AREALAND_COUNTY_20|AREAWATER_COUNTY_20|MTFCC_COUNTY_20|CLASSFP_COUNTY_20|FUNCSTAT_COUNTY_20|AREALAND_PART|AREAWATER_PART";
  const row = (zip: string, zipLand: number, county: string, part: number) =>
    `1|${zip}|ZCTA5 ${zip}|${zipLand}|0|G6350|B5|S|2|${county}|A County|9|0|G4020|H1|A|${part}|0`;

  it("rounds a share down, so a county just under 5% is never stored as 5%", () => {
    // The review's case: 4,996 of 100,000 is 4.996%, which half up stored as 500, a share the
    // surtax counts. Rounded down it is 499. Exactly 5% stays 500, and is counted.
    const text = [
      header,
      row("33010", 100_000, "12086", 95_004),
      row("33010", 100_000, "12011", 4_996),
      row("33011", 1_000_000, "12086", 950_000),
      row("33011", 1_000_000, "12011", 50_000),
      row("33012", 1_000_000, "12086", 950_001),
      row("33012", 1_000_000, "12011", 49_999),
    ].join("\n");
    const shares = readFloridaZips(text).map((entry) => [
      entry.zip,
      entry.counties.map((county) => county.shareBp),
    ]);
    expect(shares).toEqual([
      ["33010", [9_500, 499]],
      ["33011", [9_500, 500]],
      ["33012", [9_500, 499]],
    ]);
    // The runtime counts a county from COUNTY_SHARE_MIN_BP (zips.ts): 500 counts, 499 does not.
    expect(COUNTY_SHARE_MIN_BP).toBe(500);
  });

  it("reads a small file of the Census layout, leaving out water and other states", () => {
    const text = [
      header,
      row("33002", 300, "12086", 200),
      row("33002", 300, "12011", 100),
      row("33002", 300, "12099", 0),
      row("30301", 50, "13121", 50),
      "||||||||3|12001|Alachua County|9|0|G4020|H1|A|5|0",
      row("32001", 7, "12001", 7),
      "",
    ].join("\r\n");
    expect(readFloridaZips(text)).toEqual([
      { zip: "32001", counties: [{ county: "12001", shareBp: 10_000 }] },
      {
        zip: "33002",
        counties: [
          { county: "12086", shareBp: 6_666 },
          { county: "12011", shareBp: 3_333 },
        ],
      },
    ]);
    expect(() => readFloridaZips("GEOID_ZCTA5_20|AREALAND_PART\n")).toThrow(/no column/);
  });
});
