import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  failureText,
  GOOGLE_BASE_URL_NOT_ORIGIN,
  GOOGLE_HALF_GIVEN,
  googleSignInOn,
  isOriginOnly,
  listingsFrom,
  loadConfig,
  loadEnvFile,
  paymentsFrom,
  recallsFrom,
  runEntryPoint,
  SETTING_NAMES,
  SettingsError,
  vinDecoderFrom,
} from "../src/config.js";
import { threadAddress } from "../src/dealers/threads.js";
import { emailFault } from "../src/dealers/types.js";
import { freshDatabase, testDatabaseUrl } from "./helpers.js";

// Made up for these tests. They only look like keys.
const LOOKS_SECRET = "sk-live-9f8e7d6c5b4a-looks-like-a-key";
/** A publishable key's shape, as Stripe's page on keys names it. Not a secret. */
const PUBLISHABLE = "pk_test_9f8e7d6c5b4aPublishable";
const SIGNING = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;

const folder = mkdtempSync(join(tmpdir(), "ambaron-config-test-"));
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function settingsFile(name: string, text: string): string {
  const path = join(folder, name);
  writeFileSync(path, text, "utf8");
  return path;
}

/** Everything an error shows: its message, its printed form and whatever it wraps. */
function whatItSays(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    const said: string[] = [];
    for (let at: unknown = error; at instanceof Error; at = at.cause) {
      said.push(at.message, String(at), at.stack ?? "");
    }
    return said.join("\n");
  }
  throw new Error("nothing was thrown");
}

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("settings", () => {
  it("leaves Linq off when none of its settings is given", () => {
    const config = loadConfig(env({}));
    expect(config.LINQ_API_KEY).toBeUndefined();
    expect(config.LINQ_WEBHOOK_SECRET).toBeUndefined();
    expect(config.LINQ_FROM_NUMBER).toBeUndefined();
    expect(config.LINQ_BASE_URL).toBe("https://api.linqapp.com/api/partner");
  });

  it("takes all three Linq settings together", () => {
    const config = loadConfig(
      env({ LINQ_API_KEY: "k", LINQ_WEBHOOK_SECRET: SIGNING, LINQ_FROM_NUMBER: "+15550109999" }),
    );
    expect(config.LINQ_FROM_NUMBER).toBe("+15550109999");
  });

  it("uploads photos wherever Linq is set, unless PHOTO_DELIVERY says link, and links on the stand-in", () => {
    const linq = {
      LINQ_API_KEY: "k",
      LINQ_WEBHOOK_SECRET: SIGNING,
      LINQ_FROM_NUMBER: "+15550109999",
    };
    // On by default where Linq is connected (the owner's decision of 4 December 2026).
    expect(loadConfig(env(linq)).PHOTO_DELIVERY).toBe("upload");
    expect(loadConfig(env({ ...linq, PHOTO_DELIVERY: "link" })).PHOTO_DELIVERY).toBe("link");
    // The stand-in fetches no photo, so the default there is the address, and it starts.
    expect(loadConfig(env({})).PHOTO_DELIVERY).toBe("link");
    expect(loadConfig(env({ PHOTO_DELIVERY: "link" })).PHOTO_DELIVERY).toBe("link");
    expect(loadConfig(env({ ...linq, PHOTO_DELIVERY: "upload" })).PHOTO_DELIVERY).toBe("upload");
    expect(whatItSays(() => loadConfig(env({ PHOTO_DELIVERY: "upload" })))).toContain(
      "PHOTO_DELIVERY=upload needs Linq's settings",
    );
    expect(whatItSays(() => loadConfig(env({ ...linq, PHOTO_DELIVERY: "bytes" })))).toContain(
      "PHOTO_DELIVERY",
    );
  });

  it("refuses part of the Linq settings, naming what is missing and no value", () => {
    const all = {
      LINQ_API_KEY: LOOKS_SECRET,
      LINQ_WEBHOOK_SECRET: SIGNING,
      LINQ_FROM_NUMBER: "+15550109999",
    };
    for (const left of Object.keys(all) as (keyof typeof all)[]) {
      const one = whatItSays(() => loadConfig(env({ [left]: all[left] })));
      for (const name of Object.keys(all)) {
        expect(one.includes(name)).toBe(name !== left);
      }
      const { [left]: _dropped, ...two } = all;
      const said = whatItSays(() => loadConfig(env(two)));
      expect(said).toContain(left);
      for (const value of Object.values(all)) {
        expect(one).not.toContain(value);
        expect(said).not.toContain(value);
      }
    }
  });

  it("refuses a malformed signing secret at start, without printing it", () => {
    for (const secret of [
      "whsec_not-base64-at-all-xxxxxxxxxxxxxxxxxxxxxx",
      "whsec_c2hvcnQ=",
      LOOKS_SECRET,
    ]) {
      const said = whatItSays(() =>
        loadConfig(
          env({ LINQ_API_KEY: "k", LINQ_WEBHOOK_SECRET: secret, LINQ_FROM_NUMBER: "+15550109999" }),
        ),
      );
      expect(said).toContain("LINQ_WEBHOOK_SECRET");
      expect(said).not.toContain(secret);
      expect(said).not.toContain(secret.slice(6));
    }
  });

  it("names a setting that is not valid and never prints its value", () => {
    const cases: [string, string][] = [
      ["PORT", LOOKS_SECRET],
      ["AMBARON_ENV", LOOKS_SECRET],
      ["QUEUE", LOOKS_SECRET],
      ["PUBLIC_BASE_URL", LOOKS_SECRET],
      ["APPROVAL_TTL_MINUTES", LOOKS_SECRET],
      ["LINQ_FROM_NUMBER", LOOKS_SECRET],
      ["LINQ_FROM_NUMBER", "5550109999"],
      ["LINQ_BASE_URL", `http://${LOOKS_SECRET}.test/api`],
      ["LINQ_BASE_URL", "https://"],
      ["LINQ_API_KEY", ""],
    ];
    for (const [name, value] of cases) {
      const said = whatItSays(() => loadConfig(env({ [name]: value })));
      expect(said).toContain(name);
      if (value) {
        expect(said).not.toContain(value);
      }
      expect(said).not.toContain(LOOKS_SECRET);
    }
    const both = whatItSays(() => loadConfig(env({ PORT: "x", QUEUE: "y" })));
    expect(both).toContain("these settings are not valid: PORT, QUEUE");
  });
});

describe("keys", () => {
  const KEYS = ["OPENAI_API_KEY", "LINQ_API_KEY"];
  // A newline, a space, a tab and a letter outside ASCII, each inside an otherwise good key.
  const SPOILERS = ["\n", " ", "\t", "\u00e9"];

  it.each(KEYS)("refuses %s with an odd character, by name and without its value", (name) => {
    for (const spoiler of SPOILERS) {
      const said = whatItSays(() => loadConfig(env({ [name]: `sk-PRIVATE77${spoiler}tail88` })));
      expect(said).toContain(`these settings are not valid: ${name}`);
      expect(said).not.toContain("PRIVATE77");
      expect(said).not.toContain("tail88");
    }
  });

  it("accepts keys of the usual shapes", () => {
    const config = loadConfig(
      env({
        OPENAI_API_KEY: LOOKS_SECRET,
      }),
    );
    expect(config.OPENAI_API_KEY).toBe(LOOKS_SECRET);
  });
});

describe("the queue", () => {
  it("runs in this process, and refuses the Inngest queue that was taken out", () => {
    expect(loadConfig(env({})).QUEUE).toBe("inline");
    expect(loadConfig(env({ QUEUE: "inline" })).QUEUE).toBe("inline");
    // A host still set to the old adapter must not start on a queue that is not there.
    expect(whatItSays(() => loadConfig(env({ QUEUE: "inngest" })))).toContain(
      "these settings are not valid: QUEUE",
    );
  });
});

describe("paying on the buyer's behalf", () => {
  const production = {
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

  it("is off unless it is set, and takes only off or stand-in", () => {
    expect(SETTING_NAMES).toContain("PAY_ON_BEHALF");
    expect(loadConfig(env({})).PAY_ON_BEHALF).toBe("off");
    expect(loadConfig(env({ PAY_ON_BEHALF: "off" })).PAY_ON_BEHALF).toBe("off");
    expect(loadConfig(env({ PAY_ON_BEHALF: "stand-in" })).PAY_ON_BEHALF).toBe("stand-in");
    for (const value of ["on", "yes", "STAND-IN", "", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ PAY_ON_BEHALF: value })));
      expect(said, value).toContain("these settings are not valid: PAY_ON_BEHALF");
      expect(said).not.toContain(LOOKS_SECRET);
    }
  });

  it("refuses production with the stand-in on, in fixed words", () => {
    expect(loadConfig(env(production)).PAY_ON_BEHALF).toBe("off");
    expect(() => loadConfig(env({ ...production, PAY_ON_BEHALF: "stand-in" }))).toThrow(
      new SettingsError("production needs PAY_ON_BEHALF to be off"),
    );
  });

  it("no longer knows the place-search key", () => {
    expect(SETTING_NAMES).not.toContain("GOOGLE_PLACES_API_KEY");
  });
});

describe("the test database address", () => {
  it("is refused without being printed when it cannot be read", async () => {
    vi.stubEnv(
      "TEST_DATABASE_URL",
      "postgres://review_user:DUMMY_PASSWORD@host1:5432,host2:5432/postgres",
    );
    let caught: unknown;
    try {
      await freshDatabase();
    } catch (error) {
      caught = error;
    } finally {
      vi.unstubAllEnvs();
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error & { input?: unknown };
    expect(error.message).toBe("TEST_DATABASE_URL is not a valid connection address");
    expect(error.cause).toBeUndefined();
    expect(`${error.stack} ${JSON.stringify(error)} ${String(error.input)}`).not.toContain(
      "DUMMY_PASSWORD",
    );
  });
});

describe("the address of a new test database", () => {
  const SERVER = "postgres://review_user:DUMMY_PASSWORD@db-host.invalid:5432/postgres";

  it("keeps the server and swaps in the new database's name", () => {
    expect(testDatabaseUrl(SERVER, "ambaron_test_1")).toBe(
      "postgres://review_user:DUMMY_PASSWORD@db-host.invalid:5432/ambaron_test_1",
    );
  });

  it("gives an address that reads back as the new database", () => {
    for (const scheme of ["postgres", "postgresql"]) {
      const made = new URL(
        testDatabaseUrl(
          `${scheme}://u:PLACEHOLDER@db-host.invalid:5432/existing`,
          "ambaron_test_2",
        ),
      );
      expect(made.pathname).toBe("/ambaron_test_2");
      expect(made.hostname).toBe("db-host.invalid");
      expect(made.username).toBe("u");
    }
  });

  // new URL accepts each of these, and the driver would read a database out of it.
  it.each([
    "x:u:PLACEHOLDER@db-host.invalid/existing_database",
    "postgres:u:PLACEHOLDER@db-host.invalid/existing_database",
    "mailto:u:PLACEHOLDER@db-host.invalid/existing_database",
    "file://u:PLACEHOLDER@db-host.invalid/existing_database",
    "https://u:PLACEHOLDER@db-host.invalid/existing_database",
  ])("refuses the oddly formed address %s without showing it", (address) => {
    const said = whatItSays(() => testDatabaseUrl(address, "ambaron_test_1"));
    expect(said).toContain("TEST_DATABASE_URL is not a valid connection address");
    for (const part of ["PLACEHOLDER", "db-host", "existing_database"]) {
      expect(said).not.toContain(part);
    }
  });

  it("keeps a setting the driver uses for the connection itself", () => {
    expect(testDatabaseUrl(`${SERVER}?sslmode=require`, "ambaron_test_1")).toBe(
      "postgres://review_user:DUMMY_PASSWORD@db-host.invalid:5432/ambaron_test_1?sslmode=require",
    );
  });

  // Each of these would be copied into the message that opens the connection.
  it.each([
    "database=existing_db",
    "DATABASE=existing_db",
    "user=owner",
    "options=-c%20role%3Downer",
    "role=owner",
    "search_path=elsewhere",
    "session_authorization=owner",
    "sslmode=require&database=existing_db",
  ])("refuses ?%s without showing any part of the address", (query) => {
    const said = whatItSays(() => testDatabaseUrl(`${SERVER}?${query}`, "ambaron_test_1"));
    expect(said).toContain("TEST_DATABASE_URL has a setting after the ?");
    for (const part of ["DUMMY_PASSWORD", "review_user", "db-host", "existing_db", "owner"]) {
      expect(said).not.toContain(part);
    }
  });
});

describe("what an entry point prints when it fails", () => {
  const ADDRESS = "postgres://u:PLACEHOLDER@host/db";

  function recorded() {
    const lines: string[] = [];
    const exits: number[] = [];
    return {
      lines,
      exits,
      io: { error: (line: string) => lines.push(line), exit: (code: number) => exits.push(code) },
    };
  }

  it("shows a settings problem in its own words", async () => {
    const seen = recorded();
    await runEntryPoint(
      "The migration",
      async () => {
        loadConfig(env({ AMBARON_ENV: "production" }));
      },
      seen.io,
    );
    expect(seen.lines).toEqual([
      "The migration failed: production needs these settings: DATABASE_URL, AMBARON_VAULT_KEY, OPENAI_API_KEY",
    ]);
    expect(seen.exits).toEqual([1]);
  });

  it("shows only the class of any other error", async () => {
    const seen = recorded();
    await runEntryPoint(
      "Starting the server",
      async () => {
        throw new TypeError(`channel_binding ${ADDRESS} is not supported`);
      },
      seen.io,
    );
    expect(seen.lines).toEqual(["Starting the server failed: TypeError"]);
    expect(seen.exits).toEqual([1]);
  });

  it("adds the database's code when the error or what it wraps has one", () => {
    const inner = Object.assign(new Error(`permission denied for ${ADDRESS}`), { code: "42501" });
    const outer = new Error(`Failed query: insert ${ADDRESS}`, { cause: inner });
    expect(failureText(outer)).toBe("Error, code 42501");
    expect(failureText(inner)).toBe("Error, code 42501");
  });

  it("adds the system's name for the failure when the error or what it wraps has one", () => {
    const taken = Object.assign(new Error("listen EADDRINUSE: address already in use :::3000"), {
      code: "EADDRINUSE",
    });
    expect(failureText(taken)).toBe("Error, code EADDRINUSE");
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:5432"), {
      code: "ECONNREFUSED",
    });
    class DrizzleQueryError extends Error {}
    expect(failureText(new DrizzleQueryError(`Failed query ${ADDRESS}`, { cause: refused }))).toBe(
      "DrizzleQueryError, code ECONNREFUSED",
    );
  });

  it("leaves out a code of any other shape", () => {
    const shapes = [
      "4250",
      "42501 x",
      ADDRESS,
      42501,
      "abcde",
      "eaddrinuse",
      "E",
      "EA",
      `E${"A".repeat(39)}`,
      "EADDR INUSE",
      "EADDRINUSE:3000",
    ];
    for (const code of shapes) {
      const error = Object.assign(new Error("failed"), { code });
      expect(failureText(error)).toBe("Error");
    }
  });

  it("never shows the message, the stack or the cause, whatever was thrown", () => {
    class Odd extends Error {}
    Object.defineProperty(Odd, "name", { value: `Odd ${ADDRESS}` });
    const thrown: unknown[] = [
      new Error(ADDRESS, { cause: new Error(ADDRESS) }),
      new Odd(ADDRESS),
      ADDRESS,
      { message: ADDRESS, code: ADDRESS },
      undefined,
    ];
    for (const error of thrown) {
      expect(failureText(error)).not.toContain("PLACEHOLDER");
      expect(failureText(error)).toMatch(/^\w{1,60}$/);
    }
  });

  it("still prints and exits once when looking at the error throws", async () => {
    const boom = () => {
      throw new Error(`getter ${ADDRESS}`);
    };
    const oddClass = new Error("failed");
    Object.defineProperty(oddClass, "constructor", {
      value: Object.defineProperty({}, "name", { get: boom }),
    });
    const oddCode = Object.defineProperty(new Error("failed"), "code", { get: boom });
    const oddCause = Object.defineProperty(new Error("failed"), "cause", { get: boom });
    const oddSettings = Object.defineProperty(new SettingsError("x"), "message", { get: boom });
    for (const thrown of [oddClass, oddCode, oddCause, oddSettings]) {
      const seen = recorded();
      await runEntryPoint(
        "The migration",
        async () => {
          throw thrown;
        },
        seen.io,
      );
      expect(seen.lines).toEqual(["The migration failed: Error"]);
      expect(seen.exits).toEqual([1]);
    }
  });

  it("exits even when the line cannot be printed", async () => {
    const exits: number[] = [];
    const io = {
      error: () => {
        throw new Error("the console is gone");
      },
      exit: (code: number) => void exits.push(code),
    };
    const run = runEntryPoint(
      "The migration",
      async () => {
        throw new Error("failed");
      },
      io,
    );
    await expect(run).rejects.toThrow("the console is gone");
    expect(exits).toEqual([1]);
  });

  it("is a SettingsError for every refusal the settings make", () => {
    const refusals = [
      () => loadConfig(env({ PORT: "x" })),
      () => loadConfig(env({ AMBARON_ENV: "production" })),
      () => loadConfig(env({ MODEL_ACT_EFFORT: "none" })),
      () => loadConfig(env({ MODEL_MAIN: "gpt-6.1-sol" })),
      () => loadConfig(env({ LINQ_API_KEY: "k" })),
      () =>
        loadConfig(
          env({
            LINQ_API_KEY: "k",
            LINQ_FROM_NUMBER: "+15550100000",
            LINQ_WEBHOOK_SECRET: "short",
          }),
        ),
      () => loadEnvFile(folder, env({})),
    ];
    for (const refusal of refusals) {
      expect(refusal).toThrow(SettingsError);
    }
  });

  it("prints nothing and does not exit when the work succeeds", async () => {
    const seen = recorded();
    await runEntryPoint("Anything", async () => {}, seen.io);
    expect(seen.lines).toEqual([]);
    expect(seen.exits).toEqual([]);
  });
});

describe("the migration script, run with a stand-in database", () => {
  /** Runs src/db/migrate.ts once and reports what it printed and how it ended. */
  async function migrateWith(database: { migrate(): Promise<void>; close(): Promise<void> }) {
    vi.resetModules();
    vi.doMock("../src/db/client.js", () => ({ createDatabase: () => database }));
    vi.doMock("../src/config.js", async (original) => ({
      ...(await original<typeof import("../src/config.js")>()),
      // A developer's .env must not reach a test.
      loadEnvFile: () => "missing",
    }));
    vi.stubEnv("AMBARON_ENV", "test");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      await import("../src/db/migrate.js");
      return {
        errors: errors.mock.calls.map((call) => call.join(" ")),
        logs: logs.mock.calls.map((call) => call.join(" ")),
        exits: exit.mock.calls.map((call) => call[0]),
      };
    } finally {
      vi.doUnmock("../src/db/client.js");
      vi.doUnmock("../src/config.js");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }

  it("says the migrations were applied only after the database closed", async () => {
    const order: string[] = [];
    const ran = await migrateWith({
      migrate: async () => void order.push("migrate"),
      close: async () => void order.push("close"),
    });
    expect(order).toEqual(["migrate", "close"]);
    expect(ran).toEqual({ errors: [], logs: ["Migrations applied."], exits: [] });
  });

  it("fails when the database will not close after a migration that worked", async () => {
    const ran = await migrateWith({
      migrate: async () => {},
      close: async () => {
        throw new Error("could not flush postgres://u:PLACEHOLDER@host/db");
      },
    });
    expect(ran).toEqual({ errors: ["The migration failed: Error"], logs: [], exits: [1] });
  });

  it("reports a failed migration by class and code, and still closes the database", async () => {
    let closed = 0;
    const ran = await migrateWith({
      migrate: async () => {
        throw Object.assign(new Error("denied on postgres://u:PLACEHOLDER@host/db"), {
          code: "42501",
        });
      },
      close: async () => {
        closed += 1;
        throw new Error("close failed too");
      },
    });
    expect(closed).toBe(1);
    expect(ran).toEqual({
      errors: ["The migration failed: Error, code 42501"],
      logs: [],
      exits: [1],
    });
  });
});

describe("the server, started with stand-ins for its parts", () => {
  it("reports a port that is already taken in one line, and exits", async () => {
    const server = new EventEmitter();
    vi.resetModules();
    vi.doMock("@hono/node-server", () => ({ serve: () => server }));
    vi.doMock("../src/app.js", () => ({
      createAmbaron: () => ({
        http: { fetch: () => new Response() },
        migrate: async () => {},
        housekeeping: async () => ({}),
        start: () => {},
      }),
    }));
    // The real one would leave its listeners for stop signals on this test worker's process.
    vi.doMock("../src/stop.js", () => ({ handleStopSignals: () => ({}) }));
    vi.doMock("../src/config.js", async (original) => ({
      ...(await original<typeof import("../src/config.js")>()),
      // A developer's .env must not reach a test.
      loadEnvFile: () => "missing",
    }));
    // The app is a stand-in here, so nothing is started whichever queue is named.
    vi.stubEnv("AMBARON_ENV", "test");
    vi.stubEnv("QUEUE", "inline");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      await import("../src/server.js");
      expect(server.listenerCount("error")).toBe(1);
      server.emit(
        "error",
        Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:3000"), {
          code: "EADDRINUSE",
        }),
      );
      expect(errors.mock.calls).toEqual([["The server failed: Error, code EADDRINUSE"]]);
      expect(exit.mock.calls).toEqual([[1]]);
    } finally {
      vi.doUnmock("@hono/node-server");
      vi.doUnmock("../src/app.js");
      vi.doUnmock("../src/stop.js");
      vi.doUnmock("../src/config.js");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("the structure of the two entry files", () => {
  it("is imports and one runEntryPoint call, with no error object given to the console (source text only)", () => {
    const root = new URL("../", import.meta.url);
    for (const path of ["src/server.ts", "src/db/migrate.ts"]) {
      const text = readFileSync(new URL(path, root), "utf8");
      // Top-level lines are the ones that are not indented, comments and blanks aside.
      const top = text
        .split(/\r?\n/)
        .filter((line) => /^\S/.test(line) && !line.startsWith("//"))
        .filter((line) => !/^import .* from "[^"]+";$/.test(line));
      expect(top).toHaveLength(2);
      expect(top[0]).toMatch(/^await runEntryPoint\("[^"]+", async \(\) => \{$/);
      expect(top[1]).toBe("});");
      // What each console call is given, with the plain strings and the one allowed
      // use of an error taken out. A template stays, so an error inside one is seen.
      const calls = text.match(/console\.\w+\([^;]*\);/g) ?? [];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const given = call
          .replace(/^console\.\w+/, "")
          .replace(/"[^"]*"/g, "")
          .replaceAll("failureText(error)", "");
        expect(given).not.toMatch(/\b(?:error|err|cause|reason)\b/);
      }
      expect(text).not.toMatch(/\.(?:message|stack)\b/);
    }
  });
});

const EFFORT_SETTINGS = [
  "MODEL_TALK_EFFORT",
  "MODEL_ACT_EFFORT",
  "MODEL_OUTSIDE_EFFORT",
  "MODEL_ALERTS_EFFORT",
  "MODEL_DEALER_EFFORT",
];

describe("model effort and output cap", () => {
  it("defaults to Terra for talking and alerts, Sol 6.2 for acting and for outside words, all at medium", () => {
    const config = loadConfig(env({}));
    expect(config.MODEL_TALK).toBe("gpt-6.1-terra");
    expect(config.MODEL_ACT).toBe("gpt-6.2-sol");
    expect(config.MODEL_OUTSIDE).toBe("gpt-6.2-sol");
    expect(config.MODEL_ALERTS).toBe("gpt-6.1-terra");
    expect(config.MODEL_TALK_EFFORT).toBe("medium");
    expect(config.MODEL_ACT_EFFORT).toBe("medium");
    expect(config.MODEL_OUTSIDE_EFFORT).toBe("medium");
    expect(config.MODEL_ALERTS_EFFORT).toBe("medium");
    // A dealer's email is someone else's words: the same model as MODEL_ACT's default.
    expect(config.MODEL_DEALER).toBe("gpt-6.2-sol");
    expect(config.MODEL_DEALER).toBe(config.MODEL_ACT);
    expect(config.MODEL_DEALER_EFFORT).toBe("medium");
    expect(config.MODEL_MAX_OUTPUT_TOKENS).toBe(8000);
  });

  it("refuses an effort a model does not accept, naming that setting and no other", () => {
    const sol =
      "gpt-6.2-sol does not accept this effort. It accepts: low, medium, high, xhigh, max";
    const terra =
      "gpt-6.1-terra does not accept this effort. It accepts: none, low, medium, high, xhigh, max";
    const cases = [
      ["MODEL_TALK_EFFORT", "minimal", terra],
      ["MODEL_ACT_EFFORT", "none", sol],
      ["MODEL_ACT_EFFORT", "minimal", sol],
      ["MODEL_OUTSIDE_EFFORT", "none", sol],
      ["MODEL_OUTSIDE_EFFORT", "minimal", sol],
      ["MODEL_ALERTS_EFFORT", "minimal", terra],
      ["MODEL_DEALER_EFFORT", "none", sol],
      ["MODEL_DEALER_EFFORT", "minimal", sol],
    ] as const;
    for (const [setting, effort, words] of cases) {
      const said = whatItSays(() => loadConfig(env({ [setting]: effort })));
      expect(said).toContain(`${setting}: ${words}`);
      for (const other of EFFORT_SETTINGS.filter((name) => name !== setting)) {
        expect(said).not.toContain(other);
      }
    }
  });

  it("accepts every effort each default model lists", () => {
    for (const effort of ["none", "low", "medium", "high", "xhigh", "max"]) {
      expect(loadConfig(env({ MODEL_TALK_EFFORT: effort })).MODEL_TALK_EFFORT).toBe(effort);
      expect(loadConfig(env({ MODEL_ALERTS_EFFORT: effort })).MODEL_ALERTS_EFFORT).toBe(effort);
    }
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(loadConfig(env({ MODEL_ACT_EFFORT: effort })).MODEL_ACT_EFFORT).toBe(effort);
      expect(loadConfig(env({ MODEL_OUTSIDE_EFFORT: effort })).MODEL_OUTSIDE_EFFORT).toBe(effort);
    }
  });

  it("checks by model, not by the work the model does", () => {
    const swapped = loadConfig(env({ MODEL_ACT: "gpt-6.1-terra", MODEL_ACT_EFFORT: "none" }));
    expect(swapped.MODEL_ACT_EFFORT).toBe("none");
    const outside = loadConfig(
      env({ MODEL_OUTSIDE: "gpt-6.1-terra", MODEL_OUTSIDE_EFFORT: "none" }),
    );
    expect(outside.MODEL_OUTSIDE_EFFORT).toBe("none");
    const said = whatItSays(() =>
      loadConfig(env({ MODEL_TALK: "gpt-6.1-sol", MODEL_TALK_EFFORT: "none" })),
    );
    expect(said).toContain("MODEL_TALK_EFFORT: gpt-6.1-sol does not accept this effort");
    const alerts = whatItSays(() =>
      loadConfig(env({ MODEL_ALERTS: "gpt-6.2-sol", MODEL_ALERTS_EFFORT: "none" })),
    );
    expect(alerts).toContain("MODEL_ALERTS_EFFORT: gpt-6.2-sol does not accept this effort");
  });

  it("takes the same model for talking and acting", () => {
    const config = loadConfig(env({ MODEL_TALK: "gpt-6.1-sol", MODEL_ACT: "gpt-6.1-sol" }));
    expect(config.MODEL_TALK).toBe(config.MODEL_ACT);
  });

  it("refuses each setting name from before the models were split, saying what replaced it", () => {
    const retired = {
      MODEL_MAIN: "MODEL_MAIN: this setting was renamed. Use MODEL_TALK and MODEL_ACT",
      MODEL_MAIN_EFFORT:
        "MODEL_MAIN_EFFORT: this setting was renamed. Use MODEL_TALK_EFFORT and MODEL_ACT_EFFORT",
      MODEL_ROUTINE: "MODEL_ROUTINE: this setting was renamed. Use MODEL_OUTSIDE",
      MODEL_ROUTINE_EFFORT:
        "MODEL_ROUTINE_EFFORT: this setting was renamed. Use MODEL_OUTSIDE_EFFORT",
    };
    for (const [name, words] of Object.entries(retired)) {
      const said = whatItSays(() => loadConfig(env({ [name]: LOOKS_SECRET })));
      expect(said).toContain(words);
      expect(said).not.toContain(LOOKS_SECRET);
      // Present and empty is the same as absent, as for every other setting file line.
      expect(() => loadConfig(env({ [name]: "" }))).not.toThrow();
    }
  });

  // The product this code was forked from, spelled in pieces as the guard in
  // test/architecture.test.ts spells it, so that the guard stays strict.
  const EARLIER = ["TIR", "WEN"].join("");

  it("refuses the environment setting's name from the product this was forked from", () => {
    const old = `${EARLIER}_ENV`;
    const said = whatItSays(() => loadConfig(env({ [old]: "production" })));
    expect(said).toContain(`${old}: this setting was renamed. Use AMBARON_ENV`);
    // Refused first, even when the new name is there too and everything else is in order.
    expect(
      whatItSays(() => loadConfig(env({ [old]: "development", AMBARON_ENV: "development" }))),
    ).toContain(`${old}: this setting was renamed. Use AMBARON_ENV`);
    expect(() => loadConfig(env({ [old]: "" }))).not.toThrow();
  });

  it("refuses the vault key's name from the product this was forked from, and never prints the key", () => {
    // Left alone, the old name would be ignored and the server would seal with a fresh key.
    const old = `${EARLIER}_VAULT_KEY`;
    const said = whatItSays(() => loadConfig(env({ [old]: LOOKS_SECRET })));
    expect(said).toContain(`${old}: this setting was renamed. Use AMBARON_VAULT_KEY`);
    expect(said).not.toContain(LOOKS_SECRET);
    expect(
      whatItSays(() => loadConfig(env({ [old]: LOOKS_SECRET, AMBARON_VAULT_KEY: LOOKS_SECRET }))),
    ).toContain(`${old}: this setting was renamed. Use AMBARON_VAULT_KEY`);
    expect(() => loadConfig(env({ [old]: "" }))).not.toThrow();
  });

  it("refuses a model name with a control character, a space or anything outside visible ASCII", () => {
    // A NUL got through start and then failed the first text: the database cannot hold
    // it in runs.model. The others would fail at the provider, or hide in a log.
    const bad = [
      `bad${String.fromCharCode(0)}model`,
      "gpt-6.1-sol\n",
      "gpt-6.1\tsol",
      "gpt 6.1 sol",
      `gpt${String.fromCharCode(0x7f)}`,
      `gpt-${String.fromCharCode(0xe9)}`,
      `gpt-${String.fromCharCode(0xd83d)}`,
    ];
    for (const name of [
      "MODEL_TALK",
      "MODEL_ACT",
      "MODEL_OUTSIDE",
      "MODEL_ALERTS",
      "MODEL_DEALER",
    ]) {
      for (const value of bad) {
        const said = whatItSays(() => loadConfig(env({ [name]: value })));
        expect(said).toContain(`these settings are not valid: ${name}`);
      }
      expect(loadConfig(env({ [name]: "org/some_model:v2.1-preview" }))[name as "MODEL_TALK"]).toBe(
        "org/some_model:v2.1-preview",
      );
    }
  });

  it("refuses an empty model name", () => {
    for (const name of [
      "MODEL_TALK",
      "MODEL_ACT",
      "MODEL_OUTSIDE",
      "MODEL_ALERTS",
      "MODEL_DEALER",
    ]) {
      expect(whatItSays(() => loadConfig(env({ [name]: "" })))).toContain(
        `these settings are not valid: ${name}`,
      );
    }
  });

  it("lets a model it does not know through with any of the seven efforts", () => {
    for (const model of ["some-other-model", "constructor", "toString", "GPT-6.1-SOL"]) {
      for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        const config = loadConfig(
          env({
            MODEL_TALK: model,
            MODEL_TALK_EFFORT: effort,
            MODEL_ACT: model,
            MODEL_ACT_EFFORT: effort,
            MODEL_OUTSIDE: model,
            MODEL_OUTSIDE_EFFORT: effort,
            MODEL_ALERTS: model,
            MODEL_ALERTS_EFFORT: effort,
            MODEL_DEALER: model,
            MODEL_DEALER_EFFORT: effort,
          }),
        );
        expect(config.MODEL_TALK_EFFORT).toBe(effort);
        expect(config.MODEL_ACT_EFFORT).toBe(effort);
        expect(config.MODEL_OUTSIDE_EFFORT).toBe(effort);
        expect(config.MODEL_ALERTS_EFFORT).toBe(effort);
        expect(config.MODEL_DEALER_EFFORT).toBe(effort);
      }
    }
  });

  it("refuses an effort outside the seven by name, for a known model and an unknown one", () => {
    for (const name of EFFORT_SETTINGS) {
      for (const value of [LOOKS_SECRET, "Medium", "medium ", "", "ultra"]) {
        const unknown = {
          MODEL_TALK: "some-other-model",
          MODEL_ACT: "another",
          MODEL_OUTSIDE: "a-third",
          MODEL_ALERTS: "a-fourth",
          MODEL_DEALER: "a-fifth",
        };
        for (const models of [{}, unknown] as Record<string, string>[]) {
          const said = whatItSays(() => loadConfig(env({ ...models, [name]: value })));
          expect(said).toContain(`these settings are not valid: ${name}`);
          expect(said).not.toContain(LOOKS_SECRET);
          expect(said).not.toContain("ultra");
        }
      }
    }
  });

  it("refuses a cap that is too small, too large or not a whole number, by name", () => {
    for (const value of ["15", "128001", "abc", "0", "-8000", "16.5", "", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ MODEL_MAX_OUTPUT_TOKENS: value })));
      expect(said).toContain("these settings are not valid: MODEL_MAX_OUTPUT_TOKENS");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    expect(loadConfig(env({ MODEL_MAX_OUTPUT_TOKENS: "16" })).MODEL_MAX_OUTPUT_TOKENS).toBe(16);
    expect(loadConfig(env({ MODEL_MAX_OUTPUT_TOKENS: "128000" })).MODEL_MAX_OUTPUT_TOKENS).toBe(
      128000,
    );
  });
});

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

describe("the settings of listings, searches and plans", () => {
  it("has the defaults the contracts give", () => {
    const config = loadConfig(env({}));
    expect(config.LISTINGS).toBeUndefined();
    expect(config.VISOR_API_KEY).toBeUndefined();
    expect(config.VISOR_BASE_URL).toBe("https://api.visor.vin/v1");
    expect(config.LISTINGS_DAILY_BUDGET_CENTS).toBe(200);
    expect(config.PHOTOS_MIN_FOR_REAL).toBe(4);
    expect(config.CHECK_TIMES_FREE).toEqual([{ hour: 9, minute: 0 }]);
    expect(config.CHECK_TIMES_PAID).toEqual([
      { hour: 9, minute: 0 },
      { hour: 18, minute: 0 },
    ]);
    expect(config.SEARCHES_MAX_FREE).toBe(1);
    expect(config.SEARCHES_MAX_PAID).toBe(5);
    expect(config.IDLE_ASK_DAYS).toBe(21);
    expect(config.IDLE_PAUSE_DAYS).toBe(7);
    expect(config.PRICE_DROP_MIN_DOLLARS).toBe(250);
    expect(config.PRICE_DROP_MIN_PERCENT).toBe(1);
    expect(config.PAYMENTS).toBeUndefined();
    expect(config.TEXTS_PER_MONTH_PAID).toBe(150);
    expect(config.TEXTS_GRACE_PAID).toBe(20);
    // The plans of 6 December: both sold only when switched on, the fleet plan not at all yet.
    expect([config.OWNER_SALES, config.FLEET_SALES]).toEqual(["off", "off"]);
    expect([
      config.STRIPE_PRICE_OWNER_SMALL_QUARTER,
      config.STRIPE_PRICE_OWNER_SMALL_YEAR,
      config.STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER,
      config.STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR,
    ]).toEqual([undefined, undefined, undefined, undefined]);
    // The prices of 7 December.
    expect([
      config.OWNER_SMALL_QUARTER_DOLLARS,
      config.OWNER_SMALL_YEAR_DOLLARS,
      config.OWNER_HOUSEHOLD_QUARTER_DOLLARS,
      config.OWNER_HOUSEHOLD_YEAR_DOLLARS,
      config.PASS_PRICE_DOLLARS,
    ]).toEqual([30, 90, 50, 150, 100]);
    expect([
      config.FLEET_VEHICLE_MONTH_DOLLARS,
      config.FLEET_VEHICLES_MIN,
      config.FLEET_VEHICLES_MAX,
    ]).toEqual([20, 5, 40]);
    expect([
      config.CARS_MAX_FREE,
      config.CARS_MAX_OWNER_SMALL,
      config.CARS_MAX_OWNER_HOUSEHOLD,
    ]).toEqual([5, 2, 5]);
    expect([
      config.PASS_CREDIT_DAYS,
      config.PASS_CREDIT_MONTHS,
      config.PASS_CREDIT_REMINDER_DAYS,
    ]).toEqual([90, 6, 14]);
    for (const name of [
      "LISTINGS",
      "VISOR_API_KEY",
      "VISOR_BASE_URL",
      "PAYMENTS",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "STRIPE_PUBLISHABLE_KEY",
      "STRIPE_PRICE_OWNER_SMALL_QUARTER",
      "STRIPE_PRICE_OWNER_SMALL_YEAR",
      "STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER",
      "STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR",
      "OWNER_SALES",
      "FLEET_SALES",
      "PASS_CREDIT_DAYS",
      "PASS_CREDIT_MONTHS",
      "PASS_CREDIT_REMINDER_DAYS",
    ]) {
      expect(SETTING_NAMES, name).toContain(name);
    }
    for (const name of [
      "STRIPE_PRICE_PLUS",
      "PLUS_PRICE_DOLLARS",
      "SEARCHES_MAX_PLUS",
      "CHECK_TIMES_PLUS",
      "TEXTS_PER_MONTH_PLUS",
      "TEXTS_GRACE_PLUS",
      "TEXTS_PER_MONTH_FREE",
      "TEXTS_GRACE_FREE",
    ]) {
      expect(SETTING_NAMES, name).not.toContain(name);
    }
  });

  it("refuses each of Plus's retired settings by name, saying what takes its place, and prints no value", () => {
    const cases: [string, string][] = [
      ["STRIPE_PRICE_PLUS", "Use the four STRIPE_PRICE_OWNER_ settings"],
      ["PLUS_PRICE_DOLLARS", "Use the four OWNER_ dollar settings"],
      ["SEARCHES_MAX_PLUS", "Use SEARCHES_MAX_PAID"],
      ["CHECK_TIMES_PLUS", "Use CHECK_TIMES_PAID"],
      ["TEXTS_PER_MONTH_PLUS", "Use TEXTS_PER_MONTH_PAID"],
      ["TEXTS_GRACE_PLUS", "Use TEXTS_GRACE_PAID"],
      ["TEXTS_PER_MONTH_FREE", "The free plan does not text: leave it out"],
      ["TEXTS_GRACE_FREE", "The free plan does not text: leave it out"],
    ];
    for (const [name, instead] of cases) {
      for (const value of ["20", "price_1AbC", LOOKS_SECRET]) {
        expect(() => loadConfig(env({ [name]: value })), `${name}=${value}`).toThrow(
          new SettingsError(`${name}: the $20-a-month Plus of 2026-11-28 was retired. ${instead}`),
        );
        expect(whatItSays(() => loadConfig(env({ [name]: value })))).not.toContain(LOOKS_SECRET);
      }
    }
    // An empty value is no setting at all, as with the renamed ones.
    expect(loadConfig(env({ STRIPE_PRICE_PLUS: "" })).SEARCHES_MAX_PAID).toBe(5);
  });

  it("reads check times in order, each once, from HH:MM times separated by commas", () => {
    expect(loadConfig(env({ CHECK_TIMES_PAID: "18:30, 07:05" })).CHECK_TIMES_PAID).toEqual([
      { hour: 7, minute: 5 },
      { hour: 18, minute: 30 },
    ]);
    expect(loadConfig(env({ CHECK_TIMES_FREE: "00:00,23:59" })).CHECK_TIMES_FREE).toEqual([
      { hour: 0, minute: 0 },
      { hour: 23, minute: 59 },
    ]);
  });

  it("refuses check times that do not read, by name and never by value", () => {
    const bad = [
      "",
      "9:00",
      "24:00",
      "09:60",
      "09:00,",
      "09:00;18:00",
      "09:00,09:00",
      "nine",
      "09:00 18:00",
      LOOKS_SECRET,
      Array.from(
        { length: 25 },
        (_, i) => `${String(i % 24).padStart(2, "0")}:${i < 24 ? "00" : "30"}`,
      ).join(","),
    ];
    for (const name of ["CHECK_TIMES_FREE", "CHECK_TIMES_PAID"]) {
      for (const value of bad) {
        const said = whatItSays(() => loadConfig(env({ [name]: value })));
        expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
        expect(said).not.toContain(LOOKS_SECRET);
      }
    }
  });

  it("refuses a count out of its range or not a whole number, by name", () => {
    const cases: [string, string[]][] = [
      ["LISTINGS_DAILY_BUDGET_CENTS", ["-1", "100001", "1.5", "abc"]],
      ["PHOTOS_MIN_FOR_REAL", ["0", "101", "2.5"]],
      ["SEARCHES_MAX_FREE", ["0", "51"]],
      ["SEARCHES_MAX_PAID", ["0", "51"]],
      ["IDLE_ASK_DAYS", ["0", "366"]],
      ["IDLE_PAUSE_DAYS", ["0", "366"]],
      ["PRICE_DROP_MIN_DOLLARS", ["-1", "100001", "2.5"]],
      ["PRICE_DROP_MIN_PERCENT", ["-1", "101", "abc"]],
      ["TEXTS_PER_MONTH_PAID", ["0", "100001", "1.5"]],
      ["TEXTS_GRACE_PAID", ["-1", "100001", "1.5"]],
      ["CARS_MAX_FREE", ["-1", "101", "1.5"]],
      ["CARS_MAX_OWNER_SMALL", ["0", "101"]],
      ["CARS_MAX_OWNER_HOUSEHOLD", ["0", "101"]],
      ["FLEET_VEHICLES_MAX", ["0", "1001"]],
      ["FLEET_VEHICLE_MONTH_DOLLARS", ["0", "10001"]],
      ["FLEET_VEHICLES_MIN", ["0", "1001"]],
      ["PASS_CREDIT_DAYS", ["0", "366"]],
      ["PASS_CREDIT_MONTHS", ["0", "25"]],
      ["PASS_CREDIT_REMINDER_DAYS", ["0", "61"]],
    ];
    for (const [name, values] of cases) {
      for (const value of [...values, LOOKS_SECRET]) {
        const said = whatItSays(() => loadConfig(env({ [name]: value })));
        expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
        expect(said).not.toContain(LOOKS_SECRET);
      }
    }
    expect(loadConfig(env({ PRICE_DROP_MIN_PERCENT: "0.5" })).PRICE_DROP_MIN_PERCENT).toBe(0.5);
    expect(loadConfig(env({ TEXTS_GRACE_PAID: "0" })).TEXTS_GRACE_PAID).toBe(0);
    expect(loadConfig(env({ CARS_MAX_FREE: "0" })).CARS_MAX_FREE).toBe(0);
  });

  it("caps a save's statistics calls at 3 unless told otherwise, from 0 to 5, by name", () => {
    expect(loadConfig(env({})).SIMILAR_CALLS_AT_SAVE).toBe(3);
    expect(loadConfig(env({ SIMILAR_CALLS_AT_SAVE: "0" })).SIMILAR_CALLS_AT_SAVE).toBe(0);
    expect(loadConfig(env({ SIMILAR_CALLS_AT_SAVE: "5" })).SIMILAR_CALLS_AT_SAVE).toBe(5);
    for (const value of ["-1", "6", "1.5", "abc", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ SIMILAR_CALLS_AT_SAVE: value })));
      expect(said, value).toContain("these settings are not valid: SIMILAR_CALLS_AT_SAVE");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(example).toContain("# SIMILAR_CALLS_AT_SAVE=3");
  });

  it("takes Visor's key exactly when LISTINGS is visor, and never prints it", () => {
    const config = loadConfig(env({ LISTINGS: "visor", VISOR_API_KEY: LOOKS_SECRET }));
    expect(config.VISOR_API_KEY).toBe(LOOKS_SECRET);
    expect(listingsFrom(config)).toBe("visor");
    expect(() => loadConfig(env({ LISTINGS: "visor" }))).toThrow(
      new SettingsError("LISTINGS=visor needs VISOR_API_KEY"),
    );
    for (const listings of [{}, { LISTINGS: "stand-in" }] as Record<string, string>[]) {
      const said = whatItSays(() => loadConfig(env({ ...listings, VISOR_API_KEY: LOOKS_SECRET })));
      expect(said).toContain("VISOR_API_KEY is given, but LISTINGS is not visor");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    for (const value of ["visr", "VISOR", "", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ LISTINGS: value })));
      expect(said).toContain("these settings are not valid: LISTINGS");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    for (const value of ["http://api.visor.vin/v1", "api.visor.vin", "https://"]) {
      expect(whatItSays(() => loadConfig(env({ VISOR_BASE_URL: value })))).toContain(
        "these settings are not valid: VISOR_BASE_URL",
      );
    }
    expect(
      whatItSays(() => loadConfig(env({ LISTINGS: "visor", VISOR_API_KEY: "two words" }))),
    ).toContain("these settings are not valid: VISOR_API_KEY");
  });

  it("uses the stand-in listings outside production, and refuses them in production", () => {
    expect(listingsFrom(loadConfig(env({})))).toBe("stand-in");
    expect(listingsFrom(loadConfig(env({ LISTINGS: "stand-in" })))).toBe("stand-in");
    expect(listingsFrom(loadConfig(env(PRODUCTION)))).toBe("off");
    expect(() => loadConfig(env({ ...PRODUCTION, LISTINGS: "stand-in" }))).toThrow(
      new SettingsError("production needs LISTINGS to be visor or unset"),
    );
    expect(
      listingsFrom(loadConfig(env({ ...PRODUCTION, LISTINGS: "visor", VISOR_API_KEY: "k" }))),
    ).toBe("visor");
  });

  it("takes the Stripe settings all together and exactly when PAYMENTS is stripe, naming what is missing and no value", () => {
    const stripe = {
      STRIPE_SECRET_KEY: LOOKS_SECRET,
      STRIPE_WEBHOOK_SECRET: SIGNING,
      STRIPE_PUBLISHABLE_KEY: PUBLISHABLE,
    };
    const config = loadConfig(env({ PAYMENTS: "stripe", ...stripe }));
    expect(config.STRIPE_SECRET_KEY).toBe(LOOKS_SECRET);
    expect(paymentsFrom(config)).toBe("stripe");
    for (const left of Object.keys(stripe)) {
      const part = Object.fromEntries(Object.entries(stripe).filter(([name]) => name !== left));
      for (const payments of [{}, { PAYMENTS: "stripe" }] as Record<string, string>[]) {
        const said = whatItSays(() => loadConfig(env({ ...payments, ...part })));
        expect(said).toContain(`Stripe needs all of its settings together. Missing: ${left}`);
        expect(said).not.toContain(LOOKS_SECRET);
        expect(said).not.toContain(SIGNING);
      }
    }
    expect(() => loadConfig(env({ PAYMENTS: "stripe" }))).toThrow(
      new SettingsError(
        "PAYMENTS=stripe needs these settings: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PUBLISHABLE_KEY",
      ),
    );
    for (const payments of [{}, { PAYMENTS: "stand-in" }] as Record<string, string>[]) {
      const said = whatItSays(() => loadConfig(env({ ...payments, ...stripe })));
      expect(said).toContain("the STRIPE_ settings are given, but PAYMENTS is not stripe");
      expect(said).not.toContain(LOOKS_SECRET);
    }
  });

  describe("the owner plan's prices and switches", () => {
    const stripe = {
      PAYMENTS: "stripe",
      STRIPE_SECRET_KEY: LOOKS_SECRET,
      STRIPE_WEBHOOK_SECRET: SIGNING,
      STRIPE_PUBLISHABLE_KEY: PUBLISHABLE,
    };
    const prices = {
      STRIPE_PRICE_OWNER_SMALL_QUARTER: "price_SmallQ",
      STRIPE_PRICE_OWNER_SMALL_YEAR: "price_SmallY",
      STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER: "price_HouseQ",
      STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR: "price_HouseY",
    };

    it("takes the four prices together with Stripe, and sells the plan only when switched on", () => {
      const config = loadConfig(env({ ...stripe, ...prices }));
      expect(config.STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR).toBe("price_HouseY");
      expect(config.OWNER_SALES).toBe("off");
      expect(loadConfig(env({ ...stripe, ...prices, OWNER_SALES: "on" })).OWNER_SALES).toBe("on");
      // The stand-in sells the plan with no Stripe price at all.
      expect(loadConfig(env({ OWNER_SALES: "on" })).OWNER_SALES).toBe("on");
      // Stripe without the prices is valid while the plan is not sold.
      expect(loadConfig(env(stripe)).OWNER_SALES).toBe("off");
    });

    it("refuses every bad combination in fixed words that name settings and print no value", () => {
      const allBut = (left: string) =>
        Object.fromEntries(Object.entries(prices).filter(([name]) => name !== left));
      const cases: [Record<string, string>, string][] = [
        ...Object.keys(prices).map((left): [Record<string, string>, string] => [
          { ...stripe, ...allBut(left) },
          `the owner plan's prices are given together. Missing: ${left}`,
        ]),
        [
          { ...stripe, STRIPE_PRICE_OWNER_SMALL_QUARTER: "price_SmallQ" },
          "the owner plan's prices are given together. Missing: STRIPE_PRICE_OWNER_SMALL_YEAR, STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER, STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR",
        ],
        [prices, "the STRIPE_PRICE_OWNER_ settings are given, but PAYMENTS is not stripe"],
        [
          { PAYMENTS: "stand-in", ...prices },
          "the STRIPE_PRICE_OWNER_ settings are given, but PAYMENTS is not stripe",
        ],
        [
          { ...stripe, ...prices, STRIPE_PRICE_OWNER_SMALL_YEAR: "price_SmallQ" },
          "the four STRIPE_PRICE_OWNER_ settings must be four different prices",
        ],
        [
          { ...stripe, ...prices, STRIPE_PRICE_PASS: "price_HouseQ" },
          "STRIPE_PRICE_PASS must not be one of the owner plan's prices",
        ],
        // The four prices are needed with Stripe once the plan is sold.
        [
          { ...stripe, OWNER_SALES: "on" },
          "OWNER_SALES=on with PAYMENTS=stripe needs: STRIPE_PRICE_OWNER_SMALL_QUARTER, STRIPE_PRICE_OWNER_SMALL_YEAR, STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER, STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR",
        ],
        // Production sells none of it until what the plan does is built, whatever else is set.
        [
          { ...PRODUCTION, OWNER_SALES: "on" },
          "production needs OWNER_SALES to be off until the owner plan is built",
        ],
        [
          { ...PRODUCTION, ...stripe, ...prices, OWNER_SALES: "on" },
          "production needs OWNER_SALES to be off until the owner plan is built",
        ],
        // The fleet plan has no price, so nothing can sell it, anywhere.
        [
          { FLEET_SALES: "on" },
          "FLEET_SALES=on needs the fleet plan's price, which is not built yet",
        ],
        [
          { ...stripe, ...prices, OWNER_SALES: "on", FLEET_SALES: "on" },
          "FLEET_SALES=on needs the fleet plan's price, which is not built yet",
        ],
        // A smallest fleet larger than the largest would price a fleet the plan cannot hold.
        [
          { FLEET_VEHICLES_MIN: "41" },
          "FLEET_VEHICLES_MIN must not be more than FLEET_VEHICLES_MAX",
        ],
        [
          { FLEET_VEHICLES_MIN: "10", FLEET_VEHICLES_MAX: "9" },
          "FLEET_VEHICLES_MIN must not be more than FLEET_VEHICLES_MAX",
        ],
      ];
      for (const [values, words] of cases) {
        const said = whatItSays(() => loadConfig(env(values)));
        expect(said, words).toContain(words);
        expect(said).not.toContain(LOOKS_SECRET);
        expect(said).not.toContain(SIGNING);
        expect(said).not.toContain("price_Small");
      }
      expect(() => loadConfig(env({ ...PRODUCTION, OWNER_SALES: "off" }))).not.toThrow();
      for (const [name, value] of [
        ["OWNER_SALES", "yes"],
        ["FLEET_SALES", "true"],
        ["STRIPE_PRICE_OWNER_SMALL_QUARTER", "price 1"],
        ["STRIPE_PRICE_OWNER_SMALL_YEAR", "price-1"],
        ["STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER", ""],
        ["STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR", "x".repeat(201)],
      ] as const) {
        expect(
          whatItSays(() => loadConfig(env({ ...stripe, ...prices, [name]: value }))),
          `${name}=${value}`,
        ).toContain(`these settings are not valid: ${name}`);
      }
    });

    it("needs the free quarter's reminder to fall inside the months it can be redeemed in", () => {
      // Six months hold at least 168 days.
      expect(loadConfig(env({ PASS_CREDIT_REMINDER_DAYS: "60" })).PASS_CREDIT_REMINDER_DAYS).toBe(
        60,
      );
      expect(
        loadConfig(env({ PASS_CREDIT_MONTHS: "1", PASS_CREDIT_REMINDER_DAYS: "27" }))
          .PASS_CREDIT_REMINDER_DAYS,
      ).toBe(27);
      for (const reminder of ["28", "60"]) {
        expect(() =>
          loadConfig(env({ PASS_CREDIT_MONTHS: "1", PASS_CREDIT_REMINDER_DAYS: reminder })),
        ).toThrow(
          new SettingsError(
            "PASS_CREDIT_REMINDER_DAYS must be fewer than the days PASS_CREDIT_MONTHS holds",
          ),
        );
      }
      expect(() =>
        loadConfig(env({ PASS_CREDIT_MONTHS: "2", PASS_CREDIT_REMINDER_DAYS: "56" })),
      ).toThrow("PASS_CREDIT_REMINDER_DAYS must be fewer than the days PASS_CREDIT_MONTHS holds");
      expect(
        loadConfig(env({ PASS_CREDIT_MONTHS: "2", PASS_CREDIT_REMINDER_DAYS: "55" }))
          .PASS_CREDIT_MONTHS,
      ).toBe(2);
    });
  });

  it("takes a publishable key only in Stripe's shape, and only of the secret key's mode, naming both settings and no value", () => {
    const stripe = (secret: string, publishable: string) =>
      env({
        PAYMENTS: "stripe",
        STRIPE_SECRET_KEY: secret,
        STRIPE_WEBHOOK_SECRET: SIGNING,
        STRIPE_PUBLISHABLE_KEY: publishable,
      });
    const secretTest = "sk_test_51AbCdEfGhIjKlMnOp";
    const secretLive = "sk_live_51AbCdEfGhIjKlMnOp";
    const restrictedLive = "rk_live_51AbCdEfGhIjKlMnOp";
    const publishableTest = "pk_test_51ZyXwVuTsRqPoNm";
    const publishableLive = "pk_live_51ZyXwVuTsRqPoNm";
    expect(loadConfig(stripe(secretTest, publishableTest)).STRIPE_PUBLISHABLE_KEY).toBe(
      publishableTest,
    );
    expect(loadConfig(stripe(secretLive, publishableLive)).STRIPE_PUBLISHABLE_KEY).toBe(
      publishableLive,
    );
    expect(loadConfig(stripe(restrictedLive, publishableLive)).STRIPE_PUBLISHABLE_KEY).toBe(
      publishableLive,
    );
    // A secret key whose start says no mode is not compared.
    expect(loadConfig(stripe(LOOKS_SECRET, publishableLive)).STRIPE_PUBLISHABLE_KEY).toBe(
      publishableLive,
    );
    for (const [secret, publishable] of [
      [secretTest, publishableLive],
      [secretLive, publishableTest],
      [restrictedLive, publishableTest],
    ] as const) {
      const said = whatItSays(() => loadConfig(stripe(secret, publishable)));
      expect(() => loadConfig(stripe(secret, publishable))).toThrow(
        new SettingsError(
          "STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY are not of the same mode: both must be test keys or both live keys",
        ),
      );
      expect(said).not.toContain(secret);
      expect(said).not.toContain(publishable);
    }
    for (const value of [
      "sk_test_51AbC",
      "pk_demo_51AbC",
      "pk_test_",
      "pk_test_a-b",
      "pk_live_a b",
    ]) {
      const said = whatItSays(() => loadConfig(stripe(secretTest, value)));
      expect(said, value).toContain("these settings are not valid: STRIPE_PUBLISHABLE_KEY");
      expect(said, value).not.toContain(value);
    }
  });

  it("uses the stand-in payments outside production, and refuses them in production", () => {
    expect(paymentsFrom(loadConfig(env({})))).toBe("stand-in");
    expect(paymentsFrom(loadConfig(env(PRODUCTION)))).toBe("off");
    expect(() => loadConfig(env({ ...PRODUCTION, PAYMENTS: "stand-in" }))).toThrow(
      new SettingsError("production needs PAYMENTS to be stripe or unset"),
    );
  });

  it("names every new setting in .env.example", () => {
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const name of [
      "MODEL_ALERTS",
      "MODEL_ALERTS_EFFORT",
      "MODEL_DEALER",
      "MODEL_DEALER_EFFORT",
      "LISTINGS",
      "VISOR_API_KEY",
      "VISOR_BASE_URL",
      "LISTINGS_DAILY_BUDGET_CENTS",
      "PHOTOS_MIN_FOR_REAL",
      "CHECK_TIMES_FREE",
      "CHECK_TIMES_PAID",
      "SEARCHES_MAX_FREE",
      "SEARCHES_MAX_PAID",
      "IDLE_ASK_DAYS",
      "IDLE_PAUSE_DAYS",
      "PRICE_DROP_MIN_DOLLARS",
      "PRICE_DROP_MIN_PERCENT",
      "PAYMENTS",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "STRIPE_PUBLISHABLE_KEY",
      "TEXTS_PER_MONTH_PAID",
      "TEXTS_GRACE_PAID",
      "OWNER_SALES",
      "FLEET_SALES",
      "STRIPE_PRICE_OWNER_SMALL_QUARTER",
      "STRIPE_PRICE_OWNER_SMALL_YEAR",
      "STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER",
      "STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR",
      "OWNER_SMALL_QUARTER_DOLLARS",
      "OWNER_SMALL_YEAR_DOLLARS",
      "OWNER_HOUSEHOLD_QUARTER_DOLLARS",
      "OWNER_HOUSEHOLD_YEAR_DOLLARS",
      "FLEET_VEHICLE_MONTH_DOLLARS",
      "FLEET_VEHICLES_MIN",
      "FLEET_VEHICLES_MAX",
      "CARS_MAX_FREE",
      "CARS_MAX_OWNER_SMALL",
      "CARS_MAX_OWNER_HOUSEHOLD",
      "PASS_CREDIT_DAYS",
      "PASS_CREDIT_MONTHS",
      "PASS_CREDIT_REMINDER_DAYS",
      "DEALER_EMAIL",
      "PASS_SALES",
      "STRIPE_PRICE_PASS",
      "PASS_PRICE_DOLLARS",
      "PASS_DAYS",
      "PASS_ENDING_NOTICE_DAYS",
      "PASS_NOTICES_AFTER_STOP",
      "PASS_OUTREACH_FAILURE_DAYS",
      "PASS_REFUND_REPLAY_MARGIN_MINUTES",
      "QUOTE_TAX_TOLERANCE_CENTS",
      "QUOTES_SIDE_BY_SIDE_MAX",
      "DEALER_RUNS_PER_THREAD_PER_DAY",
      "DEALER_MODEL_CALLS",
      "PASS_NEWS_PER_DAY",
      "PASS_APPROVAL_HOURS",
      "PASS_REPLY_APPROVAL_HOURS",
      "DEALER_DRAFT_MAX_CHARS",
      "DEALER_SEND_DAYS",
      "DEALER_SEND_HOURS",
      "DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS",
      "DEALER_FOLLOW_UPS_MAX",
      "PASS_CLOSING_NOTE_HOURS",
      "DEALER_EMAIL_DOMAIN",
      "DEALER_EMAIL_FROM_NAME",
      "SES_REGION",
      "SES_ACCESS_KEY_ID",
      "SES_SECRET_ACCESS_KEY",
      "SES_INBOUND_BUCKET",
      "SES_INBOUND_TOPIC_ARN",
      "SES_EVENTS_TOPIC_ARN",
      "SES_CONFIGURATION_SET",
      "DEALER_SITE_READER",
      "DEALER_SITE_USER_AGENT",
      "DEALER_SITE_PAGE_MAX_BYTES",
      "DEALER_SITE_PAUSE_MS",
      "SHIPPING_FROM_MILES",
      "WIDER_OFFER_UNDER",
    ]) {
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toMatch(new RegExp(`^#? ?${name}=`, "m"));
    }
    // A copy of the example would not start with one of Plus's retired settings in it.
    for (const name of [
      "STRIPE_PRICE_PLUS",
      "PLUS_PRICE_DOLLARS",
      "SEARCHES_MAX_PLUS",
      "CHECK_TIMES_PLUS",
      "TEXTS_PER_MONTH_PLUS",
      "TEXTS_GRACE_PLUS",
      "TEXTS_PER_MONTH_FREE",
      "TEXTS_GRACE_FREE",
    ]) {
      expect(example, name).not.toMatch(new RegExp(`^#? ?${name}=`, "m"));
    }
  });
});

describe("the settings of the Buying Pass", () => {
  const stripe = {
    PAYMENTS: "stripe",
    STRIPE_SECRET_KEY: LOOKS_SECRET,
    STRIPE_WEBHOOK_SECRET: SIGNING,
    STRIPE_PUBLISHABLE_KEY: PUBLISHABLE,
  };

  it("has the pass off, at $100 for 90 days, unless set", () => {
    const config = loadConfig(env({}));
    expect([config.PASS_SALES, config.PASS_PRICE_DOLLARS, config.PASS_DAYS]).toEqual([
      "off",
      100,
      90,
    ]);
    expect(config.STRIPE_PRICE_PASS).toBeUndefined();
    // The notice before the end goes a week before it.
    expect(config.PASS_ENDING_NOTICE_DAYS).toBe(7);
    // The money notices wait on counsel for a buyer who said STOP.
    expect(config.PASS_NOTICES_AFTER_STOP).toBe("off");
    // And a failure of ours to reach any dealer cancels and refunds a pass after three days.
    expect(config.PASS_OUTREACH_FAILURE_DAYS).toBe(3);
    // A refund's one replay leaves at least an hour inside the key's 24 hours.
    expect(config.PASS_REFUND_REPLAY_MARGIN_MINUTES).toBe(60);
    // A written quote's tax may be $5 off either way, and four quotes are shown side by side.
    expect([config.QUOTE_TAX_TOLERANCE_CENTS, config.QUOTES_SIDE_BY_SIDE_MAX]).toEqual([500, 4]);
    // A dealer thread starts at most six runs a day, each asking the model at most six times, and
    // a buyer gets at most six texts of news from dealers a day.
    expect([
      config.DEALER_RUNS_PER_THREAD_PER_DAY,
      config.DEALER_MODEL_CALLS,
      config.PASS_NEWS_PER_DAY,
    ]).toEqual([6, 6, 6]);
    // Off is valid in production, where the free plan runs before the pass is switched on.
    expect(loadConfig(env(PRODUCTION)).PASS_SALES).toBe("off");
  });

  it("sells the pass with the stand-in outside production, and with Stripe only with the pass's price", () => {
    expect(loadConfig(env({ PASS_SALES: "on" })).PASS_SALES).toBe("on");
    const withPrice = loadConfig(
      env({ ...stripe, PASS_SALES: "on", STRIPE_PRICE_PASS: "price_Pass1" }),
    );
    expect(withPrice.STRIPE_PRICE_PASS).toBe("price_Pass1");
    expect(() => loadConfig(env({ ...stripe, PASS_SALES: "on" }))).toThrow(
      new SettingsError("PASS_SALES=on with PAYMENTS=stripe needs STRIPE_PRICE_PASS"),
    );
    // The price may be given ahead of the switch.
    expect(loadConfig(env({ ...stripe, STRIPE_PRICE_PASS: "price_Pass1" })).PASS_SALES).toBe("off");
  });

  it("refuses every bad combination in fixed words that name settings and print no value", () => {
    const cases: [Record<string, string>, string][] = [
      [
        { ...PRODUCTION, PASS_SALES: "on" },
        "production needs PASS_SALES to be off until dealer outreach is built",
      ],
      // Even with every Stripe setting and the pass's price: this build cannot deliver it yet.
      [
        { ...PRODUCTION, ...stripe, STRIPE_PRICE_PASS: "price_Pass1", PASS_SALES: "on" },
        "production needs PASS_SALES to be off until dealer outreach is built",
      ],
      [
        { STRIPE_PRICE_PASS: "price_Pass1" },
        "STRIPE_PRICE_PASS is given, but PAYMENTS is not stripe",
      ],
      [
        { PAYMENTS: "stand-in", STRIPE_PRICE_PASS: "price_Pass1" },
        "STRIPE_PRICE_PASS is given, but PAYMENTS is not stripe",
      ],
      [
        { ...stripe, PASS_SALES: "on" },
        "PASS_SALES=on with PAYMENTS=stripe needs STRIPE_PRICE_PASS",
      ],
      // A notice due before the pass began would go out as soon as it was bought.
      [
        { PASS_DAYS: "7", PASS_ENDING_NOTICE_DAYS: "7" },
        "PASS_ENDING_NOTICE_DAYS must be fewer than PASS_DAYS",
      ],
    ];
    for (const [values, words] of cases) {
      const said = whatItSays(() => loadConfig(env(values)));
      expect(said, words).toContain(words);
      expect(said).not.toContain(LOOKS_SECRET);
      expect(said).not.toContain(SIGNING);
    }
    for (const [name, value] of [
      ["PASS_SALES", "yes"],
      ["STRIPE_PRICE_PASS", "price pass"],
      ["PASS_PRICE_DOLLARS", "0"],
      ["PASS_PRICE_DOLLARS", "199.50"],
      ["PASS_DAYS", "0"],
      ["PASS_DAYS", "366"],
      ["PASS_ENDING_NOTICE_DAYS", "0"],
      ["PASS_ENDING_NOTICE_DAYS", "61"],
      ["PASS_NOTICES_AFTER_STOP", "yes"],
      ["PASS_OUTREACH_FAILURE_DAYS", "0"],
      ["PASS_OUTREACH_FAILURE_DAYS", "31"],
      ["PASS_REFUND_REPLAY_MARGIN_MINUTES", "9"],
      ["PASS_REFUND_REPLAY_MARGIN_MINUTES", "361"],
      ["QUOTE_TAX_TOLERANCE_CENTS", "-1"],
      ["QUOTE_TAX_TOLERANCE_CENTS", "10001"],
      ["QUOTE_TAX_TOLERANCE_CENTS", "2.5"],
      ["QUOTES_SIDE_BY_SIDE_MAX", "1"],
      ["QUOTES_SIDE_BY_SIDE_MAX", "11"],
      ["DEALER_RUNS_PER_THREAD_PER_DAY", "0"],
      ["DEALER_RUNS_PER_THREAD_PER_DAY", "51"],
      ["DEALER_MODEL_CALLS", "0"],
      ["DEALER_MODEL_CALLS", "21"],
      ["PASS_NEWS_PER_DAY", "0"],
      ["PASS_NEWS_PER_DAY", "1.5"],
    ] as const) {
      expect(whatItSays(() => loadConfig(env({ ...stripe, [name]: value })))).toContain(
        `these settings are not valid: ${name}`,
      );
    }
  });

  it("asks dealers Monday to Saturday from 8:00 to 18:00, follows up once after two business days, unless set", () => {
    const config = loadConfig(env({}));
    expect(config.PASS_APPROVAL_HOURS).toBe(24);
    expect(config.PASS_REPLY_APPROVAL_HOURS).toBe(24);
    expect(config.DEALER_DRAFT_MAX_CHARS).toBe(900);
    expect(loadConfig(env({ DEALER_DRAFT_MAX_CHARS: "1200" })).DEALER_DRAFT_MAX_CHARS).toBe(1200);
    expect([...config.DEALER_SEND_DAYS]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(config.DEALER_SEND_HOURS).toEqual({ start: 8, end: 18 });
    expect([config.DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS, config.DEALER_FOLLOW_UPS_MAX]).toEqual([
      2, 1,
    ]);
    expect(config.PASS_CLOSING_NOTE_HOURS).toBe(24);
    for (const name of [
      "PASS_APPROVAL_HOURS",
      "PASS_REPLY_APPROVAL_HOURS",
      "DEALER_DRAFT_MAX_CHARS",
      "DEALER_SEND_DAYS",
      "DEALER_SEND_HOURS",
      "DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS",
      "DEALER_FOLLOW_UPS_MAX",
      "PASS_CLOSING_NOTE_HOURS",
    ]) {
      expect(SETTING_NAMES, name).toContain(name);
    }
  });

  it("reads the send days as a set of ISO weekdays and the hours as a start and an end, once at start", () => {
    const days = (value: string) => [
      ...loadConfig(env({ DEALER_SEND_DAYS: value })).DEALER_SEND_DAYS,
    ];
    expect(days("1-5")).toEqual([1, 2, 3, 4, 5]);
    expect(days("1,3,5")).toEqual([1, 3, 5]);
    expect(days("6-7, 1-2")).toEqual([1, 2, 6, 7]);
    expect(days("7")).toEqual([7]);
    expect(days("1-7")).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const hours = (value: string) =>
      loadConfig(env({ DEALER_SEND_HOURS: value })).DEALER_SEND_HOURS;
    expect(hours("9-17")).toEqual({ start: 9, end: 17 });
    expect(hours("0-24")).toEqual({ start: 0, end: 24 });
    expect(hours("08-18")).toEqual({ start: 8, end: 18 });
    expect(loadConfig(env({ DEALER_FOLLOW_UPS_MAX: "0" })).DEALER_FOLLOW_UPS_MAX).toBe(0);
  });

  it("refuses send days, send hours and the new counts out of their bounds, by name", () => {
    for (const [name, value] of [
      ["DEALER_SEND_DAYS", ""],
      ["DEALER_SEND_DAYS", "0"],
      ["DEALER_SEND_DAYS", "8"],
      ["DEALER_SEND_DAYS", "6-1"],
      ["DEALER_SEND_DAYS", "1-5,5"],
      ["DEALER_SEND_DAYS", "1-3-5"],
      ["DEALER_SEND_DAYS", "mon-fri"],
      ["DEALER_SEND_DAYS", "1,,2"],
      ["DEALER_SEND_HOURS", "18-8"],
      ["DEALER_SEND_HOURS", "8-8"],
      ["DEALER_SEND_HOURS", "8-25"],
      ["DEALER_SEND_HOURS", "8"],
      ["DEALER_SEND_HOURS", "8:00-18:00"],
      ["DEALER_SEND_HOURS", "-1-18"],
      ["DEALER_SEND_HOURS", "8-18,20-22"],
      ["PASS_APPROVAL_HOURS", "0"],
      ["PASS_APPROVAL_HOURS", "73"],
      ["PASS_REPLY_APPROVAL_HOURS", "0"],
      ["PASS_REPLY_APPROVAL_HOURS", "73"],
      ["DEALER_DRAFT_MAX_CHARS", "199"],
      ["DEALER_DRAFT_MAX_CHARS", "2001"],
      ["DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS", "0"],
      ["DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS", "11"],
      ["DEALER_FOLLOW_UPS_MAX", "-1"],
      ["DEALER_FOLLOW_UPS_MAX", "4"],
      ["PASS_CLOSING_NOTE_HOURS", "0"],
      ["PASS_CLOSING_NOTE_HOURS", "73"],
      ["PASS_CLOSING_NOTE_HOURS", "1.5"],
    ] as const) {
      expect(
        whatItSays(() => loadConfig(env({ [name]: value }))),
        `${name}=${value}`,
      ).toContain(`these settings are not valid: ${name}`);
    }
  });
});

describe("the settings of safety recalls", () => {
  it("has the defaults the contract gives, and names each in .env.example", () => {
    const config = loadConfig(env({}));
    expect(config.RECALLS).toBeUndefined();
    expect(config.NHTSA_BASE_URL).toBe("https://api.nhtsa.gov");
    expect(config.RECALLS_DAILY_MAX).toBe(300);
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const name of ["RECALLS", "NHTSA_BASE_URL", "RECALLS_DAILY_MAX"]) {
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toMatch(new RegExp(`^#? ?${name}=`, "m"));
    }
  });

  it("uses the stand-in outside production, none in production, and refuses the stand-in there", () => {
    expect(recallsFrom(loadConfig(env({})))).toBe("stand-in");
    expect(recallsFrom(loadConfig(env({ RECALLS: "stand-in" })))).toBe("stand-in");
    expect(recallsFrom(loadConfig(env({ RECALLS: "nhtsa" })))).toBe("nhtsa");
    expect(recallsFrom(loadConfig(env(PRODUCTION)))).toBe("off");
    expect(recallsFrom(loadConfig(env({ ...PRODUCTION, RECALLS: "nhtsa" })))).toBe("nhtsa");
    expect(() => loadConfig(env({ ...PRODUCTION, RECALLS: "stand-in" }))).toThrow(
      new SettingsError("production needs RECALLS to be nhtsa or unset"),
    );
  });

  it("refuses another provider, an address that is not https and a cap out of range, by name and never by value", () => {
    for (const value of ["NHTSA", "off", "vpic", "", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ RECALLS: value })));
      expect(said, value).toContain("these settings are not valid: RECALLS");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    for (const value of [
      "http://api.nhtsa.gov",
      "api.nhtsa.gov",
      "https://",
      `http://${LOOKS_SECRET}`,
    ]) {
      const said = whatItSays(() => loadConfig(env({ NHTSA_BASE_URL: value })));
      expect(said, value).toContain("these settings are not valid: NHTSA_BASE_URL");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    for (const value of ["-1", "10001", "1.5", "abc", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ RECALLS_DAILY_MAX: value })));
      expect(said, value).toContain("these settings are not valid: RECALLS_DAILY_MAX");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    expect(loadConfig(env({ RECALLS_DAILY_MAX: "0" })).RECALLS_DAILY_MAX).toBe(0);
    expect(loadConfig(env({ RECALLS_DAILY_MAX: "10000" })).RECALLS_DAILY_MAX).toBe(10_000);
    expect(loadConfig(env({ NHTSA_BASE_URL: "https://nhtsa.example" })).NHTSA_BASE_URL).toBe(
      "https://nhtsa.example",
    );
  });
});

describe("the settings of cars by VIN (docs/vehicles.md)", () => {
  it("has the defaults the contract gives, and names each in .env.example", () => {
    const config = loadConfig(env({}));
    expect(config.VIN_DECODER).toBeUndefined();
    expect(config.VPIC_BASE_URL).toBe("https://vpic.nhtsa.dot.gov/api");
    expect(config.VIN_DECODES_DAILY_MAX).toBe(1000);
    expect(config.CARS_MAX_FREE).toBe(5);
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const name of ["VIN_DECODER", "VPIC_BASE_URL", "VIN_DECODES_DAILY_MAX", "CARS_MAX_FREE"]) {
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toMatch(new RegExp(`^#? ?${name}=`, "m"));
    }
  });

  it("uses the stand-in outside production, none in production, and refuses the stand-in there", () => {
    expect(vinDecoderFrom(loadConfig(env({})))).toBe("stand-in");
    expect(vinDecoderFrom(loadConfig(env({ VIN_DECODER: "stand-in" })))).toBe("stand-in");
    expect(vinDecoderFrom(loadConfig(env({ VIN_DECODER: "nhtsa" })))).toBe("nhtsa");
    expect(vinDecoderFrom(loadConfig(env(PRODUCTION)))).toBe("off");
    expect(vinDecoderFrom(loadConfig(env({ ...PRODUCTION, VIN_DECODER: "nhtsa" })))).toBe("nhtsa");
    expect(() => loadConfig(env({ ...PRODUCTION, VIN_DECODER: "stand-in" }))).toThrow(
      new SettingsError("production needs VIN_DECODER to be nhtsa or unset"),
    );
  });

  it("refuses another provider, an address that is not https and numbers out of range, by name and never by value", () => {
    for (const value of ["NHTSA", "off", "vpic", "", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ VIN_DECODER: value })));
      expect(said, value).toContain("these settings are not valid: VIN_DECODER");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    for (const value of [
      "http://vpic.nhtsa.dot.gov/api",
      "vpic.nhtsa.dot.gov",
      `http://${LOOKS_SECRET}`,
    ]) {
      const said = whatItSays(() => loadConfig(env({ VPIC_BASE_URL: value })));
      expect(said, value).toContain("these settings are not valid: VPIC_BASE_URL");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    for (const value of ["-1", "10001", "1.5", "abc", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ VIN_DECODES_DAILY_MAX: value })));
      expect(said, value).toContain("these settings are not valid: VIN_DECODES_DAILY_MAX");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    // CARS_MAX_FREE is the plans' setting (docs/billing.md): 0 to 100, 0 meaning a free account
    // keeps no car.
    for (const value of ["-1", "101", "2.5", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ CARS_MAX_FREE: value })));
      expect(said, value).toContain("these settings are not valid: CARS_MAX_FREE");
      expect(said).not.toContain(LOOKS_SECRET);
    }
    expect(loadConfig(env({ VIN_DECODES_DAILY_MAX: "0" })).VIN_DECODES_DAILY_MAX).toBe(0);
    expect(loadConfig(env({ CARS_MAX_FREE: "100" })).CARS_MAX_FREE).toBe(100);
    expect(loadConfig(env({ CARS_MAX_FREE: "0" })).CARS_MAX_FREE).toBe(0);
    expect(loadConfig(env({ VPIC_BASE_URL: "https://vpic.example" })).VPIC_BASE_URL).toBe(
      "https://vpic.example",
    );
  });
});

describe("the settings of pacing", () => {
  const RANGES = [
    ["PACING_FIRST_DAYS", 1, 1, 60],
    ["PACING_SECOND_DAYS", 3, 1, 60],
    ["PACING_QUESTION_DAYS", 3, 1, 60],
  ] as const;

  it("has the provider's ladder as its defaults, and names each in .env.example", () => {
    const config = loadConfig(env({}));
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const [name, fallback] of RANGES) {
      expect(config[name], name).toBe(fallback);
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toContain(`# ${name}=${fallback}`);
    }
  });

  it("takes each as whole days from 1 to 60 and refuses the rest, by name and never by value", () => {
    for (const [name, , low, high] of RANGES) {
      expect(loadConfig(env({ [name]: String(low) }))[name], name).toBe(low);
      expect(loadConfig(env({ [name]: String(high) }))[name], name).toBe(high);
      for (const value of ["0", "61", "1.5", "abc", LOOKS_SECRET]) {
        const said = whatItSays(() => loadConfig(env({ [name]: value })));
        expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
        expect(said).not.toContain(LOOKS_SECRET);
      }
    }
  });
});

describe("the settings of a failed event's tries", () => {
  const RANGES = [
    ["RETRY_SECOND_TRY_SECONDS", 30],
    ["RETRY_THIRD_TRY_SECONDS", 240],
    ["RETRY_AFTER_MAX_SECONDS", 600],
  ] as const;

  it("has its defaults, and names each in .env.example", () => {
    const config = loadConfig(env({}));
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const [name, fallback] of RANGES) {
      expect(config[name], name).toBe(fallback);
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toContain(`# ${name}=${fallback}`);
    }
  });

  it("takes each as whole seconds from 1 to 3600 and refuses the rest, by name and never by value", () => {
    for (const [name] of RANGES) {
      // The third try's wait is never shorter than the second's: each bound is tried with the
      // other at a value that keeps that true.
      const other: Record<string, string> =
        name === "RETRY_SECOND_TRY_SECONDS"
          ? { RETRY_THIRD_TRY_SECONDS: "3600" }
          : name === "RETRY_THIRD_TRY_SECONDS"
            ? { RETRY_SECOND_TRY_SECONDS: "1" }
            : {};
      expect(loadConfig(env({ ...other, [name]: "1" }))[name], name).toBe(1);
      expect(loadConfig(env({ ...other, [name]: "3600" }))[name], name).toBe(3600);
      for (const value of ["0", "3601", "1.5", "-30", "abc", LOOKS_SECRET]) {
        const said = whatItSays(() => loadConfig(env({ ...other, [name]: value })));
        expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
        expect(said).not.toContain(LOOKS_SECRET);
      }
    }
  });

  it("refuses a third try's wait shorter than the second's", () => {
    expect(() =>
      loadConfig(env({ RETRY_SECOND_TRY_SECONDS: "60", RETRY_THIRD_TRY_SECONDS: "59" })),
    ).toThrow("RETRY_THIRD_TRY_SECONDS must not be shorter than RETRY_SECOND_TRY_SECONDS");
    const same = loadConfig(env({ RETRY_SECOND_TRY_SECONDS: "60", RETRY_THIRD_TRY_SECONDS: "60" }));
    expect(same.RETRY_THIRD_TRY_SECONDS).toBe(60);
  });
});

describe("the settings of the red flags", () => {
  const RANGES = [
    ["FLAG_PRICE_UNDER_PERCENT", 20, 5, 90],
    ["FLAG_PRICE_UP_MIN_DOLLARS", 250, 1, 100_000],
    ["FLAG_DAYS_ON_MARKET", 90, 1, 3_650],
    ["RECALL_LOOKUPS_AT_SAVE", 3, 0, 5],
    ["RECALL_LOOKUPS_PER_CHECK", 3, 0, 10],
  ] as const;

  it("has the defaults the contract gives, and names each in .env.example", () => {
    const config = loadConfig(env({}));
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    for (const [name, fallback] of RANGES) {
      expect(config[name], name).toBe(fallback);
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toContain(`# ${name}=${fallback}`);
    }
  });

  it("takes each from its lowest to its highest and refuses the rest, by name and never by value", () => {
    for (const [name, , low, high] of RANGES) {
      expect(loadConfig(env({ [name]: String(low) }))[name], name).toBe(low);
      expect(loadConfig(env({ [name]: String(high) }))[name], name).toBe(high);
      for (const value of [String(low - 1), String(high + 1), "1.5", "abc", LOOKS_SECRET]) {
        const said = whatItSays(() => loadConfig(env({ [name]: value })));
        expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
        expect(said).not.toContain(LOOKS_SECRET);
      }
    }
  });

  it("flags recalls only with a park warning unless FLAG_RECALLS says listed, and refuses any other word by name", () => {
    expect(loadConfig(env({})).FLAG_RECALLS).toBe("park_warning");
    expect(loadConfig(env({ FLAG_RECALLS: "listed" })).FLAG_RECALLS).toBe("listed");
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(example).toContain("# FLAG_RECALLS=park_warning");
    for (const value of ["all", "PARK_WARNING", "", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ FLAG_RECALLS: value })));
      expect(said, value).toContain("these settings are not valid: FLAG_RECALLS");
      expect(said).not.toContain(LOOKS_SECRET);
    }
  });
});

describe("the settings of long distance", () => {
  it("count shipping from 150 miles and offer to look across Florida under 3 matches, unless set", () => {
    const config = loadConfig(env({}));
    expect([config.SHIPPING_FROM_MILES, config.WIDER_OFFER_UNDER]).toEqual([150, 3]);
    expect(loadConfig(env(PRODUCTION)).SHIPPING_FROM_MILES).toBe(150);
  });

  it("take whole numbers at each end of their ranges", () => {
    for (const [name, value, read] of [
      ["SHIPPING_FROM_MILES", "50", 50],
      ["SHIPPING_FROM_MILES", "500", 500],
      ["WIDER_OFFER_UNDER", "0", 0],
      ["WIDER_OFFER_UNDER", "20", 20],
    ] as const) {
      expect(loadConfig(env({ [name]: value }))[name], `${name}=${value}`).toBe(read);
    }
  });

  it("refuse a value outside its range, or not whole, by the setting's name alone", () => {
    for (const [name, value] of [
      ["SHIPPING_FROM_MILES", "49"],
      ["SHIPPING_FROM_MILES", "501"],
      ["SHIPPING_FROM_MILES", "150.5"],
      ["SHIPPING_FROM_MILES", "far"],
      ["WIDER_OFFER_UNDER", "-1"],
      ["WIDER_OFFER_UNDER", "21"],
      ["WIDER_OFFER_UNDER", "2.5"],
    ] as const) {
      const said = whatItSays(() => loadConfig(env({ [name]: value })));
      expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
      expect(said).not.toContain(`=${value}`);
    }
  });
});

describe("the .env file", () => {
  it("fills in what the environment does not have", () => {
    const path = settingsFile(
      "present.env",
      ["# a comment", "PORT=4100", 'PGLITE_DATA_DIR="quoted value"', "", "QUEUE=inline"].join("\n"),
    );
    const target = env({});
    expect(loadEnvFile(path, target)).toBe("loaded");
    expect(target).toEqual({ PORT: "4100", PGLITE_DATA_DIR: "quoted value", QUEUE: "inline" });
    expect(loadConfig(target).PORT).toBe(4100);
  });

  it("is not an error when there is no file", () => {
    const target = env({ PORT: "4200" });
    expect(loadEnvFile(join(folder, "absent.env"), target)).toBe("missing");
    expect(target).toEqual({ PORT: "4200" });
  });

  it("lets the environment win over the file, even when the environment's value is empty", () => {
    const path = settingsFile("override.env", "PORT=4100\nMODEL_TALK=from-file\nQUEUE=inline\n");
    const target = env({ PORT: "4300", MODEL_TALK: "" });
    expect(loadEnvFile(path, target)).toBe("loaded");
    expect(target).toEqual({ PORT: "4300", MODEL_TALK: "", QUEUE: "inline" });
  });

  it("accepts a file URL", () => {
    const path = settingsFile("url.env", "PORT=4400\n");
    const target = env({});
    expect(loadEnvFile(new URL(`file:///${path.replaceAll("\\", "/")}`), target)).toBe("loaded");
    expect(target.PORT).toBe("4400");
  });

  it("never shows a value from the file in an error or a log line", () => {
    const logs = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];
    const path = settingsFile(
      "secrets.env",
      [
        `LINQ_API_KEY=${LOOKS_SECRET}`,
        `PORT=${LOOKS_SECRET}`,
        `OPENAI_API_KEY=${LOOKS_SECRET}`,
      ].join("\n"),
    );
    const target = env({});
    expect(loadEnvFile(path, target)).toBe("loaded");
    const said = whatItSays(() => loadConfig(target));
    expect(said).toContain("PORT");
    expect(said).not.toContain(LOOKS_SECRET);

    delete target.PORT;
    const partial = whatItSays(() => loadConfig(target));
    expect(partial).toContain("LINQ_WEBHOOK_SECRET");
    expect(partial).not.toContain(LOOKS_SECRET);

    for (const log of logs) {
      expect(log).not.toHaveBeenCalled();
    }
  });

  it("names the path and nothing else when the file cannot be read", () => {
    const directory = join(folder, "a-folder.env");
    mkdirSync(directory);
    const said = whatItSays(() => loadEnvFile(directory, env({})));
    expect(said).toContain("could not read the settings file");
    expect(said).toContain("a-folder.env");
  });

  it("is read only by the server and the migration script", () => {
    // Tests and the demo build their settings by hand. If one of them, or loadConfig
    // itself, read a developer's .env, a real key could end up in a test run.
    const root = new URL("../", import.meta.url);
    const text = (path: string) => readFileSync(new URL(path, root), "utf8");
    for (const path of ["src/server.ts", "src/db/migrate.ts"]) {
      expect(text(path)).toContain("loadEnvFile();");
    }
    for (const path of ["scripts/demo.ts", "test/helpers.ts", "src/app.ts", "src/http/app.ts"]) {
      expect(text(path)).not.toContain("loadEnvFile");
    }
    // In the settings module the name appears once, where it is defined.
    expect(text("src/config.ts").split("loadEnvFile").length - 1).toBe(1);
  });
});

describe("the public address and the website's settings", () => {
  const production = {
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
  };

  it("refuses production on a plain http address, in fixed words", () => {
    for (const address of [undefined, "http://ambaron.example", "http://localhost:3000"]) {
      const settings = address ? { ...production, PUBLIC_BASE_URL: address } : production;
      expect(() => loadConfig(env(settings))).toThrow(
        new SettingsError("production needs PUBLIC_BASE_URL to be an https address"),
      );
    }
    expect(
      loadConfig(env({ ...production, PUBLIC_BASE_URL: "https://ambaron.example" }))
        .PUBLIC_BASE_URL,
    ).toBe("https://ambaron.example");
  });

  it("takes only an http or https address, and names the setting without its value", () => {
    for (const address of ["ftp://ambaron.example", "javascript:alert(1)", "ambaron.example"]) {
      let said = "";
      try {
        loadConfig(env({ PUBLIC_BASE_URL: address }));
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsError);
        said = String((error as Error).message);
      }
      expect(said, address).toBe("these settings are not valid: PUBLIC_BASE_URL");
    }
  });

  it("takes a header name for the visitor's address, and refuses anything else", () => {
    expect(loadConfig(env({})).CLIENT_ADDRESS_HEADER).toBeUndefined();
    expect(
      loadConfig(env({ CLIENT_ADDRESS_HEADER: "x-forwarded-for" })).CLIENT_ADDRESS_HEADER,
    ).toBe("x-forwarded-for");
    expect(() => loadConfig(env({ CLIENT_ADDRESS_HEADER: "X Forwarded: for" }))).toThrow(
      new SettingsError("these settings are not valid: CLIENT_ADDRESS_HEADER"),
    );
  });

  it("refuses production without the header for the visitor's address, in fixed words, and starts with it", () => {
    const { CLIENT_ADDRESS_HEADER: _named, ...without } = {
      ...production,
      PUBLIC_BASE_URL: "https://ambaron.example",
    };
    expect(() => loadConfig(env(without))).toThrow(
      new SettingsError(
        "production needs CLIENT_ADDRESS_HEADER: the server sits behind the host's proxy, and without the header every visitor would share the proxy's address",
      ),
    );
    for (const header of ["true-client-ip", "cf-connecting-ip"]) {
      expect(
        loadConfig(env({ ...without, CLIENT_ADDRESS_HEADER: header })).CLIENT_ADDRESS_HEADER,
      ).toBe(header);
    }
    // Outside production the connection's own address is used, as tests and local work do.
    expect(loadConfig(env({ AMBARON_ENV: "development" })).CLIENT_ADDRESS_HEADER).toBeUndefined();
  });

  it("takes Google sign-in's two settings both or neither, in fixed words that print no value", () => {
    const id = "123456789012-madeuptestclient.apps.googleusercontent.com";
    const secret = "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printed";
    const off = loadConfig(env({}));
    expect([off.GOOGLE_CLIENT_ID, off.GOOGLE_CLIENT_SECRET]).toEqual([undefined, undefined]);
    expect(googleSignInOn(off)).toBe(false);
    const on = loadConfig(env({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret }));
    expect(googleSignInOn(on)).toBe(true);
    const halves: Record<string, string>[] = [
      { GOOGLE_CLIENT_ID: id },
      { GOOGLE_CLIENT_SECRET: secret },
    ];
    for (const half of halves) {
      expect(() => loadConfig(env(half))).toThrow(new SettingsError(GOOGLE_HALF_GIVEN));
    }
    // A client ID is Google's shape; a secret is printable ASCII. Neither value is ever printed.
    for (const bad of [
      { GOOGLE_CLIENT_ID: "not-a-client-id", GOOGLE_CLIENT_SECRET: secret },
      { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: "has a space" },
    ]) {
      let said = "";
      try {
        loadConfig(env(bad));
      } catch (error) {
        expect(error).toBeInstanceOf(SettingsError);
        said = String((error as Error).message);
      }
      expect(said).toMatch(/^these settings are not valid: GOOGLE_CLIENT_(ID|SECRET)$/);
      expect(said).not.toContain(secret);
    }
    // Google sign-in refuses to turn on when the base address is more than a site's origin, so the
    // redirect address has one spelling; without Google the same address is taken as before.
    for (const base of [
      "https://ambaron.example/app",
      "https://ambaron.example/?",
      "https://ambaron.example/?x=1",
      "https://ambaron.example/#top",
      "https://user:pass@ambaron.example",
    ]) {
      expect(
        () =>
          loadConfig(
            env({ PUBLIC_BASE_URL: base, GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret }),
          ),
        base,
      ).toThrow(new SettingsError(GOOGLE_BASE_URL_NOT_ORIGIN));
      expect(googleSignInOn(loadConfig(env({ PUBLIC_BASE_URL: base }))), base).toBe(false);
    }
    for (const base of [
      "https://ambaron.example",
      "https://ambaron.example/",
      "https://AMBARON.example:443",
    ]) {
      expect(
        googleSignInOn(
          loadConfig(
            env({ PUBLIC_BASE_URL: base, GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret }),
          ),
        ),
        base,
      ).toBe(true);
    }
    expect(isOriginOnly("http://localhost:3000")).toBe(true);
    expect(isOriginOnly("ftp://ambaron.example")).toBe(false);
    expect(isOriginOnly("not an address")).toBe(false);
    // Production takes them, on its https address.
    expect(
      googleSignInOn(
        loadConfig(
          env({
            ...production,
            PUBLIC_BASE_URL: "https://ambaron.example",
            GOOGLE_CLIENT_ID: id,
            GOOGLE_CLIENT_SECRET: secret,
          }),
        ),
      ),
    ).toBe(true);
  });
});

describe("production is said, never assumed", () => {
  const production = {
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

  it("refuses NODE_ENV=production unless AMBARON_ENV is production too, in fixed words", () => {
    // Unset would mean development, and development registers the pages that read across customers.
    for (const ambaronEnv of [undefined, "development", "test"]) {
      const settings: Record<string, string> = { NODE_ENV: "production" };
      if (ambaronEnv) {
        settings.AMBARON_ENV = ambaronEnv;
      }
      expect(() => loadConfig(env(settings)), String(ambaronEnv)).toThrow(
        new SettingsError("NODE_ENV is production, so AMBARON_ENV must be set to production"),
      );
    }
    expect(loadConfig(env({ ...production, NODE_ENV: "production" })).AMBARON_ENV).toBe(
      "production",
    );
  });

  it("still takes an unset AMBARON_ENV as development when NODE_ENV is not production", () => {
    for (const nodeEnv of [undefined, "development", "test"]) {
      const settings: Record<string, string> = nodeEnv ? { NODE_ENV: nodeEnv } : {};
      expect(loadConfig(env(settings)).AMBARON_ENV, String(nodeEnv)).toBe("development");
    }
  });

  it("refuses a plain http model endpoint in production, and takes one outside it", () => {
    for (const address of ["http://api.openai.com/v1", "HTTP://localhost:8080/v1"]) {
      expect(() => loadConfig(env({ ...production, OPENAI_BASE_URL: address })), address).toThrow(
        new SettingsError("production needs OPENAI_BASE_URL to be an https address"),
      );
      expect(loadConfig(env({ OPENAI_BASE_URL: address })).OPENAI_BASE_URL).toBe(address);
    }
    expect(loadConfig(env(production)).OPENAI_BASE_URL).toBe("https://api.openai.com/v1");
    expect(
      loadConfig(env({ ...production, OPENAI_BASE_URL: "https://openai.example/v1" }))
        .OPENAI_BASE_URL,
    ).toBe("https://openai.example/v1");
  });
});

describe("the dealer channel's settings for Amazon SES", () => {
  // Made up: they only look like an access key and a secret.
  const SES = {
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
    SES_SECRET_ACCESS_KEY: "looks/like+a/secret/access/key/0000000000",
    SES_INBOUND_BUCKET: "deals-inbound-example",
    SES_INBOUND_TOPIC_ARN: "arn:aws:sns:us-east-1:123456789012:deals-inbound",
  };
  const withSes = { DEALER_EMAIL: "ses", DEALER_EMAIL_DOMAIN: "deals.example.org", ...SES };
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

  it("takes SES with all of its settings, in production too, and the display name's default", () => {
    const config = loadConfig(env(withSes));
    expect(config.DEALER_EMAIL).toBe("ses");
    expect(config.DEALER_EMAIL_FROM_NAME).toBe("Ambaron");
    expect(config.SES_EVENTS_TOPIC_ARN).toBeUndefined();
    expect(loadConfig(env({ ...production, ...withSes })).DEALER_EMAIL).toBe("ses");
    expect(
      loadConfig(
        env({
          ...withSes,
          SES_EVENTS_TOPIC_ARN: "arn:aws:sns:us-east-1:123456789012:deals-events",
          SES_CONFIGURATION_SET: "deals",
          DEALER_EMAIL_FROM_NAME: "Ambaron for Pat",
        }),
      ).SES_CONFIGURATION_SET,
    ).toBe("deals");
  });

  it("refuses half of SES's settings, naming only the ones missing", () => {
    for (const name of Object.keys(SES)) {
      const partial: Record<string, string> = { ...withSes };
      delete partial[name];
      const said = whatItSays(() => loadConfig(env(partial)));
      expect(said, name).toContain(
        `Amazon SES needs all of its settings together. Missing: ${name}`,
      );
      expect(said, name).not.toContain(SES.SES_SECRET_ACCESS_KEY);
    }
  });

  it("refuses SES with no domain, and SES's settings with another provider", () => {
    expect(() => loadConfig(env({ DEALER_EMAIL: "ses", ...SES }))).toThrow(
      new SettingsError("DEALER_EMAIL=ses needs DEALER_EMAIL_DOMAIN"),
    );
    expect(() =>
      loadConfig(env({ DEALER_EMAIL: "ses", DEALER_EMAIL_DOMAIN: "deals.example.org" })),
    ).toThrow(
      new SettingsError(
        "DEALER_EMAIL=ses needs these settings: SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY, SES_INBOUND_BUCKET, SES_INBOUND_TOPIC_ARN",
      ),
    );
    for (const provider of ["off", "stand-in"]) {
      expect(() => loadConfig(env({ ...withSes, DEALER_EMAIL: provider })), provider).toThrow(
        new SettingsError("the SES_ settings are given, but DEALER_EMAIL is not ses"),
      );
      expect(
        () => loadConfig(env({ DEALER_EMAIL: provider, SES_CONFIGURATION_SET: "deals" })),
        provider,
      ).toThrow(new SettingsError("the SES_ settings are given, but DEALER_EMAIL is not ses"));
    }
  });

  it("refuses a topic in another region than SES's", () => {
    for (const name of ["SES_INBOUND_TOPIC_ARN", "SES_EVENTS_TOPIC_ARN"]) {
      expect(
        () =>
          loadConfig(
            env({ ...withSes, [name]: "arn:aws:sns:eu-west-1:123456789012:deals-inbound" }),
          ),
        name,
      ).toThrow(new SettingsError(`${name} must be a topic in SES_REGION`));
    }
  });

  it("refuses ambaron.com and every name under it as the domain, which belong to someone else", () => {
    for (const domain of ["ambaron.com", "deals.ambaron.com", "a.b.ambaron.com"]) {
      expect(() => loadConfig(env({ ...withSes, DEALER_EMAIL_DOMAIN: domain })), domain).toThrow(
        new SettingsError("DEALER_EMAIL_DOMAIN must not be ambaron.com or a name under it"),
      );
    }
    // A name that only ends in the same letters is not under it, and Ambaron's own domain,
    // ambaron.ai (Cameron's decision of 2026-11-29), passes with its dealer subdomain.
    for (const domain of ["notambaron.com", "ambaron.ai", "deals.ambaron.ai", "ambaron.com.ai"]) {
      expect(
        loadConfig(env({ ...withSes, DEALER_EMAIL_DOMAIN: domain })).DEALER_EMAIL_DOMAIN,
        domain,
      ).toBe(domain);
    }
  });

  it("takes a domain only as long as a whole thread address on it still fits 254 characters", () => {
    // Labels of 63, 63, 63 and 44 characters: 236 in all, one too many; then 235.
    const label = (length: number) => "a".repeat(length);
    const tooLong = [label(63), label(63), label(63), label(44)].join(".");
    expect(tooLong.length).toBe(236);
    expect(
      whatItSays(() => loadConfig(env({ ...withSes, DEALER_EMAIL_DOMAIN: tooLong }))),
    ).toContain("these settings are not valid: DEALER_EMAIL_DOMAIN");
    const longest = [label(63), label(63), label(63), label(43)].join(".");
    expect(longest.length).toBe(235);
    const domain = loadConfig(
      env({ ...withSes, DEALER_EMAIL_DOMAIN: longest }),
    ).DEALER_EMAIL_DOMAIN;
    const address = threadAddress(domain ?? "");
    expect(address.length).toBe(254);
    expect(
      emailFault({
        from: address,
        to: "sales@dealer.example",
        counterparty: "dealer",
        subject: "s",
        text: "t",
      }),
    ).toBeUndefined();
  });

  it("refuses a domain, a display name or an SES value that is not in its shape, by name only", () => {
    const cases: [string, string][] = [
      ["DEALER_EMAIL_DOMAIN", "Deals.Example.org"],
      ["DEALER_EMAIL_DOMAIN", "localhost"],
      ["DEALER_EMAIL_DOMAIN", "deals.example.org."],
      ["DEALER_EMAIL_DOMAIN", "deals..example.org"],
      ["DEALER_EMAIL_DOMAIN", "-deals.example.org"],
      ["DEALER_EMAIL_FROM_NAME", '"Ambaron" <x@y.example>'],
      ["DEALER_EMAIL_FROM_NAME", `Ambaron${String.fromCharCode(10)}Bcc: a@b.example`],
      ["DEALER_EMAIL_FROM_NAME", ""],
      ["SES_REGION", "US-EAST-1"],
      ["SES_REGION", "us-east"],
      ["SES_ACCESS_KEY_ID", "akia lower"],
      ["SES_SECRET_ACCESS_KEY", "has a space"],
      ["SES_INBOUND_BUCKET", "Upper_Case"],
      ["SES_INBOUND_BUCKET", "deals.inbound"],
      ["SES_INBOUND_TOPIC_ARN", "arn:aws:sqs:us-east-1:123456789012:deals"],
      ["SES_INBOUND_TOPIC_ARN", "arn:aws-cn:sns:cn-north-1:123456789012:deals"],
      ["SES_CONFIGURATION_SET", "has space"],
    ];
    for (const [name, value] of cases) {
      const said = whatItSays(() => loadConfig(env({ ...withSes, [name]: value })));
      expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
      if (name === "SES_SECRET_ACCESS_KEY") {
        expect(said).not.toContain(value);
      }
    }
  });
});

describe("the settings of the owner's alerts (docs/owner.md)", () => {
  // Made up: they only look like an access key and a secret.
  const SENDING = {
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
    SES_SECRET_ACCESS_KEY: "looks/like+a/secret/access/key/0000000000",
  };
  const RECEIVING = {
    SES_INBOUND_BUCKET: "deals-inbound-example",
    SES_INBOUND_TOPIC_ARN: "arn:aws:sns:us-east-1:123456789012:deals-inbound",
  };
  const ADDRESSES = {
    OWNER_ALERTS_TO: "owner@example.org",
    OWNER_ALERTS_FROM: "owner@example.org",
  };
  const owner = { OWNER_ALERTS: "ses", ...SENDING, ...ADDRESSES };
  const dealer = { DEALER_EMAIL: "ses", DEALER_EMAIL_DOMAIN: "deals.example.org" };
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

  it("is off by default, and names each setting in .env.example", () => {
    const config = loadConfig(env({}));
    expect(config.OWNER_ALERTS).toBe("off");
    expect(config.OWNER_ALERTS_TO).toBeUndefined();
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(example).toContain("# OWNER_ALERTS=off");
    for (const name of ["OWNER_ALERTS", "OWNER_ALERTS_TO", "OWNER_ALERTS_FROM"]) {
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toContain(`# ${name}=`);
    }
  });

  it("sends through SES with the three sending settings alone while the dealer channel is off, in production too", () => {
    expect(loadConfig(env(owner)).OWNER_ALERTS).toBe("ses");
    expect(loadConfig(env({ ...owner, DEALER_EMAIL: "off" })).DEALER_EMAIL).toBe("off");
    expect(loadConfig(env({ ...production, ...owner })).OWNER_ALERTS).toBe("ses");
    // The same address may be both.
    expect(loadConfig(env(owner)).OWNER_ALERTS_FROM).toBe(loadConfig(env(owner)).OWNER_ALERTS_TO);
  });

  it("still refuses the receiving settings without DEALER_EMAIL=ses, by name and never by value", () => {
    for (const [name, value] of Object.entries({
      ...RECEIVING,
      SES_EVENTS_TOPIC_ARN: "arn:aws:sns:us-east-1:123456789012:deals-events",
      SES_CONFIGURATION_SET: "deals",
    })) {
      for (const provider of ["off", "stand-in"]) {
        const said = whatItSays(() =>
          loadConfig(env({ ...owner, DEALER_EMAIL: provider, [name]: value })),
        );
        expect(said, `${name} ${provider}`).toContain(
          `these SES_ settings are for dealer mail and need DEALER_EMAIL=ses: ${name}`,
        );
        expect(said).not.toContain(SENDING.SES_SECRET_ACCESS_KEY);
      }
    }
  });

  it("leaves DEALER_EMAIL=ses needing all it needed, with the owner's alerts on or off", () => {
    for (const alerts of [{}, owner]) {
      expect(loadConfig(env({ ...alerts, ...dealer, ...SENDING, ...RECEIVING })).DEALER_EMAIL).toBe(
        "ses",
      );
      expect(() => loadConfig(env({ ...alerts, ...dealer, ...SENDING }))).toThrow(
        new SettingsError(
          "Amazon SES needs all of its settings together. Missing: SES_INBOUND_BUCKET, SES_INBOUND_TOPIC_ARN",
        ),
      );
    }
  });

  it("refuses the three sending settings alone when the owner's alerts are not ses, as before", () => {
    for (const alerts of ["off", "stand-in"]) {
      expect(() => loadConfig(env({ OWNER_ALERTS: alerts, ...SENDING })), alerts).toThrow(
        new SettingsError(
          "Amazon SES needs all of its settings together. Missing: SES_INBOUND_BUCKET, SES_INBOUND_TOPIC_ARN",
        ),
      );
    }
    // And all five with no dealer channel, whatever the owner's alerts.
    for (const alerts of [{}, owner]) {
      expect(() => loadConfig(env({ ...alerts, ...SENDING, ...RECEIVING }))).toThrow(SettingsError);
    }
  });

  it("needs every sending setting and both addresses with ses, naming those missing and no value", () => {
    for (const name of [...Object.keys(SENDING), ...Object.keys(ADDRESSES)]) {
      const partial: Record<string, string> = { ...owner };
      delete partial[name];
      const said = whatItSays(() => loadConfig(env(partial)));
      expect(said, name).toContain(`OWNER_ALERTS=ses needs these settings: ${name}`);
      expect(said).not.toContain(SENDING.SES_SECRET_ACCESS_KEY);
      expect(said).not.toContain("owner@example.org");
    }
  });

  it("takes a plain single address only, and never a from address on ambaron.com", () => {
    for (const name of ["OWNER_ALERTS_TO", "OWNER_ALERTS_FROM"]) {
      for (const value of [
        "Owner <owner@example.org>",
        "owner@example.org, other@example.org",
        "owner@example.org other@example.org",
        "owner@localhost",
        "owner",
        `owner@example.org${String.fromCharCode(10)}Bcc: x@example.org`,
        `${"a".repeat(65)}@example.org`,
      ]) {
        const said = whatItSays(() => loadConfig(env({ ...owner, [name]: value })));
        expect(said, `${name}=${value}`).toContain(`these settings are not valid: ${name}`);
        expect(said).not.toContain(value);
      }
    }
    for (const from of ["alerts@ambaron.com", "alerts@deals.ambaron.com", "alerts@AMBARON.COM"]) {
      expect(() => loadConfig(env({ ...owner, OWNER_ALERTS_FROM: from })), from).toThrow(
        new SettingsError("OWNER_ALERTS_FROM must not be on ambaron.com or a name under it"),
      );
    }
    expect(
      loadConfig(env({ ...owner, OWNER_ALERTS_FROM: "alerts@ambaron.ai" })).OWNER_ALERTS_FROM,
    ).toBe("alerts@ambaron.ai");
  });

  it("refuses an address with nothing to send to it, and the stand-in in production", () => {
    for (const name of Object.keys(ADDRESSES)) {
      expect(() => loadConfig(env({ [name]: "owner@example.org" })), name).toThrow(
        new SettingsError(`${name} is given, but OWNER_ALERTS is off`),
      );
    }
    expect(loadConfig(env({ OWNER_ALERTS: "stand-in" })).OWNER_ALERTS).toBe("stand-in");
    expect(() => loadConfig(env({ ...production, OWNER_ALERTS: "stand-in" }))).toThrow(
      new SettingsError("production needs OWNER_ALERTS to be off or ses"),
    );
    expect(whatItSays(() => loadConfig(env({ OWNER_ALERTS: "email" })))).toContain(
      "these settings are not valid: OWNER_ALERTS",
    );
  });
});

describe("the settings of signing in by email (docs/account.md)", () => {
  // Made up: they only look like an access key and a secret.
  const SENDING = {
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
    SES_SECRET_ACCESS_KEY: "looks/like+a/secret/access/key/0000000000",
  };
  const RECEIVING = {
    SES_INBOUND_BUCKET: "deals-inbound-example",
    SES_INBOUND_TOPIC_ARN: "arn:aws:sns:us-east-1:123456789012:deals-inbound",
  };
  const mail = { BUYER_MAIL: "ses", BUYER_MAIL_FROM: "signin@mail.ambaron.ai", ...SENDING };
  const owner = {
    OWNER_ALERTS: "ses",
    OWNER_ALERTS_TO: "owner@example.org",
    OWNER_ALERTS_FROM: "owner@example.org",
  };
  const dealer = { DEALER_EMAIL: "ses", DEALER_EMAIL_DOMAIN: "deals.example.org" };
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

  it("is off by default with a day's ceiling of 1,000, and names each setting in .env.example", () => {
    const config = loadConfig(env({}));
    expect(config.BUYER_MAIL).toBe("off");
    expect(config.BUYER_MAIL_FROM).toBeUndefined();
    expect(config.BUYER_MAIL_DAILY_MAX).toBe(1000);
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(example).toContain("# BUYER_MAIL=off");
    expect(example).toContain("# BUYER_MAIL_DAILY_MAX=1000");
    for (const name of ["BUYER_MAIL", "BUYER_MAIL_FROM", "BUYER_MAIL_DAILY_MAX"]) {
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toContain(`# ${name}=`);
    }
  });

  it("has the free watch's email settings, their defaults and their bounds, in .env.example", () => {
    const config = loadConfig(env({}));
    expect(config.ALERT_MAIL_DAILY_MAX).toBe(5000);
    expect(config.ALERT_MAIL_POSTAL_ADDRESS).toBeUndefined();
    expect(config.MAIL_IDLE_PAUSE_DAYS).toBe(28);
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(example).toContain("# ALERT_MAIL_DAILY_MAX=5000");
    expect(example).toContain("# MAIL_IDLE_PAUSE_DAYS=28");
    for (const name of [
      "ALERT_MAIL_DAILY_MAX",
      "ALERT_MAIL_POSTAL_ADDRESS",
      "MAIL_IDLE_PAUSE_DAYS",
    ]) {
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toContain(`# ${name}=`);
    }
    const address = "100 Example Street, Suite 1, Miami, FL 33101";
    expect(loadConfig(env({ ALERT_MAIL_POSTAL_ADDRESS: address })).ALERT_MAIL_POSTAL_ADDRESS).toBe(
      address,
    );
    for (const [name, value] of [
      ["ALERT_MAIL_DAILY_MAX", "0"],
      ["MAIL_IDLE_PAUSE_DAYS", "6"],
      ["MAIL_IDLE_PAUSE_DAYS", "366"],
      ["ALERT_MAIL_POSTAL_ADDRESS", "1 St"],
      ["ALERT_MAIL_POSTAL_ADDRESS", "100 Example Street\nMiami"],
      ["ALERT_MAIL_POSTAL_ADDRESS", "x".repeat(201)],
    ] as const) {
      expect(
        whatItSays(() => loadConfig(env({ [name]: value }))),
        value,
      ).toContain(`these settings are not valid: ${name}`);
    }
  });

  it("refuses production without a postal address while emails to customers can be sent", () => {
    const { ALERT_MAIL_POSTAL_ADDRESS: _, ...without } = production;
    expect(whatItSays(() => loadConfig(env(without)))).toContain(
      "production needs ALERT_MAIL_POSTAL_ADDRESS while emails to customers can be sent",
    );
    // Outside production it is not needed: an email with none is not sent.
    expect(loadConfig(env(mail)).ALERT_MAIL_POSTAL_ADDRESS).toBeUndefined();
  });

  it("takes a day's ceiling from 1 to 100,000 and refuses any other by name", () => {
    expect(loadConfig(env({ BUYER_MAIL_DAILY_MAX: "1" })).BUYER_MAIL_DAILY_MAX).toBe(1);
    expect(loadConfig(env({ BUYER_MAIL_DAILY_MAX: "100000" })).BUYER_MAIL_DAILY_MAX).toBe(100_000);
    for (const value of ["0", "100001", "2.5", "many"]) {
      expect(
        whatItSays(() => loadConfig(env({ BUYER_MAIL_DAILY_MAX: value }))),
        value,
      ).toContain("these settings are not valid: BUYER_MAIL_DAILY_MAX");
    }
  });

  it("sends through SES with the three sending settings alone while the dealer channel is off, in production too", () => {
    expect(loadConfig(env(mail)).BUYER_MAIL).toBe("ses");
    expect(loadConfig(env({ ...production, ...mail })).BUYER_MAIL).toBe("ses");
    // With the owner's alerts on the same three settings, and with the dealer channel's five.
    expect(loadConfig(env({ ...mail, ...owner })).OWNER_ALERTS).toBe("ses");
    expect(loadConfig(env({ ...mail, ...dealer, ...RECEIVING })).DEALER_EMAIL).toBe("ses");
  });

  it("still refuses the receiving settings without DEALER_EMAIL=ses", () => {
    for (const [name, value] of Object.entries({
      ...RECEIVING,
      SES_CONFIGURATION_SET: "deals",
    })) {
      const said = whatItSays(() => loadConfig(env({ ...mail, [name]: value })));
      expect(said, name).toContain(
        `these SES_ settings are for dealer mail and need DEALER_EMAIL=ses: ${name}`,
      );
      expect(said).not.toContain(SENDING.SES_SECRET_ACCESS_KEY);
    }
  });

  it("leaves DEALER_EMAIL=ses needing all it needed with sign-in mail on", () => {
    expect(() => loadConfig(env({ ...mail, ...dealer }))).toThrow(
      new SettingsError(
        "Amazon SES needs all of its settings together. Missing: SES_INBOUND_BUCKET, SES_INBOUND_TOPIC_ARN",
      ),
    );
  });

  it("needs every sending setting and the from address with ses, naming those missing and no value", () => {
    for (const name of [...Object.keys(SENDING), "BUYER_MAIL_FROM"]) {
      const partial: Record<string, string> = { ...mail };
      delete partial[name];
      const said = whatItSays(() => loadConfig(env(partial)));
      expect(said, name).toContain(`BUYER_MAIL=ses needs these settings: ${name}`);
      expect(said).not.toContain(SENDING.SES_SECRET_ACCESS_KEY);
      expect(said).not.toContain("signin@mail.ambaron.ai");
    }
  });

  it("takes a plain single from address only, and never one on ambaron.com", () => {
    for (const value of [
      "Ambaron <signin@example.org>",
      "signin@example.org, other@example.org",
      "signin@localhost",
      `signin@example.org${String.fromCharCode(10)}Bcc: x@example.org`,
    ]) {
      const said = whatItSays(() => loadConfig(env({ ...mail, BUYER_MAIL_FROM: value })));
      expect(said, value).toContain("these settings are not valid: BUYER_MAIL_FROM");
      expect(said).not.toContain(value);
    }
    for (const from of ["signin@ambaron.com", "signin@mail.ambaron.com", "signin@AMBARON.COM"]) {
      expect(() => loadConfig(env({ ...mail, BUYER_MAIL_FROM: from })), from).toThrow(
        new SettingsError("BUYER_MAIL_FROM must not be on ambaron.com or a name under it"),
      );
    }
  });

  it("refuses a from address with mail off, and production without ses", () => {
    expect(() => loadConfig(env({ BUYER_MAIL_FROM: "signin@example.org" }))).toThrow(
      new SettingsError("BUYER_MAIL_FROM is given, but BUYER_MAIL is off"),
    );
    expect(loadConfig(env({ BUYER_MAIL: "stand-in" })).BUYER_MAIL).toBe("stand-in");
    // Free accounts are made on the website by the emailed code (docs/account.md, "Signing up").
    const {
      BUYER_MAIL_FROM: _from,
      SES_REGION: _region,
      SES_ACCESS_KEY_ID: _key,
      SES_SECRET_ACCESS_KEY: _secret,
      ...noMail
    } = production;
    for (const mode of ["stand-in", "off"]) {
      expect(() => loadConfig(env({ ...noMail, BUYER_MAIL: mode })), mode).toThrow(
        new SettingsError("production needs BUYER_MAIL to be ses"),
      );
    }
    expect(loadConfig(env(production)).BUYER_MAIL).toBe("ses");
    expect(whatItSays(() => loadConfig(env({ BUYER_MAIL: "smtp" })))).toContain(
      "these settings are not valid: BUYER_MAIL",
    );
  });
});

describe("the days the trace of a run is kept", () => {
  it("is 30 by default, named in .env.example, and taken from 1 to 3650", () => {
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    expect(loadConfig(env({})).TRACE_KEPT_DAYS).toBe(30);
    expect(SETTING_NAMES).toContain("TRACE_KEPT_DAYS");
    expect(example).toContain("# TRACE_KEPT_DAYS=30");
    expect(loadConfig(env({ TRACE_KEPT_DAYS: "1" })).TRACE_KEPT_DAYS).toBe(1);
    expect(loadConfig(env({ TRACE_KEPT_DAYS: "3650" })).TRACE_KEPT_DAYS).toBe(3650);
    for (const value of ["0", "3651", "-1", "1.5", "abc", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ TRACE_KEPT_DAYS: value })));
      expect(said, value).toContain("these settings are not valid: TRACE_KEPT_DAYS");
      expect(said).not.toContain(LOOKS_SECRET);
    }
  });
});

// Step 4: owner alerts.
describe("the settings of the alerts about saved vehicles (docs/owner-alerts.md)", () => {
  it("has its defaults, each named in .env.example", () => {
    const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    const config = loadConfig(env({}));
    expect(config.VEHICLE_RECALLS_EVERY_DAYS).toBe(7);
    expect(config.VEHICLE_RECALLS_FIRST).toBe("summary");
    expect(config.VEHICLE_RECALLS_TELL).toBe("all");
    expect(config.VEHICLE_RENEWAL_DAYS).toEqual([30, 7]);
    expect(config.VEHICLE_VALUE_EVERY_DAYS).toBe(30);
    expect(config.VEHICLE_ALERT_MAIL_TO_MEMBERS).toBe("off");
    for (const name of [
      "VEHICLE_RECALLS_EVERY_DAYS",
      "VEHICLE_RECALLS_FIRST",
      "VEHICLE_RECALLS_TELL",
      "VEHICLE_RECALL_LOOKUPS_PER_PASS",
      "VEHICLE_RENEWAL_DAYS",
      "VEHICLE_VALUE_EVERY_DAYS",
      "VEHICLE_VALUE_MIN_DOLLARS",
      "VEHICLE_VALUE_MIN_PERCENT",
      "VEHICLE_VALUE_RADIUS_MILES",
      "VEHICLE_VALUE_LOOKUPS_PER_PASS",
      "VEHICLE_ALERT_MAIL_TO_MEMBERS",
    ]) {
      expect(SETTING_NAMES, name).toContain(name);
      expect(example, name).toContain(`# ${name}=`);
    }
  });

  it("reads the renewal days farthest first, and refuses a list it cannot read", () => {
    expect(loadConfig(env({ VEHICLE_RENEWAL_DAYS: "7, 30, 0" })).VEHICLE_RENEWAL_DAYS).toEqual([
      30, 7, 0,
    ]);
    for (const value of ["", "30,30", "366", "1,2,3,4,5,6", "30;7", "-1", LOOKS_SECRET]) {
      const said = whatItSays(() => loadConfig(env({ VEHICLE_RENEWAL_DAYS: value })));
      expect(said, value).toContain("these settings are not valid: VEHICLE_RENEWAL_DAYS");
      expect(said).not.toContain(LOOKS_SECRET);
    }
  });

  it("refuses more lookups a pass than the day allows, and two minimums of 0", () => {
    expect(() =>
      loadConfig(env({ RECALLS_DAILY_MAX: "10", VEHICLE_RECALL_LOOKUPS_PER_PASS: "11" })),
    ).toThrow(
      new SettingsError("VEHICLE_RECALL_LOOKUPS_PER_PASS must not be above RECALLS_DAILY_MAX"),
    );
    // A day's cap of 0 asks NHTSA nothing, so any number a pass is let through.
    expect(loadConfig(env({ RECALLS_DAILY_MAX: "0" })).VEHICLE_RECALL_LOOKUPS_PER_PASS).toBe(25);
    expect(() =>
      loadConfig(env({ VEHICLE_VALUE_MIN_DOLLARS: "0", VEHICLE_VALUE_MIN_PERCENT: "0" })),
    ).toThrow(
      new SettingsError("VEHICLE_VALUE_MIN_DOLLARS and VEHICLE_VALUE_MIN_PERCENT cannot both be 0"),
    );
    expect(loadConfig(env({ VEHICLE_VALUE_MIN_DOLLARS: "0" })).VEHICLE_VALUE_MIN_DOLLARS).toBe(0);
  });
});
