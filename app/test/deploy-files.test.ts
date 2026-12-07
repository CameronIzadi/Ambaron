// Holds the deploy files to the code: render.yaml (the host's Blueprint), app/.node-version and
// .github/workflows/checks.yml. Each is read as text. No YAML library is installed, and
// render.yaml is kept to one simple shape on purpose, so the reader below takes that shape and
// refuses anything else inside it by line number, rather than skip a line it does not know.
//
// When one of these fails after a change to render.yaml, the message says which line of the
// file disagrees with the app, and why the app needs it so.

import { existsSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAmbaron } from "../src/app.js";
import { loadConfig, SETTING_NAMES, SettingsError, serverStartFault } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { Vault } from "../src/secrets/vault.js";
import { settingsReport } from "../src/settings-check.js";
import { STOP_MARGIN_MS } from "../src/stop.js";
import { freshDatabase, harness } from "./helpers.js";

const repo = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repo), "utf8");

/** A scalar as written: its text with any quotes taken off, and whether it was quoted. */
interface Scalar {
  text: string;
  quoted: boolean;
  line: number;
}

interface EnvVar {
  key: string;
  line: number;
  value?: Scalar;
  /** True for `sync: false`: a value asked for when the Blueprint is created, not stored. */
  asked: boolean;
}

interface Blueprint {
  service: Map<string, Scalar>;
  envVars: EnvVar[];
}

class BlueprintShape extends Error {
  override name = "BlueprintShape";
}

function scalar(raw: string, line: number): Scalar {
  const text = raw.trim();
  if (text.length === 0) {
    throw new BlueprintShape(`render.yaml line ${line}: a value is missing`);
  }
  if (/(^|\s)#/.test(text) && !/^["']/.test(text)) {
    // A comment after a value is legal YAML, but this reader takes the shape plainer than that.
    // A value that is only a comment is no value at all to YAML.
    throw new BlueprintShape(`render.yaml line ${line}: put a comment on a line of its own`);
  }
  if (/^[[{&*!|>%@`]/.test(text)) {
    // A list, a map, an anchor, a tag or a block: YAML reads these as something other than text.
    throw new BlueprintShape(`render.yaml line ${line}: a value this reader cannot read as text`);
  }
  for (const quote of ['"', "'"]) {
    if (text.startsWith(quote)) {
      if (text.length < 2 || !text.endsWith(quote) || text.slice(1, -1).includes(quote)) {
        throw new BlueprintShape(
          `render.yaml line ${line}: a quoted value this reader cannot read`,
        );
      }
      return { text: text.slice(1, -1), quoted: true, line };
    }
  }
  return { text, quoted: false, line };
}

/**
 * Reads render.yaml as it is kept: a comment block, `services:`, one `- type: web` item whose
 * fields are `name: value` at four spaces, and `envVars:` holding `- key: NAME` items, each
 * followed by `value: ...` or `sync: false` at eight spaces. Throws on anything else.
 */
function readBlueprint(text: string): Blueprint {
  const service = new Map<string, Scalar>();
  const envVars: EnvVar[] = [];
  let where: "top" | "services" | "service" | "envVars" = "top";
  let current: EnvVar | undefined;
  const finish = () => {
    if (current && current.value === undefined && !current.asked) {
      throw new BlueprintShape(
        `render.yaml line ${current.line}: ${current.key} has neither a value nor sync: false`,
      );
    }
    current = undefined;
  };
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === "" || raw.trim().startsWith("#")) {
      return;
    }
    if (raw.includes("\t")) {
      throw new BlueprintShape(`render.yaml line ${line}: a tab, where YAML takes only spaces`);
    }
    let match: RegExpExecArray | null;
    if (where === "top") {
      if (raw !== "services:") {
        throw new BlueprintShape(`render.yaml line ${line}: only services: is read at the top`);
      }
      where = "services";
      return;
    }
    if (where === "services") {
      match = /^ {2}- type: (.+)$/.exec(raw);
      if (!match?.[1]) {
        throw new BlueprintShape(`render.yaml line ${line}: the service must begin "  - type:"`);
      }
      service.set("type", scalar(match[1], line));
      where = "service";
      return;
    }
    if (where === "envVars") {
      match = /^ {6}- key: (.*)$/.exec(raw);
      if (match) {
        finish();
        const key = scalar(match[1] ?? "", line);
        if (key.quoted || !/^[A-Z][A-Z0-9_]*$/.test(key.text)) {
          throw new BlueprintShape(`render.yaml line ${line}: a key must be a plain setting name`);
        }
        if (envVars.some((known) => known.key === key.text)) {
          throw new BlueprintShape(`render.yaml line ${line}: ${key.text} is given twice`);
        }
        current = { key: key.text, line, asked: false };
        envVars.push(current);
        return;
      }
      match = /^ {8}(value|sync): (.*)$/.exec(raw);
      if (match && current) {
        if (current.value !== undefined || current.asked) {
          throw new BlueprintShape(
            `render.yaml line ${line}: ${current.key} has more than one of value and sync`,
          );
        }
        const given = scalar(match[2] ?? "", line);
        if (match[1] === "sync") {
          if (given.quoted || given.text !== "false") {
            throw new BlueprintShape(`render.yaml line ${line}: sync is read only as sync: false`);
          }
          current.asked = true;
        } else {
          current.value = given;
        }
        return;
      }
      if (/^ {6}/.test(raw)) {
        throw new BlueprintShape(`render.yaml line ${line}: not understood inside envVars`);
      }
      // Indented less: envVars has ended, and the service's own rules below apply to the line.
      finish();
      where = "service";
    }
    if (/^\S/.test(raw)) {
      throw new BlueprintShape(`render.yaml line ${line}: only one services: block is read`);
    }
    if (/^ {2}- /.test(raw)) {
      throw new BlueprintShape(`render.yaml line ${line}: a second service, and one is read`);
    }
    if (raw === "    envVars:") {
      if (envVars.length > 0) {
        throw new BlueprintShape(`render.yaml line ${line}: envVars is given twice`);
      }
      where = "envVars";
      return;
    }
    match = /^ {4}([A-Za-z][A-Za-z0-9]*): (.+)$/.exec(raw);
    if (!match?.[1] || match[2] === undefined) {
      throw new BlueprintShape(`render.yaml line ${line}: not a "field: value" of the service`);
    }
    if (service.has(match[1])) {
      throw new BlueprintShape(`render.yaml line ${line}: ${match[1]} is given twice`);
    }
    service.set(match[1], scalar(match[2], line));
  });
  finish();
  if (where === "top" || service.size === 0) {
    throw new BlueprintShape("render.yaml: no service was found");
  }
  return { service, envVars };
}

const BLUEPRINT_TEXT = read("render.yaml");
const blueprint = readBlueprint(BLUEPRINT_TEXT);

function field(name: string): Scalar {
  const found = blueprint.service.get(name);
  if (!found) {
    throw new Error(`render.yaml has no ${name} for the service`);
  }
  return found;
}

/** The fixed values the Blueprint gives, by name. */
function fixedValues(): Record<string, string> {
  return Object.fromEntries(
    blueprint.envVars.flatMap((entry) => (entry.value ? [[entry.key, entry.value.text]] : [])),
  );
}

/**
 * A well-formed made-up value for each setting the Blueprint asks for. A key added to render.yaml
 * with sync: false needs one here, so that the test can tell whether production starts.
 */
const MADE_UP: Readonly<Record<string, string>> = {
  PUBLIC_BASE_URL: "https://ambaron.example",
  DATABASE_URL: "postgres://owner:made-up@db.example:5432/ambaron?sslmode=require",
  AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
  OPENAI_API_KEY: "sk-made-up-0123456789",
  LINQ_API_KEY: "linq-made-up-0123456789",
  LINQ_WEBHOOK_SECRET: `whsec_${Buffer.alloc(32, 9).toString("base64")}`,
  LINQ_FROM_NUMBER: "+13055550123",
  BUYER_MAIL_FROM: "signin@mail.ambaron.example",
  ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
  SES_REGION: "us-east-1",
  SES_ACCESS_KEY_ID: "AKIAMADEUPMADEUP0000",
  SES_SECRET_ACCESS_KEY: "made-up-secret-0123456789",
};

/** What the server's environment holds on the host: the Blueprint's, the asked-for, NODE_ENV. */
function hostEnvironment(leaveOut?: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = { ...fixedValues(), NODE_ENV: "production" };
  for (const entry of blueprint.envVars) {
    if (entry.asked && entry.key !== leaveOut) {
      const value = MADE_UP[entry.key];
      if (value === undefined) {
        throw new Error(
          `render.yaml asks for ${entry.key} (line ${entry.line}), and this test has no made-up value for it: add one to MADE_UP`,
        );
      }
      env[entry.key] = value;
    }
  }
  return env as NodeJS.ProcessEnv;
}

function refusalOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof SettingsError) {
      return error.message;
    }
    throw error;
  }
  return "";
}

describe("the Blueprint reader", () => {
  it("refuses a line it does not understand inside envVars, by its number", () => {
    const at = BLUEPRINT_TEXT.indexOf("      - key: QUEUE\n");
    expect(at, "render.yaml has a QUEUE entry to change for this test").toBeGreaterThan(0);
    const broken = `${BLUEPRINT_TEXT.slice(0, at)}      - key: QUEUE\n        valu: inline\n${BLUEPRINT_TEXT.slice(at + "      - key: QUEUE\n".length)}`;
    expect(() => readBlueprint(broken)).toThrow(/line \d+: not understood inside envVars/);
    expect(() => readBlueprint(`${BLUEPRINT_TEXT}      - key: EXTRA\n`)).toThrow(
      /EXTRA has neither a value nor sync: false/,
    );
    expect(() => readBlueprint(`${BLUEPRINT_TEXT}databases:\n  - name: x\n`)).toThrow(
      /only one services: block is read/,
    );
    expect(() => readBlueprint(`${BLUEPRINT_TEXT}  - type: worker\n`)).toThrow(/a second service/);
  });

  it("finds the one web service and its settings", () => {
    expect(field("type").text).toBe("web");
    expect(blueprint.envVars.length).toBeGreaterThan(0);
  });
});

describe("render.yaml against the app", () => {
  it("names only settings the loader knows, besides the host's own NODE_VERSION", () => {
    const unknown = blueprint.envVars
      .filter((entry) => entry.key !== "NODE_VERSION" && !SETTING_NAMES.includes(entry.key))
      .map((entry) => `${entry.key} (line ${entry.line})`);
    expect(unknown, "render.yaml names settings that src/config.ts does not have").toEqual([]);
  });

  it("quotes every value YAML would otherwise read as a boolean, a number or nothing", () => {
    const loose = blueprint.envVars
      .filter(
        (entry) =>
          entry.value &&
          !entry.value.quoted &&
          /^(?:y|n|yes|no|true|false|on|off|null|~|[-+]?(?:\d[\d_]*)?\.?\d+(?:e[-+]?\d+)?)$/i.test(
            entry.value.text,
          ),
      )
      .map((entry) => `${entry.key} (line ${entry.line})`);
    expect(loose, "these values must be in quotes, or the host may read them as YAML").toEqual([]);
  });

  it("can start in production as written, with well-formed values for what it asks for", () => {
    const config = loadConfig(hostEnvironment());
    expect(config.AMBARON_ENV).toBe("production");
  });

  it("asks for exactly the twelve secrets and addresses, and stores none of them in the file", () => {
    // A secret given a value here would be in the repository, and the test below, which
    // leaves each asked-for setting out in turn, would stop looking at it.
    const asked = blueprint.envVars.filter((entry) => entry.asked).map((entry) => entry.key);
    expect(asked.sort()).toEqual(
      [
        "ALERT_MAIL_POSTAL_ADDRESS",
        "AMBARON_VAULT_KEY",
        "BUYER_MAIL_FROM",
        "DATABASE_URL",
        "LINQ_API_KEY",
        "LINQ_FROM_NUMBER",
        "LINQ_WEBHOOK_SECRET",
        "OPENAI_API_KEY",
        "PUBLIC_BASE_URL",
        "SES_ACCESS_KEY_ID",
        "SES_REGION",
        "SES_SECRET_ACCESS_KEY",
      ].sort(),
    );
    const fixed = blueprint.envVars.filter((entry) => !entry.asked).map((entry) => entry.key);
    for (const key of fixed) {
      expect(key, `${key} has a value in render.yaml, so it must not be a secret`).not.toMatch(
        /KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL/,
      );
    }
  });

  it("asks for nothing the loader can do without: with any one left out, production refuses, naming it", () => {
    const asked = blueprint.envVars.filter((entry) => entry.asked);
    expect(asked.length).toBeGreaterThan(0);
    for (const entry of asked) {
      const said = refusalOf(() => loadConfig(hostEnvironment(entry.key)));
      expect(said, `with ${entry.key} left out, loadConfig should refuse and name it`).toContain(
        entry.key,
      );
    }
  });

  it("builds the app from those settings, and the app refuses production with no texting at all", async () => {
    // The three LINQ_ settings are refused one at a time by the loader (above). All three left
    // out together the loader takes, and the app itself refuses: the texting stand-in sends
    // nothing, so a server without Linq would answer nobody.
    const database = await freshDatabase();
    try {
      const env = hostEnvironment();
      const app = createAmbaron(loadConfig(env), { database, vault: Vault.ephemeral() });
      expect(app.http).toBeDefined();
      const withoutLinq = Object.fromEntries(
        Object.entries(env).filter(([name]) => !name.startsWith("LINQ_")),
      ) as NodeJS.ProcessEnv;
      expect(loadConfig(withoutLinq).AMBARON_ENV).toBe("production");
      expect(() =>
        createAmbaron(loadConfig(withoutLinq), { database, vault: Vault.ephemeral() }),
      ).toThrow(
        new SettingsError("production needs a real texting provider, and none is connected"),
      );
      // The step before a deploy and the settings report say the same, so that such a deploy
      // stops there and not with a server that never becomes healthy.
      expect(serverStartFault(loadConfig(withoutLinq))).toBe(
        "production needs a real texting provider, and none is connected",
      );
      expect(serverStartFault(loadConfig(env))).toBeUndefined();
      const report = settingsReport(withoutLinq);
      expect(report.exitCode).toBe(1);
      expect(report.lines.at(-1)).toBe(
        "The settings check failed: production needs a real texting provider, and none is connected",
      );
      expect(settingsReport(env).exitCode).toBe(0);
    } finally {
      await database.close();
    }
  });

  it("says production, the queue in the process and sign-up required, and leaves NODE_ENV to the host", () => {
    const fixed = fixedValues();
    expect(fixed.AMBARON_ENV, "AMBARON_ENV in render.yaml").toBe("production");
    expect(fixed.QUEUE, "QUEUE in render.yaml: Inngest is not used at launch").toBe("inline");
    expect(fixed.SIGNUP_REQUIRED, "SIGNUP_REQUIRED in render.yaml").toBe("on");
    // Free accounts are made on the website by the emailed code (docs/account.md, "Signing up").
    expect(fixed.BUYER_MAIL, "BUYER_MAIL in render.yaml").toBe("ses");
    // No limit on sign-ups unless one is set on purpose (docs/signup-cap.md): the host's file
    // sets none, and the loader takes production without it.
    expect(
      blueprint.envVars.some((entry) => entry.key === "SIGNUP_CAP"),
      "SIGNUP_CAP must not be set in render.yaml",
    ).toBe(false);
    expect(loadConfig(hostEnvironment()).SIGNUP_CAP).toBeUndefined();
    // The host sets it when the server runs. Nothing here needs it: the build command asks for
    // the development tools by name, whatever NODE_ENV says.
    expect(
      blueprint.envVars.some((entry) => entry.key === "NODE_ENV"),
      "NODE_ENV must not be set in render.yaml",
    ).toBe(false);
  });

  it("lets the server's stop finish before the host kills it, inside the host's limit", () => {
    const grace = loadConfig(hostEnvironment()).STOP_GRACE_SECONDS;
    const needed = grace + Math.ceil(STOP_MARGIN_MS / 1000);
    const delay = field("maxShutdownDelaySeconds");
    expect(delay.text, "maxShutdownDelaySeconds must be a whole number of seconds").toMatch(
      /^\d+$/,
    );
    expect(
      Number(delay.text),
      `maxShutdownDelaySeconds must be at least STOP_GRACE_SECONDS (${grace}) plus the stop's margin, ${needed} in all`,
    ).toBeGreaterThanOrEqual(needed);
    expect(Number(delay.text), "Render allows at most 300 seconds").toBeLessThanOrEqual(300);
  });

  describe("the health check path", () => {
    let database: Database;
    beforeAll(async () => {
      database = await freshDatabase();
    });
    afterAll(async () => {
      await database.close();
    });

    it("is /health, the one path that asks the database, and the app answers it with 200", async () => {
      // Not any path that answers 200: the home page does too, and it says nothing about
      // whether the server can reach its database.
      const path = field("healthCheckPath").text;
      expect(path, "healthCheckPath must be the health check itself").toBe("/health");
      const response = await harness(database).ambaron.http.request(path);
      expect(response.status, `GET ${path} should answer 200`).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    });
  });

  it("starts and migrates with node itself, from files the build compiles", () => {
    const build = JSON.parse(read("app/tsconfig.build.json")) as {
      compilerOptions: { rootDir: string; outDir: string };
      include: string[];
    };
    expect(field("rootDir").text, "rootDir: every command runs in the app's folder").toBe("app");
    const commands = {
      startCommand: "node dist/server.js",
      preDeployCommand: "node dist/db/migrate.js",
    };
    for (const [name, expected] of Object.entries(commands)) {
      const command = field(name).text;
      // npm or npx between the host and the server would keep the stop signal from it, and tsx
      // is a development tool that the build removes.
      expect(command, `${name} must not go through npm, npx or tsx`).not.toMatch(
        /\b(?:npm|npx|tsx)\b/,
      );
      expect(command, name).toBe(expected);
      const compiled = command.replace(/^node /, "");
      const outDir = `${build.compilerOptions.outDir}/`;
      expect(compiled.startsWith(outDir), `${name} runs a file from ${outDir}`).toBe(true);
      const source = `${build.compilerOptions.rootDir}/${compiled.slice(outDir.length).replace(/\.js$/, ".ts")}`;
      expect(existsSync(new URL(`app/${source}`, repo)), `${source} exists`).toBe(true);
      expect(
        build.include.some((folder) => source === folder || source.startsWith(`${folder}/`)),
        `${source} is inside what tsconfig.build.json compiles`,
      ).toBe(true);
    }
  });

  it("installs the development tools before the build and removes them after", () => {
    const steps = field("buildCommand")
      .text.split("&&")
      .map((step) => step.trim().replace(/\s+/g, " "));
    const install = steps.findIndex((step) => /^npm ci\b.*--include=dev\b/.test(step));
    const build = steps.indexOf("npm run build");
    const prune = steps.findIndex((step) => /^npm prune\b.*--omit=dev\b/.test(step));
    expect(install, "buildCommand installs with npm ci --include=dev").toBeGreaterThanOrEqual(0);
    expect(build, "buildCommand runs npm run build after installing").toBeGreaterThan(install);
    expect(prune, "buildCommand removes the development tools after building").toBeGreaterThan(
      build,
    );
  });

  it("starts deploys by hand, by commit or once checks pass, and says off in quotes", () => {
    const trigger = field("autoDeployTrigger");
    if (trigger.text === "off") {
      // Bare, YAML reads it as the boolean false, which is not one of Render's words.
      expect(trigger.quoted, 'autoDeployTrigger must be written "off", in quotes').toBe(true);
    } else {
      expect(["commit", "checksPass"], "autoDeployTrigger").toContain(trigger.text);
    }
  });
});

/** Numbers of a version such as 26.13.1 or 20.19, missing parts as 0. */
function versionParts(text: string): [number, number, number] {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new Error(`not a version this test reads: ${text}`);
  }
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function atLeast(version: [number, number, number], least: [number, number, number]): boolean {
  for (let at = 0; at < 3; at += 1) {
    const [have, need] = [version[at] ?? 0, least[at] ?? 0];
    if (have !== need) {
      return have > need;
    }
  }
  return true;
}

const WORKFLOW = read(".github/workflows/checks.yml");
const WORKFLOW_LINES = WORKFLOW.split(/\r?\n/);
/** The workflow's lines that are not comments, with their line numbers. */
const workflowCode = WORKFLOW_LINES.map((text, index) => ({ text, line: index + 1 })).filter(
  ({ text }) => !text.trim().startsWith("#"),
);
const indent = (text: string) => text.length - text.trimStart().length;

/** The lines of a top-level block of the workflow, such as `on:` or `jobs:`, without its own. */
function topBlock(name: string): { text: string; line: number }[] {
  const start = workflowCode.findIndex(({ text }) => text === `${name}:`);
  if (start < 0) {
    return [];
  }
  const out: { text: string; line: number }[] = [];
  for (const entry of workflowCode.slice(start + 1)) {
    if (entry.text.trim() !== "" && indent(entry.text) === 0) {
      break;
    }
    out.push(entry);
  }
  return out;
}

describe("the Node version", () => {
  const nodeVersion = read("app/.node-version");
  const pinned = nodeVersion.trim();

  it("is one exact version in app/.node-version, which package.json's engines allows", () => {
    expect(nodeVersion, "app/.node-version holds one version and a line end").toMatch(
      /^\d+\.\d+\.\d+\r?\n?$/,
    );
    const engines = (JSON.parse(read("app/package.json")) as { engines: { node: string } }).engines
      .node;
    const least = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(engines);
    expect(least, `engines.node is read only as ">=X.Y.Z", and it is "${engines}"`).not.toBeNull();
    expect(
      atLeast(versionParts(pinned), versionParts(least?.[1] ?? "")),
      `app/.node-version (${pinned}) must satisfy engines.node (${engines})`,
    ).toBe(true);
  });

  it("is the version render.yaml gives the host", () => {
    expect(fixedValues().NODE_VERSION, "NODE_VERSION in render.yaml").toBe(pinned);
  });

  it("is what every job of the workflow that sets Node up reads", () => {
    const setups = workflowCode.filter(({ text }) => /uses:\s*actions\/setup-node@/.test(text));
    expect(setups.length, "the workflow sets Node up").toBeGreaterThan(0);
    for (const setup of setups) {
      // The step's own lines: those after it indented further than its dash.
      const dash = setup.text.indexOf("-") >= 0 ? setup.text.indexOf("-") : indent(setup.text);
      const at = WORKFLOW_LINES.indexOf(setup.text, setup.line - 1);
      const own: string[] = [];
      for (const text of WORKFLOW_LINES.slice(at + 1)) {
        if (text.trim() !== "" && indent(text) <= dash) {
          break;
        }
        own.push(text.trim());
      }
      expect(
        own,
        `the setup-node step on line ${setup.line} must read node-version-file: app/.node-version`,
      ).toContain("node-version-file: app/.node-version");
      expect(
        own.some((text) => /^node-version:/.test(text)),
        `the setup-node step on line ${setup.line} must not name a version of its own`,
      ).toBe(false);
    }
  });
});

describe("the workflow", () => {
  it("runs once a day and by hand, and never on a pull request or a push", () => {
    const on = topBlock("on");
    const triggers = on
      .filter(({ text }) => indent(text) === 2 && text.trim() !== "")
      .map(({ text }) => text.trim().replace(/:.*$/, ""));
    expect(triggers.sort(), "the workflow's triggers").toEqual(["schedule", "workflow_dispatch"]);
    expect(
      WORKFLOW_LINES.some((text) => !text.trim().startsWith("#") && /pull_request/.test(text)),
      "the workflow must not run on pull_request: a merge waits for nothing",
    ).toBe(false);
    // Not on a push either: a run is about half an hour of the account's minutes, and on every
    // merge the month's allowance was gone in a week.
    expect(on.some(({ text }) => /^\s+(push|branches|paths|tags)/.test(text))).toBe(false);
    // One schedule, once a day: minute and hour fixed, every day of every month.
    const crons = on.filter(({ text }) => /^\s+- cron:/.test(text));
    expect(crons).toHaveLength(1);
    expect(crons[0]?.text.trim()).toMatch(/^- cron: "\d{1,2} \d{1,2} \* \* \*"$/);
  });

  it("runs no bare npx: every npx refuses to fetch a package", () => {
    const bare = workflowCode
      .filter(({ text }) => /\bnpx\b/.test(text))
      .filter(({ text }) => [...text.matchAll(/\bnpx\b(?! --no -- )/g)].length > 0)
      .map(({ line }) => line);
    expect(bare, "lines with an npx not followed by --no --").toEqual([]);
  });

  it("grants no more than contents: read", () => {
    const blocks = workflowCode.filter(({ text }) => /^\s*permissions:/.test(text));
    expect(
      blocks.some(({ text }) => text === "permissions:"),
      "the workflow sets its permissions at the top",
    ).toBe(true);
    for (const block of blocks) {
      expect(block.text, `permissions on line ${block.line}`).toMatch(/^\s*permissions:\s*$/);
      const depth = indent(block.text);
      const at = workflowCode.indexOf(block);
      const entries: string[] = [];
      for (const { text } of workflowCode.slice(at + 1)) {
        if (text.trim() !== "" && indent(text) <= depth) {
          break;
        }
        if (text.trim() !== "") {
          entries.push(text.trim());
        }
      }
      expect(entries, `permissions on line ${block.line}`).toEqual(["contents: read"]);
    }
  });

  it("gives the secret TEST_DATABASE_URL to the one step that runs the tests, and to nothing that installs", () => {
    const uses = workflowCode.filter(({ text }) => /\bsecrets\b/.test(text));
    // GitHub's own placeholders, put together so that the linter does not take them for ours.
    const whetherItExists = ["HAS_TEST_DATABASE: ", "$", "{{ secrets.TEST_DATABASE_URL != '' }}"];
    const theAddress = ["TEST_DATABASE_URL: ", "$", "{{ secrets.TEST_DATABASE_URL }}"];
    expect(
      uses.map(({ text }) => text.trim()),
      "the only uses of a secret in the workflow",
    ).toEqual([whetherItExists.join(""), theAddress.join("")]);
    // The address is in the env: of a step, six or more spaces in, and that step runs vitest.
    const address = uses[1];
    expect(
      indent(address?.text ?? ""),
      "the address is given to a step, not to a job",
    ).toBeGreaterThan(8);
    const before = workflowCode.slice(
      0,
      workflowCode.indexOf(address as (typeof workflowCode)[number]),
    );
    const step = before.reverse().find(({ text }) => /^ {6}- /.test(text));
    const stepRuns = workflowCode
      .slice(workflowCode.indexOf(step as (typeof workflowCode)[number]))
      .find(({ text }) => /^\s+run:/.test(text));
    expect(stepRuns?.text.trim(), "the step that is given the address").toBe(
      "run: npx --no -- vitest run --maxWorkers=4",
    );
    for (const { text } of workflowCode) {
      if (/^\s+(?:if|run):/.test(text)) {
        expect(text, "no if: or run: line reads a secret").not.toMatch(/\bsecrets\b/);
      }
    }
    const use = uses[0];
    if (!use) {
      return;
    }
    // Its parent: the nearest line above it that is indented less. It must be a job's env:,
    // four spaces in, under a job two spaces in under jobs:.
    const at = workflowCode.indexOf(use);
    const parent = workflowCode
      .slice(0, at)
      .reverse()
      .find(({ text }) => text.trim() !== "" && indent(text) < indent(use.text));
    expect(parent?.text, "the secret is read in a job-level env:").toBe("    env:");
    const job = workflowCode
      .slice(0, workflowCode.indexOf(parent as (typeof workflowCode)[number]))
      .reverse()
      .find(({ text }) => text.trim() !== "" && indent(text) < 4);
    expect(job?.text, "the env: holding the secret belongs to a job").toMatch(/^ {2}[\w-]+:$/);
    const jobsLine = workflowCode.findIndex(({ text }) => text === "jobs:");
    expect(jobsLine).toBeGreaterThanOrEqual(0);
    expect(workflowCode.indexOf(job as (typeof workflowCode)[number])).toBeGreaterThan(jobsLine);
  });
});
