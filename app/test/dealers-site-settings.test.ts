// The settings of the reader of dealers' sites, and how the app wires it.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAmbaron } from "../src/app.js";
import { type Config, loadConfig, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { OwnSiteReader } from "../src/dealers/own-site.js";
import { AGENT_NAME_REFUSED_WORDS, agentNameFault } from "../src/dealers/site.js";
import { freshDatabase } from "./helpers.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;
const AGENT = "AmbaronBot/1.0 (+https://example.org/bot)";
const production = {
  AMBARON_ENV: "production",
  BUYER_MAIL: "ses",
  SES_REGION: "us-east-1",
  SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
  SES_SECRET_ACCESS_KEY: "unused-secret",
  BUYER_MAIL_FROM: "signin@example.org",
  ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
  CLIENT_ADDRESS_HEADER: "true-client-ip",
  DATABASE_URL: "postgres://unused",
  AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
  OPENAI_API_KEY: "unused",
  PUBLIC_BASE_URL: "https://ambaron.example",
};

/** Everything an error shows: its message and whatever it wraps. */
function whatItSays(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    const said: string[] = [];
    for (let at: unknown = error; at instanceof Error; at = at.cause) {
      said.push(at.message);
    }
    return said.join("\n");
  }
  throw new Error("nothing was thrown");
}

describe("the settings of the reader of dealers' sites", () => {
  it("is off unless set, valid off in production, and takes the real reader with an honest name", () => {
    const config = loadConfig(env({}));
    expect(config.DEALER_SITE_READER).toBe("off");
    expect(config.DEALER_SITE_PAGE_MAX_BYTES).toBe(1024 * 1024);
    expect(config.DEALER_SITE_PAUSE_MS).toBe(2000);
    expect(loadConfig(env(production)).DEALER_SITE_READER).toBe("off");
    expect(
      loadConfig(
        env({ ...production, DEALER_SITE_READER: "own-site", DEALER_SITE_USER_AGENT: AGENT }),
      ).DEALER_SITE_USER_AGENT,
    ).toBe(AGENT);
  });

  it("refuses the stand-in in production, and the real reader with no name", () => {
    expect(loadConfig(env({ DEALER_SITE_READER: "stand-in" })).DEALER_SITE_READER).toBe("stand-in");
    expect(() => loadConfig(env({ ...production, DEALER_SITE_READER: "stand-in" }))).toThrow(
      new SettingsError("production needs DEALER_SITE_READER to be off or own-site"),
    );
    expect(() => loadConfig(env({ DEALER_SITE_READER: "own-site" }))).toThrow(
      new SettingsError("DEALER_SITE_READER=own-site needs DEALER_SITE_USER_AGENT"),
    );
  });

  it("refuses a name that holds a browser's, an engine's, a crawler's or a tool's, anywhere and in any case", () => {
    for (const word of AGENT_NAME_REFUSED_WORDS) {
      for (const agent of [
        `${word.charAt(0).toUpperCase()}${word.slice(1)}X/1.0 (+https://example.org/bot)`,
        `AmbaronBot/1.0 (+https://example.org/${word.toUpperCase()})`,
      ]) {
        expect(() => loadConfig(env({ DEALER_SITE_USER_AGENT: agent })), agent).toThrow(
          new SettingsError(
            "DEALER_SITE_USER_AGENT must be our own name, not a browser's, a search engine's, another crawler's or a tool's",
          ),
        );
      }
    }
    expect(() =>
      loadConfig(env({ DEALER_SITE_USER_AGENT: "AmbaronBot/1.0 (+https://ambaron.com/bot)" })),
    ).toThrow(new SettingsError("DEALER_SITE_USER_AGENT must not name ambaron.com"));
  });

  it("takes one product token and version, then one https address that parses, and nothing else", () => {
    expect(agentNameFault(AGENT)).toBeUndefined();
    expect(agentNameFault("AmbaronBot/1.0.2 (+https://ambaron.ai/bot)")).toBeUndefined();
    const shape =
      "DEALER_SITE_USER_AGENT must be one product token and its version, then (+https://...) and nothing else";
    for (const agent of [
      "AmbaronBot/1.0",
      "AmbaronBot (+https://example.org/bot)",
      "Ambaron Bot/1.0 (+https://example.org/bot)",
      "AmbaronBot/1.0 Other/2.0 (+https://example.org/bot)",
      "AmbaronBot/1.0 (+https://example.org/bot) extra",
      "AmbaronBot/1.0 (+https://example.org/bot; extra)",
      "AmbaronBot/1.0 (https://example.org/bot)",
      "AmbaronBot/1.0  (+https://example.org/bot)",
    ]) {
      expect(() => loadConfig(env({ DEALER_SITE_USER_AGENT: agent })), agent).toThrow(
        new SettingsError(shape),
      );
    }
    for (const agent of [
      "AmbaronBot/1.0 (+http://example.org/bot)",
      "AmbaronBot/1.0 (+https://user@example.org/bot)",
      "AmbaronBot/1.0 (+https://example.org:8443/bot)",
      "AmbaronBot/1.0 (+https://localhost/bot)",
      "AmbaronBot/1.0 (+https://[::1]x/bot)",
      "AmbaronBot/1.0 (+mailto:bot@example.org)",
    ]) {
      expect(agentNameFault(agent), agent).toBeDefined();
      expect(() => loadConfig(env({ DEALER_SITE_USER_AGENT: agent })), agent).toThrow(
        SettingsError,
      );
    }
  });

  it("is the same test in the reader's constructor and in the wiring of a Config built by hand", () => {
    for (const agent of ["Mozilla/5.0 (+https://example.org/bot)", "AmbaronBot/1.0"]) {
      expect(
        () => new OwnSiteReader({ userAgent: agent, pageMaxBytes: 1024 * 1024, pauseMs: 0 }),
        agent,
      ).toThrow(`the reader's agent name ${agentNameFault(agent)}`);
    }
  });

  it("refuses page sizes, pauses and readers outside their ranges", () => {
    for (const [name, value] of [
      ["DEALER_SITE_PAGE_MAX_BYTES", "1000"],
      ["DEALER_SITE_PAUSE_MS", "-1"],
      ["DEALER_SITE_READER", "browser"],
    ]) {
      expect(
        whatItSays(() => loadConfig(env({ [name as string]: value as string }))),
        name,
      ).toContain(`these settings are not valid: ${name}`);
    }
  });
});

describe("the app's wiring of the reader", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  it("makes no reader while it is off, the stand-in for stand-in, and the real one for own-site", () => {
    expect(createAmbaron(loadConfig(env({})), { database }).siteReader).toBeUndefined();
    expect(
      createAmbaron(loadConfig(env({ DEALER_SITE_READER: "stand-in" })), { database }).siteReader
        ?.name,
    ).toBe("stand-in");
    const real = createAmbaron(
      loadConfig(env({ DEALER_SITE_READER: "own-site", DEALER_SITE_USER_AGENT: AGENT })),
      { database },
    ).siteReader;
    expect(real).toBeInstanceOf(OwnSiteReader);
  });

  it("refuses the stand-in in production where it is wired, too", () => {
    const linq = {
      LINQ_API_KEY: "k",
      LINQ_WEBHOOK_SECRET: `whsec_${Buffer.alloc(32, 9).toString("base64")}`,
      LINQ_FROM_NUMBER: "+15550109999",
    };
    const forced: Config = {
      ...loadConfig(env(linq)),
      AMBARON_ENV: "production",
      BUYER_MAIL: "ses",
      SES_REGION: "us-east-1",
      SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
      SES_SECRET_ACCESS_KEY: "unused-secret",
      BUYER_MAIL_FROM: "signin@example.org",
      ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
      DEALER_SITE_READER: "stand-in",
    };
    expect(() => createAmbaron(forced, { database })).toThrow(
      new SettingsError("production needs DEALER_SITE_READER to be off or own-site"),
    );
  });

  it("refuses a browser's name in a Config built by hand, by the same test as the settings", () => {
    const forced: Config = {
      ...loadConfig(env({})),
      DEALER_SITE_READER: "own-site",
      DEALER_SITE_USER_AGENT: "Mozilla/5.0 (+https://example.org/bot)",
    };
    expect(() => createAmbaron(forced, { database })).toThrow(
      new SettingsError(
        `DEALER_SITE_USER_AGENT ${agentNameFault("Mozilla/5.0 (+https://example.org/bot)")}`,
      ),
    );
  });
});
