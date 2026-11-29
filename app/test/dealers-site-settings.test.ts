// The settings of the reader of dealers' sites, and how the app wires it.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAmbaron } from "../src/app.js";
import { type Config, loadConfig, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { OwnSiteReader } from "../src/dealers/own-site.js";
import { freshDatabase } from "./helpers.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;
const AGENT = "AmbaronBot/1.0 (+https://example.org/bot)";
const production = {
  AMBARON_ENV: "production",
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

  it("refuses a name that holds a browser's or a search engine's, or gives no address for more", () => {
    for (const agent of [
      "Mozilla/5.0 (+https://example.org/bot)",
      "AmbaronBot/1.0 (+https://example.org/chrome)",
      "AmbaronBot/1.0 (+https://example.org/Safari)",
      "AmbaronBot/1.0 (+https://example.org/googlebot)",
    ]) {
      expect(() => loadConfig(env({ DEALER_SITE_USER_AGENT: agent })), agent).toThrow(
        new SettingsError(
          "DEALER_SITE_USER_AGENT must be our own name, not a browser's or a search engine's",
        ),
      );
    }
    for (const agent of [
      "AmbaronBot/1.0",
      "AmbaronBot (+https://example.org/bot)",
      "Ambaron Bot/1.0 (+https://example.org/bot)",
      "AmbaronBot/1.0 (+http://example.org/bot)",
    ]) {
      expect(
        whatItSays(() => loadConfig(env({ DEALER_SITE_USER_AGENT: agent }))),
        agent,
      ).toContain("these settings are not valid: DEALER_SITE_USER_AGENT");
    }
    expect(() =>
      loadConfig(env({ DEALER_SITE_USER_AGENT: "AmbaronBot/1.0 (+https://ambaron.com/bot)" })),
    ).toThrow(new SettingsError("DEALER_SITE_USER_AGENT must not name ambaron.com"));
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
      DEALER_SITE_READER: "stand-in",
    };
    expect(() => createAmbaron(forced, { database })).toThrow(
      new SettingsError("production needs DEALER_SITE_READER to be off or own-site"),
    );
  });
});
