// The states with a tax-only line (src/estimate/states.ts): which they are, their rates as
// Florida DOR's chart gives them, and where each rate came from.

import { describe, expect, it } from "vitest";
import { NO_SINGLE_RATE, STATE_RATES } from "../src/estimate/states.js";

const ALL_51 = [
  "AL",
  "AK",
  "AZ",
  "AR",
  "CA",
  "CO",
  "CT",
  "DE",
  "DC",
  "FL",
  "GA",
  "HI",
  "ID",
  "IL",
  "IN",
  "IA",
  "KS",
  "KY",
  "LA",
  "ME",
  "MD",
  "MA",
  "MI",
  "MN",
  "MS",
  "MO",
  "MT",
  "NE",
  "NV",
  "NH",
  "NJ",
  "NM",
  "NY",
  "NC",
  "ND",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VT",
  "VA",
  "WA",
  "WV",
  "WI",
  "WY",
];

describe("the states with a tax-only line", () => {
  it("are Florida and the fourteen the research found fair", () => {
    expect([...STATE_RATES.keys()].sort()).toEqual([
      "FL",
      "ID",
      "IN",
      "KY",
      "MA",
      "ME",
      "MI",
      "MN",
      "MS",
      "NJ",
      "RI",
      "TX",
      "VA",
      "VT",
      "WV",
    ]);
  });

  it("put every state and the District in exactly one of the two tables", () => {
    expect(ALL_51.length).toBe(51);
    for (const state of ALL_51) {
      expect(Number(STATE_RATES.has(state)) + Number(NO_SINGLE_RATE.has(state)), state).toBe(1);
    }
    expect(STATE_RATES.size + NO_SINGLE_RATE.size).toBe(51);
  });

  it("give each group of the others its reason", () => {
    const by = (reason: string) =>
      [...NO_SINGLE_RATE.entries()].filter(([, why]) => why === reason).map(([state]) => state);
    expect(by("cap_or_two_rates").sort()).toEqual(["CT", "SC"]);
    expect(by("rate_understates")).toEqual(["OK"]);
    expect(by("another_tax")).toEqual(expect.arrayContaining(["GA", "MD", "DE", "DC", "NC"]));
    expect(by("local_taxes")).toEqual(expect.arrayContaining(["CA", "NY", "PA", "TN", "AL"]));
  });

  it("have the rates of DOR's chart (TIP 26A01-01, as of 2026-02-11)", () => {
    // Read from the chart's column "State Sales Tax Rate (does not include local taxes)".
    const rates = Object.fromEntries(
      [...STATE_RATES.values()].map((row) => [row.state, [row.rateBp, row.minimumTaxDollars]]),
    );
    expect(rates).toEqual({
      FL: [600, undefined],
      ID: [600, undefined],
      IN: [700, undefined],
      KY: [600, undefined],
      ME: [550, undefined],
      MA: [625, undefined],
      MI: [600, undefined],
      MN: [687.5, undefined],
      MS: [500, undefined],
      NJ: [662.5, undefined],
      RI: [700, undefined],
      TX: [625, undefined],
      VT: [600, undefined],
      VA: [415, 75],
      WV: [600, 30],
    });
    for (const row of STATE_RATES.values()) {
      // A rate is in whole or half basis points, so that the arithmetic stays in whole numbers.
      expect(Number.isSafeInteger(row.rateBp * 2), row.state).toBe(true);
    }
  });

  it("carry DOR's row first and the state's own source second, each read on 2026-11-29", () => {
    for (const row of STATE_RATES.values()) {
      const [first, second] = row.sources;
      if (row.state !== "FL") {
        expect(first.citation, row.state).toMatch(/^Florida DOR, TIP 26A01-01/);
        expect(first.citation, row.state).toContain(row.name);
      }
      expect(second.citation.length, row.state).toBeGreaterThan(40);
      expect(first.readOn).toBe("2026-11-29");
      expect(second.readOn).toBe("2026-11-29");
    }
  });
});
