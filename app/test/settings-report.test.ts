// The settings report (src/settings-check.ts, run by src/settings-report.ts): names only, in
// the loader's order, look-alike names found, and the loader's own verdict.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTING_NAMES } from "../src/config.js";
import { settingsReport } from "../src/settings-check.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

/** A whole set the loader accepts for production. Every value but the environment's is made up. */
const PRODUCTION: Record<string, string> = {
  AMBARON_ENV: "production",
  BUYER_MAIL: "ses",
  SES_REGION: "us-east-1",
  SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
  SES_SECRET_ACCESS_KEY: "unused-secret",
  BUYER_MAIL_FROM: "signin@example.org",
  ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
  PUBLIC_BASE_URL: "https://zqx41host.example",
  DATABASE_URL: "postgres://owner:zqx44pw@zqx44db.example:5432/zqx44name",
  AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
  OPENAI_API_KEY: "sk-zqx42-made-up-key",
  LINQ_API_KEY: "linq-zqx43-made-up-key",
  LINQ_WEBHOOK_SECRET: `whsec_${Buffer.alloc(32, 9).toString("base64")}`,
  LINQ_FROM_NUMBER: "+13055550143",
  CLIENT_ADDRESS_HEADER: "true-client-ip",
  QUEUE: "inline",
  STOP_GRACE_SECONDS: "50",
};

/** Every piece of six characters of a value, so that no part of one can hide in the output. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let at = 0; at + 6 <= value.length; at += 1) {
    out.push(value.slice(at, at + 6));
  }
  return value.length < 6 ? [value] : out;
}

function expectNoValue(lines: string[], values: Record<string, string>) {
  const output = lines.join("\n");
  for (const [name, value] of Object.entries(values)) {
    if (name === "AMBARON_ENV") {
      // The one value the report names, on purpose: it is not a secret.
      continue;
    }
    for (const piece of pieces(value)) {
      expect(output, `a piece of ${name}'s value appears in the report`).not.toContain(piece);
    }
  }
}

/** The names the report lists under its heading for set settings. */
function listedAsSet(lines: string[]): string[] {
  const start = lines.findIndex((line) => line.startsWith("Settings that are set (names only"));
  if (start < 0) {
    return [];
  }
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("  ")) {
      break;
    }
    names.push(line.trim());
  }
  return names;
}

function listedAsUnknown(lines: string[]): string[] {
  const start = lines.findIndex((line) =>
    line.startsWith("Names that look like Ambaron's settings but are not ones it knows (check"),
  );
  if (start < 0) {
    return [];
  }
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("  ")) {
      break;
    }
    names.push(line.trim());
  }
  return names;
}

describe("the settings report", () => {
  it("names every setting that is set and shows no value, nor any part of one", () => {
    // A recognisable made-up secret in every setting there is. Most of them the loader refuses,
    // and its sentence names them: still never a value.
    const planted: Record<string, string> = {};
    SETTING_NAMES.forEach((name, index) => {
      planted[name] = `zqx${index}Vq-k9Wj-${index}pLm`;
    });
    planted.AMBARON_ENV = "production";
    const report = settingsReport(env(planted));
    expect(listedAsSet(report.lines)).toEqual([...SETTING_NAMES]);
    expect(report.exitCode).toBe(1);
    expect(report.lines.at(-1)).toMatch(/^The settings check failed: /);
    expectNoValue(report.lines, planted);
    expect(report.lines.join("\n")).not.toMatch(/zqx|k9Wj|pLm/);
  });

  it("names SUPPORT_EMAIL when it is set, and shows no part of the address", () => {
    const withSupport = { ...PRODUCTION, SUPPORT_EMAIL: "zqx77help@zqx78mail.example" };
    const report = settingsReport(env(withSupport));
    expect(report.exitCode).toBe(0);
    expect(listedAsSet(report.lines)).toContain("SUPPORT_EMAIL");
    expectNoValue(report.lines, withSupport);
    expect(report.lines.join("\n")).not.toMatch(/zqx77|zqx78|@/);
  });

  it("shows no value of a set the loader accepts either", () => {
    const report = settingsReport(env(PRODUCTION));
    expect(report.exitCode).toBe(0);
    expectNoValue(report.lines, PRODUCTION);
    // No length, no count of characters, nothing worked out from a value.
    expect(report.lines.join("\n")).not.toMatch(/\d/);
  });

  it("prints, in order, the environment, the set names, the look-alikes and the verdict", () => {
    expect(settingsReport(env(PRODUCTION)).lines).toEqual([
      "Environment: production, from AMBARON_ENV.",
      "Settings that are set (names only, never their values):",
      "  AMBARON_ENV",
      "  PUBLIC_BASE_URL",
      "  CLIENT_ADDRESS_HEADER",
      "  DATABASE_URL",
      "  AMBARON_VAULT_KEY",
      "  OPENAI_API_KEY",
      "  QUEUE",
      "  LINQ_API_KEY",
      "  LINQ_WEBHOOK_SECRET",
      "  LINQ_FROM_NUMBER",
      "  STOP_GRACE_SECONDS",
      "  SES_REGION",
      "  SES_ACCESS_KEY_ID",
      "  SES_SECRET_ACCESS_KEY",
      "  BUYER_MAIL",
      "  BUYER_MAIL_FROM",
      "  ALERT_MAIL_POSTAL_ADDRESS",
      "Names that look like Ambaron's settings but are not ones it knows: none.",
      "The settings check passed for production. Nothing was connected to.",
    ]);
  });

  it("lists the set names in the order the loader declares them, whatever order they came in", () => {
    const reversed = Object.fromEntries(Object.entries(PRODUCTION).reverse());
    const listed = listedAsSet(settingsReport(env(reversed)).lines);
    expect(listed).toEqual(SETTING_NAMES.filter((name) => name in PRODUCTION));
  });

  it("names the environment as the loader reads it, unset meaning development", () => {
    expect(settingsReport(env({})).lines).toEqual([
      "Environment: development, because AMBARON_ENV is not set.",
      "Settings that are set: none.",
      "Names that look like Ambaron's settings but are not ones it knows: none.",
      "The settings check passed for development. Nothing was connected to.",
    ]);
    expect(settingsReport(env({ AMBARON_ENV: "test" })).lines[0]).toBe(
      "Environment: test, from AMBARON_ENV.",
    );
    const odd = settingsReport(env({ AMBARON_ENV: "staging-zqx" }));
    expect(odd.lines[0]).toBe(
      "Environment: none, because AMBARON_ENV is not development, test or production.",
    );
    expect(odd.lines.at(-1)).toBe(
      "The settings check failed: these settings are not valid: AMBARON_ENV",
    );
    expect(odd.exitCode).toBe(1);
    expect(odd.lines.join("\n")).not.toContain("staging");
  });

  it("lists a name that looks like one of ours and is not, and no unrelated variable", () => {
    const report = settingsReport(
      env({
        ...PRODUCTION,
        LINQ_APIKEY: "zqx60-value",
        STOP_GRACE_SECOND: "zqx61-value",
        ambaron_vault: "zqx62-value",
        // The same name as a setting in other letters, which the host's loader does not read.
        Openai_Base_Url: "zqx63-value",
        // A machine's own, the host's own and the checks' own: none of them is ours.
        PATH: "zqx64-value",
        HOME: "zqx65-value",
        NODE_ENV: "production",
        NODE_VERSION: "26.13.1",
        RENDER_SERVICE_ID: "zqx66-value",
        GITHUB_TOKEN: "zqx67-value",
        TEST_DATABASE_URL: "zqx68-value",
        ADMIN_DATABASE_URL: "zqx69-value",
        PROCESSOR_ARCHITECTURE: "zqx70-value",
        PUBLIC: "zqx71-value",
        // Other programs' variables that share a first word with a setting of ours.
        PUBLIC_CUSTOMER_PRIVATEALIAS: "zqx72-value",
        CLIENT_ID: "zqx73-value",
        MODEL_NAME: "zqx74-value",
        PORT_RANGE: "zqx75-value",
        QUEUE_NAME: "zqx76-value",
        // The first word with no underscore after it, and a name with a character no setting has.
        LINQ: "zqx72-value",
        "LINQ_API-KEY": "zqx73-value",
      }),
    );
    expect(listedAsUnknown(report.lines)).toEqual([
      "LINQ_APIKEY",
      "Openai_Base_Url",
      "STOP_GRACE_SECOND",
      "ambaron_vault",
    ]);
    expect(report.lines.join("\n")).not.toContain("zqx");
    // Unknown names are the loader's to ignore: the verdict is still the loader's own.
    expect(report.exitCode).toBe(0);
  });

  it("accepts a complete production set", () => {
    const report = settingsReport(env(PRODUCTION));
    expect(report.exitCode).toBe(0);
    expect(report.lines.at(-1)).toBe(
      "The settings check passed for production. Nothing was connected to.",
    );
  });

  it("prints the loader's own sentence for an incomplete set, and ends with 1", () => {
    const { DATABASE_URL: _left, ...incomplete } = PRODUCTION;
    const report = settingsReport(env(incomplete));
    expect(report.exitCode).toBe(1);
    expect(report.lines.at(-1)).toBe(
      "The settings check failed: production needs these settings: DATABASE_URL",
    );
    expect(listedAsSet(report.lines)).not.toContain("DATABASE_URL");
  });

  it("prints the loader's sentence for a value it refuses, without the value", () => {
    const plain = "http://zqx80plain.example";
    const report = settingsReport(env({ ...PRODUCTION, PUBLIC_BASE_URL: plain }));
    expect(report.exitCode).toBe(1);
    expect(report.lines.at(-1)).toBe(
      "The settings check failed: production needs PUBLIC_BASE_URL to be an https address",
    );
    expectNoValue(report.lines, { PUBLIC_BASE_URL: plain });
  });

  it("refuses what would pass the loader's shapes and stop the server at its start: a vault key of the wrong size, a port no machine has", () => {
    // On the host the step before a deploy runs this same check, and the server starts only
    // after it: a setting refused there and not here is a deploy that never becomes healthy.
    const short = settingsReport(env({ ...PRODUCTION, AMBARON_VAULT_KEY: "zqx81short" }));
    expect(short.exitCode).toBe(1);
    expect(short.lines.at(-1)).toBe(
      "The settings check failed: AMBARON_VAULT_KEY must be 32 random bytes, written as base64",
    );
    expectNoValue(short.lines, { AMBARON_VAULT_KEY: "zqx81short" });
    const long = Buffer.alloc(48, 3).toString("base64");
    expect(settingsReport(env({ ...PRODUCTION, AMBARON_VAULT_KEY: long })).exitCode).toBe(1);

    const port = settingsReport(env({ ...PRODUCTION, PORT: "65536" }));
    expect(port.exitCode).toBe(1);
    expect(port.lines.at(-1)).toBe("The settings check failed: these settings are not valid: PORT");
    expect(settingsReport(env({ ...PRODUCTION, PORT: "65535" })).exitCode).toBe(0);
  });

  it("prints nothing twice, also when a name is there in two cases", () => {
    const report = settingsReport(
      env({ ...PRODUCTION, LINQ_APIKEY: "x", linq_api_key: "zqx90-value" }),
    );
    expect(new Set(report.lines).size).toBe(report.lines.length);
    const names = [...listedAsSet(report.lines), ...listedAsUnknown(report.lines)].map((name) =>
      name.toUpperCase(),
    );
    expect(new Set(names).size).toBe(names.length);
    expect(listedAsUnknown(report.lines)).toEqual(["LINQ_APIKEY"]);
  });
});

describe("the settings report's entry point", () => {
  it("prints the report's lines and sets the exit code from it, reading the settings file first", async () => {
    let read = false;
    vi.doMock("../src/config.js", async (original) => ({
      ...(await original<typeof import("../src/config.js")>()),
      // A developer's .env must not reach a test.
      loadEnvFile: () => {
        read = true;
        return "missing";
      },
    }));
    vi.stubEnv("AMBARON_ENV", "staging-zqx");
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = process.exitCode;
    try {
      await import("../src/settings-report.js");
      const expected = settingsReport(process.env);
      expect(read).toBe(true);
      expect(logs.mock.calls).toEqual(expected.lines.map((line) => [line]));
      expect(errors).not.toHaveBeenCalled();
      expect(expected.exitCode).toBe(1);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
    }
  });

  it("is imports and one runEntryPoint call, and its console is given only the report's lines (source text only)", () => {
    const text = readFileSync(new URL("../src/settings-report.ts", import.meta.url), "utf8");
    const top = text
      .split(/\r?\n/)
      .filter((line) => /^\S/.test(line) && !line.startsWith("//"))
      .filter((line) => !/^import .* from "[^"]+";$/.test(line));
    expect(top).toEqual(['await runEntryPoint("The settings report", async () => {', "});"]);
    expect(text.match(/console\.\w+\([^;]*\);/g)).toEqual(["console.log(line);"]);
    expect(text).not.toMatch(/\.(?:message|stack)\b|createDatabase|fetch\(/);
  });

  it("runs locally through tsx and is compiled to dist/settings-report.js by the build", () => {
    const root = new URL("../", import.meta.url);
    const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.settings).toBe("tsx src/settings-report.ts");
    const build = JSON.parse(readFileSync(new URL("tsconfig.build.json", root), "utf8")) as {
      compilerOptions: { rootDir: string; outDir: string };
      include: string[];
    };
    expect(build.compilerOptions).toMatchObject({ rootDir: "src", outDir: "dist" });
    expect(build.include).toContain("src");
  });
});
