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
      // Decided by Cameron on 2026-11-29: an invite page's address on another domain still gets
      // its confirmation email; "hold" is the stricter choice.
      DEALER_CONFIRM_OTHER_DOMAIN: "send",
    });
    expect(env({ DEALER_CONFIRM_OTHER_DOMAIN: "hold" }).DEALER_CONFIRM_OTHER_DOMAIN).toBe("hold");
    expect(() => env({ DEALER_CONFIRM_OTHER_DOMAIN: "maybe" })).toThrow(
      new SettingsError("these settings are not valid: DEALER_CONFIRM_OTHER_DOMAIN"),
    );
  });

  it("refuses a notices address longer than an address may be", () => {
    const domain = `${["a", "b", "c"].map((c) => c.repeat(60)).join(".")}.${"d".repeat(40)}.example`;
    expect(
      env({ DEALER_EMAIL_DOMAIN: domain, DEALER_NOTICES_LOCAL_PART: "dealers" }),
    ).toMatchObject({ DEALER_EMAIL_DOMAIN: domain });
    expect(() =>
      env({ DEALER_EMAIL_DOMAIN: domain, DEALER_NOTICES_LOCAL_PART: "x".repeat(30) }),
    ).toThrow(
      new SettingsError(
        "DEALER_NOTICES_LOCAL_PART and DEALER_EMAIL_DOMAIN together must fit 254 characters",
      ),
    );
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
