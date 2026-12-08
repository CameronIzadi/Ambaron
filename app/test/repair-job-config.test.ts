// The repair job's settings (docs/repair-job.md, "Settings").

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig, SettingsError } from "../src/config.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("the repair job's settings", () => {
  it("is off unless set, with the contract's defaults", () => {
    const config = loadConfig(env({}));
    expect(config.REPAIR_JOB).toBe("off");
    expect(config.STRIPE_PRICE_REPAIR_JOB).toBeUndefined();
    expect(config.REPAIR_JOB_PRICE_CENTS).toBe(1500);
    expect(config.REPAIR_JOB_DAYS).toBe(7);
    expect(config.REPAIR_JOB_SAVING_MIN_CENTS).toBe(100);
    expect(config.REPAIR_JOB_REFUND_REPLAY_MARGIN_MINUTES).toBe(60);
  });

  it("is in the example file, every setting", () => {
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const name of [
      "REPAIR_JOB",
      "STRIPE_PRICE_REPAIR_JOB",
      "REPAIR_JOB_PRICE_CENTS",
      "REPAIR_JOB_DAYS",
      "REPAIR_JOB_SAVING_MIN_CENTS",
      "REPAIR_JOB_REFUND_REPLAY_MARGIN_MINUTES",
    ]) {
      expect(example, name).toContain(`# ${name}=`);
    }
  });

  it("starts from a checked estimate", () => {
    expect(() => loadConfig(env({ REPAIR_JOB: "stand-in" }))).toThrow(SettingsError);
    expect(() => loadConfig(env({ REPAIR_JOB: "stand-in" }))).toThrow(/CHECK on/);
    expect(() => loadConfig(env({ REPAIR_JOB: "stand-in", CHECK: "stand-in" }))).not.toThrow();
  });

  it("finds and calls shops through the shops service when it is on", () => {
    expect(() => loadConfig(env({ REPAIR_JOB: "on", CHECK: "stand-in" }))).toThrow(/SHOPS on/);
    expect(() =>
      loadConfig(
        env({ REPAIR_JOB: "on", CHECK: "stand-in", SHOPS: "stand-in", SHOPS_CALLER: "stand-in" }),
      ),
    ).not.toThrow();
  });

  it("is refused on while no caller places a shop's call", () => {
    const on = { REPAIR_JOB: "on", CHECK: "stand-in", SHOPS: "stand-in" };
    expect(() => loadConfig(env(on))).toThrow(/needs a shop caller/);
    expect(() => loadConfig(env({ ...on, SHOPS_CALLER: "off" }))).toThrow(/needs a shop caller/);
    // The voice engine with no number to call back on places no shop's call.
    expect(() => loadConfig(env({ ...on, VOICE: "stand-in", LINE_LOOKUP: "stand-in" }))).toThrow(
      /needs a shop caller/,
    );
    expect(() =>
      loadConfig(
        env({
          ...on,
          VOICE: "stand-in",
          LINE_LOOKUP: "stand-in",
          VOICE_CALLBACK_NUMBER: "+13055550199",
        }),
      ),
    ).not.toThrow();
    // The stand-in shops side calls nobody, and needs no caller.
    expect(() => loadConfig(env({ REPAIR_JOB: "stand-in", CHECK: "stand-in" }))).not.toThrow();
  });

  it("refuses a Stripe price without Stripe", () => {
    expect(() => loadConfig(env({ STRIPE_PRICE_REPAIR_JOB: "price_job" }))).toThrow(
      /PAYMENTS is not stripe/,
    );
  });

  it("refuses a price or a number of days out of range", () => {
    expect(() => loadConfig(env({ REPAIR_JOB_PRICE_CENTS: "50" }))).toThrow();
    expect(() => loadConfig(env({ REPAIR_JOB_DAYS: "0" }))).toThrow();
    expect(() => loadConfig(env({ REPAIR_JOB_DAYS: "31" }))).toThrow();
  });
});
