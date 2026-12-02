// `npm run deletions` (docs/deletion.md, "The command"), run on an in-process database. It prints
// every unfinished deletion, oldest first, in fixed words and our own ids, and nothing of a buyer.
// Nothing here reaches the network.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DELETIONS_USAGE,
  deletionLines,
  deletionsEnvironmentLine,
  deletionsSettings,
  NO_DELETIONS,
  runDeletions,
} from "../scripts/deletions-lib.js";
import { SettingsError } from "../src/config.js";
import {
  bindProviderCustomer,
  deletionApp,
  deletionRows,
  payments,
  textedBuyer,
} from "./deletion-fixtures.js";
import { freshDatabase, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const ENVIRONMENT =
  "Reading the buyers' deletions in test: an in-process database on this machine.";

function command() {
  const lines: string[] = [];
  const errors: string[] = [];
  const run = (...argv: string[]) =>
    runDeletions(argv, {
      db: database.db,
      environment: ENVIRONMENT,
      out: (line) => lines.push(line),
      err: (line) => errors.push(line),
    });
  return { run, lines, errors };
}

describe("npm run deletions", () => {
  it("says which environment it reads first, and that none is unfinished when none is", async () => {
    const { run, lines, errors } = command();
    expect(await run()).toBe(0);
    expect(lines).toEqual([ENVIRONMENT, NO_DELETIONS]);
    expect(NO_DELETIONS).toBe("No deletion is unfinished.");
    expect(errors).toEqual([]);
  });

  it("prints every unfinished deletion oldest first, with its step, why it waits and whether the owner was told, and nothing of the buyer", async () => {
    const h = deletionApp(database);
    const [older, newer, finished] = [
      await textedBuyer(h),
      await textedBuyer(h),
      await textedBuyer(h),
    ];
    const cus = await bindProviderCustomer(h, older);
    await bindProviderCustomer(h, newer);
    payments(h).failing = true;
    await h.ambaron.deletions.deleteBuyer(older.customerId);
    h.clock.advanceMinutes(61);
    await h.ambaron.deletions.continueAll();
    await h.ambaron.deletions.deleteBuyer(newer.customerId);
    payments(h).failing = false;
    await h.ambaron.deletions.deleteBuyer(finished.customerId);
    const rows = await deletionRows(h);
    const idOf = (at: Date) => rows.find((row) => row.requestedAt.getTime() === at.getTime())?.id;
    const start = new Date(h.clock.now().getTime() - 61 * 60_000);

    const { run, lines } = command();
    expect(await run()).toBe(0);
    const stamp = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    expect(lines).toEqual([
      ENVIRONMENT,
      `${stamp(start)}  ${idOf(start)}  at the provider step`,
      "  Waits: provider_unreachable",
      `  Owner told: yes, ${stamp(h.clock.now())}`,
      `${stamp(h.clock.now())}  ${idOf(h.clock.now())}  at the provider step`,
      "  Waits: provider_unreachable",
      "  Owner told: not yet",
    ]);
    const said = lines.join("\n");
    for (const value of [older.phone, newer.phone, older.customerId, newer.customerId, cus]) {
      expect(said).not.toContain(value);
    }
  });

  it("says when a step has not had to wait", () => {
    expect(
      deletionLines({
        id: "3f6c2b1a-9d8e-4f7a-8b6c-5d4e3f2a1b0c",
        requestedAt: new Date("2026-12-01T09:00:00Z"),
        step: "last_text",
        waitingReason: null,
        stuckAt: null,
      }),
    ).toEqual([
      "2026-12-01 09:00 UTC  3f6c2b1a-9d8e-4f7a-8b6c-5d4e3f2a1b0c  at the last_text step",
      "  Waits: nothing yet",
      "  Owner told: not yet",
    ]);
  });

  it("takes no verb and no other option, and says how it is used", async () => {
    for (const argv of [["list"], ["--json"], ["--limit", "3"]]) {
      const { run, lines, errors } = command();
      expect(await run(...argv), argv.join(" ")).toBe(2);
      expect(errors).toEqual([DELETIONS_USAGE]);
      expect(lines).toEqual([]);
    }
    const { run } = command();
    expect(await run("--settings", "elsewhere.env")).toBe(0);
  });
});

describe("its own settings", () => {
  it("need only the database's address, and DATABASE_URL in production, named and never shown", () => {
    expect(
      deletionsEnvironmentLine(deletionsSettings({ AMBARON_ENV: "test" } as NodeJS.ProcessEnv)),
    ).toBe(ENVIRONMENT);
    const line = deletionsEnvironmentLine(
      deletionsSettings({
        AMBARON_ENV: "production",
        DATABASE_URL: "postgres://owner:secret-password@db.example/ambaron",
      } as NodeJS.ProcessEnv),
    );
    expect(line).toBe(
      "Reading the buyers' deletions in production: the database DATABASE_URL names.",
    );
    expect(line).not.toContain("secret-password");
    expect(() => deletionsSettings({ AMBARON_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(
      new SettingsError("production needs DATABASE_URL"),
    );
    expect(() => deletionsSettings({ AMBARON_ENV: "staging" } as NodeJS.ProcessEnv)).toThrow(
      new SettingsError("these settings are not valid: AMBARON_ENV"),
    );
  });

  it("is run through runEntryPoint, reads its settings file, never migrates, and is a script of the package", () => {
    const entry = readFileSync(new URL("../scripts/deletions.ts", import.meta.url), "utf8");
    expect(entry).toContain('await runEntryPoint("The deletions command"');
    expect(entry).toContain("loadEnvFile(");
    expect(entry).not.toMatch(/\.migrate\(/);
    expect(entry).not.toMatch(/console\.(log|error|warn)/);
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.deletions).toBe("tsx scripts/deletions.ts");
  });
});
