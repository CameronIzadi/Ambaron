// The tables live in src/db/schema.ts and in one file for each later part of phase 1 in
// src/db/schema/. Three readers must see every one of those files: the database handle
// (src/db/client.ts), Drizzle Kit (drizzle.config.ts) and the migrations, which the rule on
// row security reads (test/architecture.test.ts). These hold the lists to each other.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import drizzleConfig from "../drizzle.config.js";
import { SCHEMA_MODULES, sharedNames } from "../src/db/client.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const folder = join(root, "src", "db", "schema");
const read = (...path: string[]) => readFileSync(join(root, ...path), "utf8");

describe("the files the tables are declared in", () => {
  const parts = readdirSync(folder)
    .filter((name) => name.endsWith(".ts"))
    .sort();

  it("are one for each later part of phase 1", () => {
    expect(parts).toEqual([
      "check.ts",
      "features.ts",
      "household.ts",
      "live.ts",
      "ownership.ts",
      "pass.ts",
      "reaching.ts",
      // Step 4: the repair job.
      "repair.ts",
      "shipping.ts",
      "shops.ts",
      "vehicles.ts",
    ]);
  });

  it("are all handed to the database handle", () => {
    const client = read("src", "db", "client.ts");
    expect(client).toContain('import * as core from "./schema.js";');
    for (const name of parts) {
      const part = name.replace(/\.ts$/, "");
      expect(client, name).toContain(`from "./schema/${part}.js";`);
      expect(client, name).toMatch(new RegExp(`\\.\\.\\.${part}\\b`));
    }
  });

  it("are all read by Drizzle Kit, so a table in any of them gets its migration", () => {
    expect(drizzleConfig.schema).toEqual(["./src/db/schema.ts", "./src/db/schema/*.ts"]);
  });

  it("never load each other in a ring: the main file imports none of them", () => {
    const main = read("src", "db", "schema.ts");
    const imports = [...main.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
    expect(imports.filter((path) => path?.startsWith("."))).toEqual([]);
  });

  it("never export the same name twice, as loaded, and the handle holds every file's exports", async () => {
    // The modules as they are loaded, not their text: the handle spreads them into one object,
    // where a second export of a name would silently replace the first.
    const loaded: Record<string, Record<string, unknown>> = {
      "schema.ts": await import(pathToFileURL(join(root, "src", "db", "schema.ts")).href),
    };
    for (const name of parts) {
      loaded[`schema/${name}`] = await import(pathToFileURL(join(folder, name)).href);
    }
    expect(sharedNames(loaded)).toEqual([]);
    // The handle was handed exactly these modules.
    expect(Object.keys(SCHEMA_MODULES).sort()).toEqual(Object.keys(loaded).sort());
    for (const [file, module] of Object.entries(loaded)) {
      expect(SCHEMA_MODULES[file], file).toBe(module);
    }
  });

  it("finds a name two files export, which the handle then refuses", () => {
    const quotes = { table: "a" };
    expect(
      sharedNames({
        "schema.ts": { customers: {} },
        "schema/pass.ts": { quotes, passes: {} },
        "schema/shipping.ts": { quotes: { table: "b" }, customers: {} },
      }),
    ).toEqual(["customers", "quotes"]);
    expect(sharedNames({ "schema.ts": { a: 1 }, "schema/pass.ts": { b: 2 } })).toEqual([]);
  });
});
