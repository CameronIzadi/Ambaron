// The settings of reaching dealers and shops by phone and of the Desk link (docs/reaching.md,
// docs/voice.md, "Settings"). Every key here is made up.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig, SettingsError } from "../src/config.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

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

const TELNYX = {
  TELNYX_API_KEY: "KEY_made_up",
  TELNYX_PUBLIC_KEY: Buffer.alloc(32, 3).toString("base64"),
  TELNYX_MESSAGING_PROFILE_ID: "profile-made-up",
};
const RETELL = {
  RETELL_API_KEY: "key_made_up",
  RETELL_AGENT_ID: "agent_made_up",
  RETELL_FROM_NUMBER: "+15552220000",
  VOICE_CALLBACK_NUMBER: "+15553330000",
};

function refusedWith(values: Record<string, string>): string {
  try {
    loadConfig(env(values));
  } catch (error) {
    expect(error).toBeInstanceOf(SettingsError);
    return (error as Error).message;
  }
  return "nothing was refused";
}

describe("the settings of reaching by phone", () => {
  it("is off unless set, with the contract's defaults", () => {
    const config = loadConfig(env({}));
    expect(config.DESK_LINK).toBe("off");
    expect(config.DEALER_TEXT).toBe("off");
    expect(config.VOICE).toBe("off");
    expect(config.LINE_LOOKUP).toBe("off");
    expect(config.VOICE_CALL_VOIP).toBe("off");
    expect(config.TEXT_NUMBERS_MAX).toBe(49);
    expect(config.VOICE_CALLS_PER_BUSINESS_PER_DAY).toBe(5);
    expect(config.VOICE_UNREACHED_PER_BUSINESS_PER_DAY).toBe(10);
    expect(config.VOICE_MAX_CALL_SECONDS).toBe(600);
  });

  it("is in the example file, every setting", () => {
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const name of [
      "DESK_LINK",
      "DESK_SUBMITS_PER_THREAD_PER_DAY",
      "DEALER_TEXT",
      "TELNYX_API_KEY",
      "TELNYX_PUBLIC_KEY",
      "TELNYX_MESSAGING_PROFILE_ID",
      "TEXT_NUMBERS_MAX",
      "DEALER_TEXTS_PER_THREAD_PER_DAY",
      "REACH_APPROVAL_HOURS",
      "VOICE",
      "RETELL_API_KEY",
      "RETELL_AGENT_ID",
      "RETELL_FROM_NUMBER",
      "VOICE_CALLBACK_NUMBER",
      "LINE_LOOKUP",
      "VOICE_CALL_VOIP",
      "VOICE_CALLS_PER_BUSINESS_PER_DAY",
      "VOICE_UNREACHED_PER_BUSINESS_PER_DAY",
      "VOICE_CALLS_PER_CUSTOMER_PER_DAY",
      "VOICE_DAILY_SPEND_CENTS",
      "VOICE_CENTS_PER_MINUTE_CEILING",
      "VOICE_LINE_LOOKUP_FRESH_HOURS",
      "VOICE_MAX_CALL_SECONDS",
      "VOICE_CALL_START_HOUR",
      "VOICE_CALL_END_HOUR",
    ]) {
      expect(example, name).toContain(`# ${name}=`);
    }
  });

  it("refuses every stand-in in production", () => {
    for (const name of ["DEALER_TEXT", "VOICE", "LINE_LOOKUP"]) {
      expect(refusedWith({ ...PRODUCTION, [name]: "stand-in" })).toBe(
        `production needs ${name} to be off or a real provider`,
      );
    }
  });

  it("takes a provider's settings all together, and only when the provider is named", () => {
    expect(refusedWith({ DEALER_TEXT: "telnyx", TELNYX_API_KEY: "KEY_made_up" })).toContain(
      "the Telnyx settings go together",
    );
    expect(refusedWith({ ...TELNYX })).toBe(
      "the Telnyx settings are given exactly when DEALER_TEXT or LINE_LOOKUP is telnyx",
    );
    expect(refusedWith({ DEALER_TEXT: "telnyx" })).toBe(
      "the Telnyx settings are given exactly when DEALER_TEXT or LINE_LOOKUP is telnyx",
    );
    expect(loadConfig(env({ DEALER_TEXT: "telnyx", ...TELNYX })).DEALER_TEXT).toBe("telnyx");
    expect(refusedWith({ VOICE: "retell", LINE_LOOKUP: "stand-in" })).toBe(
      "the Retell settings are given exactly when VOICE is retell",
    );
    expect(
      loadConfig(env({ VOICE: "retell", LINE_LOOKUP: "telnyx", ...TELNYX, ...RETELL })).VOICE,
    ).toBe("retell");
  });

  it("calls nobody without a line lookup and a number to call back that is not the dialer's", () => {
    expect(refusedWith({ VOICE: "stand-in" })).toBe("VOICE needs LINE_LOOKUP to be set");
    const { VOICE_CALLBACK_NUMBER: _left, ...noCallback } = RETELL;
    expect(refusedWith({ VOICE: "retell", LINE_LOOKUP: "stand-in", ...noCallback })).toBe(
      "VOICE=retell needs VOICE_CALLBACK_NUMBER",
    );
    expect(
      refusedWith({
        VOICE: "retell",
        LINE_LOOKUP: "stand-in",
        ...RETELL,
        VOICE_CALLBACK_NUMBER: RETELL.RETELL_FROM_NUMBER,
      }),
    ).toBe("VOICE_CALLBACK_NUMBER must not be the number calls are placed from");
  });

  it("never prints a key it refuses", () => {
    const said = refusedWith({ DEALER_TEXT: "telnyx", TELNYX_API_KEY: "KEY_secret_value" });
    expect(said).not.toContain("KEY_secret_value");
    expect(refusedWith({ TELNYX_PUBLIC_KEY: "not-base64" })).not.toContain("not-base64");
  });
});
