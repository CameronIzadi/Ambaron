// The voice engine's two settings added in the fix round (docs/voice.md, "Settings"): how old a
// line-type reading may be before a call, and what a minute of a call on its way is counted at.

import { describe, expect, it } from "vitest";
import { loadConfig, SettingsError } from "../src/config.js";
import {
  CENTS_PER_MINUTE_CEILING_DEFAULT,
  LINE_LOOKUP_FRESH_HOURS_DEFAULT,
} from "../src/voice/engine.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("the voice engine's settings", () => {
  it("default to a day's reading and Retell's dearest published price a minute", () => {
    const config = loadConfig(env({}));
    expect(config.VOICE_LINE_LOOKUP_FRESH_HOURS).toBe(24);
    expect(config.VOICE_LINE_LOOKUP_FRESH_HOURS).toBe(LINE_LOOKUP_FRESH_HOURS_DEFAULT);
    expect(config.VOICE_CENTS_PER_MINUTE_CEILING).toBe(31);
    expect(config.VOICE_CENTS_PER_MINUTE_CEILING).toBe(CENTS_PER_MINUTE_CEILING_DEFAULT);
  });

  it("take whole numbers in their ranges and refuse others", () => {
    expect(
      loadConfig(env({ VOICE_LINE_LOOKUP_FRESH_HOURS: "360" })).VOICE_LINE_LOOKUP_FRESH_HOURS,
    ).toBe(360);
    expect(
      loadConfig(env({ VOICE_CENTS_PER_MINUTE_CEILING: "160" })).VOICE_CENTS_PER_MINUTE_CEILING,
    ).toBe(160);
    // More than 15 days would reach past the safe harbor for a number ported to a mobile.
    for (const [name, value] of [
      ["VOICE_LINE_LOOKUP_FRESH_HOURS", "361"],
      ["VOICE_LINE_LOOKUP_FRESH_HOURS", "0"],
      ["VOICE_LINE_LOOKUP_FRESH_HOURS", "1.5"],
      ["VOICE_CENTS_PER_MINUTE_CEILING", "0"],
      ["VOICE_CENTS_PER_MINUTE_CEILING", "1001"],
    ] as const) {
      expect(() => loadConfig(env({ [name]: value })), `${name}=${value}`).toThrow(SettingsError);
    }
  });
});
