// Who is in Florida for the Buying Pass (src/billing/pass-florida.ts): the plan's features' table
// of Florida ZIP codes, compared with every five-digit code the `zipcodes` package marks FL. The
// two disagree only where the table has no land to give: codes of post-office boxes alone, or of
// one building or organisation. Those are Florida's by the package, and the pass takes them.

import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { isFloridaZip } from "../src/billing/pass-florida.js";
import { floridaZipCodes } from "../src/estimate/zips.js";

const require = createRequire(import.meta.url);
const zipcodes = require("zipcodes") as { codes: Record<string, { state?: string }> };

const marked = Object.keys(zipcodes.codes).filter(
  (zip) => /^\d{5}$/.test(zip) && zipcodes.codes[zip]?.state === "FL",
);
const table = new Set(floridaZipCodes());

describe("who is in Florida for the pass", () => {
  it("is every code of the features' table, and every code the zipcodes package marks FL", () => {
    for (const zip of table) {
      expect(isFloridaZip(zip), zip).toBe(true);
    }
    for (const zip of marked) {
      expect(isFloridaZip(zip), zip).toBe(true);
    }
  });

  it("disagrees with the package only on codes the table holds no land for, which it takes from the package", () => {
    // Every code of the table is one the package marks FL.
    const markedSet = new Set(marked);
    expect([...table].filter((zip) => !markedSet.has(zip))).toEqual([]);
    // The package's FL codes the table does not hold: post-office boxes and single-address codes,
    // 481 of 1,494 as read on 2026-11-30. A change to either list shows here.
    const onlyPackage = marked.filter((zip) => !table.has(zip));
    expect({ table: table.size, marked: marked.length, onlyPackage: onlyPackage.length }).toEqual({
      table: 1013,
      marked: 1494,
      onlyPackage: 481,
    });
    // Three of them, a Jacksonville and two Miami post-office codes, are Florida's for the pass.
    for (const zip of ["32099", "33102", "33197"]) {
      expect(onlyPackage, zip).toContain(zip);
      expect(isFloridaZip(zip), zip).toBe(true);
    }
  });

  it("is no code of another state, of the armed forces, or anything that is not five digits", () => {
    for (const zip of [
      "30303",
      "34002",
      "34090",
      "43004",
      "31999",
      "35001",
      "3310",
      "331011",
      "33l01",
      " 33101",
      "",
    ]) {
      expect(isFloridaZip(zip), zip).toBe(false);
    }
  });
});
