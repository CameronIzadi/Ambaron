// The free check's settings (docs/check.md, "Settings").

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig, SettingsError } from "../src/config.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

/** What production needs before any section's own checks, as config.test.ts gives it. */
const PRODUCTION = {
  AMBARON_ENV: "production",
  BUYER_MAIL: "ses",
  SES_REGION: "us-east-1",
  SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
  SES_SECRET_ACCESS_KEY: "unused-secret",
  BUYER_MAIL_FROM: "signin@example.org",
  ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
  DATABASE_URL: "postgres://unused",
  AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
  OPENAI_API_KEY: "unused",
  CLIENT_ADDRESS_HEADER: "true-client-ip",
  PUBLIC_BASE_URL: "https://ambaron.example",
};

describe("the free check's settings", () => {
  it("is off unless set, with the contract's defaults", () => {
    const config = loadConfig(env({}));
    expect(config.CHECK).toBe("off");
    expect(config.CHECK_MODEL).toBe("gpt-6.1-terra");
    expect(config.CHECK_PER_ADDRESS_10MIN).toBe(5);
    expect(config.CHECK_PER_ADDRESS_DAY).toBe(20);
    expect(config.CHECK_DAILY_MAX).toBe(2000);
    expect(config.CHECK_DAILY_SPEND_MICROS).toBe(20_000_000);
    expect(config.CHECK_KEEP_DAYS).toBe(30);
    expect(config.CHECK_LINES_KEEP_DAYS).toBe(365);
  });

  it("is in the example file, every setting", () => {
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const name of [
      "CHECK",
      "CHECK_MODEL",
      "CHECK_PER_ADDRESS_10MIN",
      "CHECK_PER_ADDRESS_DAY",
      "CHECK_DAILY_MAX",
      "CHECK_DAILY_SPEND_MICROS",
      "CHECK_KEEP_DAYS",
      "CHECK_LINES_KEEP_DAYS",
    ]) {
      expect(example, name).toContain(`# ${name}=`);
    }
  });

  it("refuses the stand-in in production, and takes off and openai there", () => {
    expect(() => loadConfig(env({ ...PRODUCTION, CHECK: "stand-in" }))).toThrow(
      new SettingsError("production needs CHECK to be off or openai"),
    );
    expect(loadConfig(env({ ...PRODUCTION, CHECK: "openai" })).CHECK).toBe("openai");
    expect(loadConfig(env({ ...PRODUCTION })).CHECK).toBe("off");
  });

  it("needs the model's key for openai", () => {
    expect(() => loadConfig(env({ CHECK: "openai" }))).toThrow(
      new SettingsError("CHECK=openai needs OPENAI_API_KEY"),
    );
    expect(loadConfig(env({ CHECK: "stand-in" })).CHECK).toBe("stand-in");
  });

  it("refuses a ten-minute limit above the day's, and numbers out of range", () => {
    expect(() =>
      loadConfig(env({ CHECK_PER_ADDRESS_10MIN: "30", CHECK_PER_ADDRESS_DAY: "20" })),
    ).toThrow(new SettingsError("CHECK_PER_ADDRESS_10MIN must not be above CHECK_PER_ADDRESS_DAY"));
    expect(() => loadConfig(env({ CHECK_KEEP_DAYS: "0" }))).toThrow(SettingsError);
    expect(() => loadConfig(env({ CHECK_KEEP_DAYS: "366" }))).toThrow(SettingsError);
    expect(() => loadConfig(env({ CHECK_DAILY_MAX: "two" }))).toThrow(SettingsError);
    expect(loadConfig(env({ CHECK_KEEP_DAYS: "365" })).CHECK_KEEP_DAYS).toBe(365);
  });
});
