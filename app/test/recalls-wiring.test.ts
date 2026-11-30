// How src/app.ts wires the recalls provider and its desk from the settings (docs/recalls.md,
// "Settings"), and the boundaries around them in the code: only the desk calls a provider,
// only the wiring names one, and nothing in src/recalls/ reaches the database, a model or a
// buyer. Nothing here reaches the network.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAmbaron } from "../src/app.js";
import { type Config, loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { RecallDesk } from "../src/recalls/desk.js";
import { FakeRecalls } from "../src/recalls/fake.js";
import { NhtsaRecalls } from "../src/recalls/nhtsa.js";
import type { RecallProvider } from "../src/recalls/types.js";
import { freshDatabase } from "./helpers.js";

type Fetch = typeof globalThis.fetch;

const root = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }
    return path.endsWith(".ts") ? [path] : [];
  });
}

const files = sourceFiles(join(root, "src")).map((path) => ({
  name: relative(root, path).replaceAll("\\", "/"),
  text: readFileSync(path, "utf8"),
}));

describe("the recalls boundaries in the code", () => {
  it("are read from the source files, the recalls folder among them", () => {
    const names = files.map((file) => file.name);
    for (const name of [
      "src/recalls/types.ts",
      "src/recalls/desk.ts",
      "src/recalls/nhtsa.ts",
      "src/recalls/fake.ts",
      "src/app.ts",
    ]) {
      expect(names).toContain(name);
    }
  });

  it("let no file outside src/recalls/ but the wiring name a provider", () => {
    const provider = /NhtsaRecalls|FakeRecalls|recalls\/nhtsa|recalls\/fake/;
    const naming = files
      .filter((file) => !file.name.startsWith("src/recalls/") && provider.test(file.text))
      .map((file) => file.name);
    expect(naming).toEqual(["src/app.ts"]);
  });

  it("let only the desk call a provider", () => {
    const calling = files
      .filter((file) => /\.byVehicle\s*\(/.test(file.text))
      .map((file) => file.name);
    expect(calling).toEqual(["src/recalls/desk.ts"]);
  });

  it("keep the database, the models, the tools and every buyer out of src/recalls/", () => {
    for (const file of files.filter((candidate) => candidate.name.startsWith("src/recalls/"))) {
      const imports = [...file.text.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
      for (const from of imports) {
        // Only its own files and the plain helpers of src/core/.
        expect(
          from?.startsWith("./") || from === "../core/clean.js" || from === "../core/clock.js",
          `${file.name} imports ${from}`,
        ).toBe(true);
      }
      expect(file.text, file.name).not.toMatch(/systemRun|drizzle|customerId|customer_id/);
    }
  });
});

describe("the wiring of recalls", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  const settings = (extra: Record<string, string>): Config =>
    loadConfig({
      AMBARON_ENV: "test",
      PUBLIC_BASE_URL: "https://ambaron.test",
      ...extra,
    } as NodeJS.ProcessEnv);

  const providerOf = (desk: RecallDesk) =>
    (desk as unknown as { deps: { provider: RecallProvider | undefined } }).deps.provider;

  it("uses the stand-in outside production when RECALLS is unset, and hands the desk to the runs", async () => {
    const ambaron = createAmbaron(settings({}), { database });
    expect(ambaron.recalls).toBeInstanceOf(RecallDesk);
    expect(ambaron.fakeRecalls).toBeInstanceOf(FakeRecalls);
    expect(providerOf(ambaron.recalls)).toBe(ambaron.fakeRecalls);
    expect(
      (await ambaron.recalls.lookUp({ year: 2019, make: "Honda", model: "CR-V" })).outcome,
    ).toBe("listed");
    const runner = ambaron.runner as unknown as { deps: { recalls: unknown } };
    expect(runner.deps.recalls).toBe(ambaron.recalls);
  });

  it("uses NHTSA when it is named, at the address set, with the stand-in nowhere", async () => {
    const seen: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ Count: 0, Message: "x", results: [] }), { status: 200 });
    }) as Fetch;
    const ambaron = createAmbaron(
      settings({ RECALLS: "nhtsa", NHTSA_BASE_URL: "https://nhtsa.example.test" }),
      { database, fetch },
    );
    expect(ambaron.fakeRecalls).toBeUndefined();
    expect(providerOf(ambaron.recalls)).toBeInstanceOf(NhtsaRecalls);
    await ambaron.recalls.lookUp({ year: 2019, make: "Honda", model: "CR-V" });
    expect(seen).toEqual([
      "https://nhtsa.example.test/recalls/recallsByVehicle?make=Honda&model=CR-V&modelYear=2019",
    ]);
  });

  it("takes the daily cap from RECALLS_DAILY_MAX and its log line where a test says", async () => {
    const lines: string[] = [];
    const ambaron = createAmbaron(settings({ RECALLS_DAILY_MAX: "0" }), {
      database,
      recallsLog: (line) => lines.push(line),
    });
    expect(
      (await ambaron.recalls.lookUp({ year: 2019, make: "Honda", model: "CR-V" })).outcome,
    ).toBe("not_asked");
    expect(ambaron.fakeRecalls?.calls).toBe(0);
    expect(lines).toHaveLength(1);
  });

  it("takes a provider a test passes in place of the one RECALLS names", () => {
    const provider: RecallProvider = {
      name: "test",
      byVehicle: async () => ({ kind: "not_matched" }),
    };
    const ambaron = createAmbaron(settings({}), { database, recallProvider: provider });
    expect(ambaron.fakeRecalls).toBeUndefined();
    expect(providerOf(ambaron.recalls)).toBe(provider);
  });

  it("has no recalls in production unless NHTSA is named, and never the stand-in", () => {
    const production = { ...settings({}), AMBARON_ENV: "production" as const };
    const off = createAmbaron(production, { database, adapters: { messaging: {} as never } });
    expect(off.fakeRecalls).toBeUndefined();
    expect(off.recalls.connected).toBe(false);
    // Settings that got past loadConfig are refused again where the provider is wired.
    expect(() =>
      createAmbaron(
        { ...production, RECALLS: "stand-in" },
        { database, adapters: { messaging: {} as never } },
      ),
    ).toThrow("production needs RECALLS to be nhtsa or unset");
    const nhtsa = createAmbaron(
      { ...production, RECALLS: "nhtsa" },
      { database, adapters: { messaging: {} as never } },
    );
    expect(providerOf(nhtsa.recalls)).toBeInstanceOf(NhtsaRecalls);
  });
});
