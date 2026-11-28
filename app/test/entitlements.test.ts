// What each plan allows: one function, read by the tools, the check and the allowance
// (docs/billing.md, rule 2).

import { describe, expect, it } from "vitest";
import { entitlementsFor } from "../src/billing/entitlements.js";
import { loadConfig } from "../src/config.js";
import type { Plan } from "../src/db/schema.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("what a plan allows", () => {
  it("gives the free plan and Plus the limits the contract's table gives, by default", () => {
    const settings = loadConfig(env({}));
    expect(entitlementsFor("free", settings)).toEqual({
      searchesMax: 1,
      checkTimes: [{ hour: 9, minute: 0 }],
      textsPerMonth: 30,
      textsGrace: 5,
    });
    expect(entitlementsFor("plus", settings)).toEqual({
      searchesMax: 5,
      checkTimes: [
        { hour: 9, minute: 0 },
        { hour: 18, minute: 0 },
      ],
      textsPerMonth: 150,
      textsGrace: 20,
    });
  });

  it("takes every limit from the settings", () => {
    const settings = loadConfig(
      env({
        SEARCHES_MAX_FREE: "2",
        SEARCHES_MAX_PLUS: "9",
        CHECK_TIMES_FREE: "07:30",
        CHECK_TIMES_PLUS: "20:00,07:30,12:15",
        TEXTS_PER_MONTH_FREE: "10",
        TEXTS_PER_MONTH_PLUS: "500",
        TEXTS_GRACE_FREE: "0",
        TEXTS_GRACE_PLUS: "40",
      }),
    );
    expect(entitlementsFor("free", settings)).toEqual({
      searchesMax: 2,
      checkTimes: [{ hour: 7, minute: 30 }],
      textsPerMonth: 10,
      textsGrace: 0,
    });
    expect(entitlementsFor("plus", settings)).toEqual({
      searchesMax: 9,
      checkTimes: [
        { hour: 7, minute: 30 },
        { hour: 12, minute: 15 },
        { hour: 20, minute: 0 },
      ],
      textsPerMonth: 500,
      textsGrace: 40,
    });
  });

  it("gives anything that is not plus the free plan's limits", () => {
    const settings = loadConfig(env({}));
    for (const plan of ["", "PLUS", "premium", "__proto__"]) {
      expect(entitlementsFor(plan as Plan, settings), plan).toEqual(
        entitlementsFor("free", settings),
      );
    }
  });

  it("hands out check times that cannot change the settings", () => {
    const settings = loadConfig(env({}));
    const times = entitlementsFor("plus", settings).checkTimes;
    expect(Object.isFrozen(times)).toBe(true);
    expect(() => {
      (times as { hour: number; minute: number }[]).push({ hour: 1, minute: 0 });
    }).toThrow();
    expect(() => {
      (times[0] as { hour: number }).hour = 3;
    }).toThrow();
    expect(settings.CHECK_TIMES_PLUS).toEqual([
      { hour: 9, minute: 0 },
      { hour: 18, minute: 0 },
    ]);
    expect(entitlementsFor("plus", settings).checkTimes).toHaveLength(2);
  });
});
