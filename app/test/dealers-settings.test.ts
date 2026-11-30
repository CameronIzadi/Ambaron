// The settings of the dealer list and the waves (docs/dealers.md, "Settings"), checked in
// checkPassSettings: their defaults, and the mixes that are refused.

import { describe, expect, it } from "vitest";
import { loadConfig, SettingsError } from "../src/config.js";

describe("the dealer list's settings", () => {
  const env = (over: Record<string, string> = {}) =>
    loadConfig({ AMBARON_ENV: "test", ...over } as NodeJS.ProcessEnv);

  it("defaults to ten dealers, waves of five, three business days, two quotes, three emails a day and invites of 45 days", () => {
    expect(env()).toMatchObject({
      PASS_DEALERS_MAX: 10,
      PASS_WAVE_SIZE: 5,
      PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS: 3,
      PASS_SECOND_WAVE_MIN_QUOTES: 2,
      DEALER_EMAILS_PER_THREAD_PER_DAY: 3,
      DEALER_INVITE_DAYS: 45,
      DEALER_CONFIRM_DAYS: 14,
      DEALER_NOTICES_LOCAL_PART: "dealers",
    });
  });

  it("refuses settings that disagree, and a notices address shaped like a thread's", () => {
    expect(() => env({ PASS_WAVE_SIZE: "11" })).toThrow(
      new SettingsError("PASS_WAVE_SIZE must be at most PASS_DEALERS_MAX"),
    );
    expect(() => env({ PASS_SECOND_WAVE_MIN_QUOTES: "6" })).toThrow(
      new SettingsError("PASS_SECOND_WAVE_MIN_QUOTES must be at most PASS_WAVE_SIZE"),
    );
    expect(() => env({ DEALER_NOTICES_LOCAL_PART: "q-notices" })).toThrow(
      new SettingsError("DEALER_NOTICES_LOCAL_PART must not start with q-"),
    );
    for (const [name, value] of [
      ["DEALER_NOTICES_LOCAL_PART", "Dealers"],
      ["DEALER_NOTICES_LOCAL_PART", "a b"],
      ["PASS_DEALERS_MAX", "0"],
      ["DEALER_INVITE_DAYS", "400"],
      ["DEALER_EMAILS_PER_THREAD_PER_DAY", "x"],
    ] as const) {
      expect(() => env({ [name]: value }), name).toThrow(
        new SettingsError(`these settings are not valid: ${name}`),
      );
    }
  });
});
