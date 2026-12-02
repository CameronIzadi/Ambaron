// What a run of the tests on a real server leaves out (vitest.config.ts), and that every such run
// goes through that config: `npm run test:postgres` (tools/local-postgres/run.mjs) and the two
// server jobs of .github/workflows/checks.yml. The plain check leaves nothing out.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LEFT_OUT_ON_SERVER, leftOutLine, testFilesLeftOut } from "./left-out.js";

const APP = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(APP, path), "utf8");

/** The steps of one job of the workflow, as text, from its name's line to the next job's. */
function job(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(-1);
  const next = workflow.slice(start + 1).search(/\n {2}[a-z]+:\n/);
  return next < 0 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
}

describe("a run on a real server", () => {
  it("leaves out the eval's own tests, and nothing else, and says so in one line", () => {
    expect(Object.keys(LEFT_OUT_ON_SERVER)).toEqual(["test/eval.test.ts"]);
    expect(existsSync(join(APP, "test/eval.test.ts"))).toBe(true);
    expect(testFilesLeftOut({ TEST_DATABASE_URL: "postgres://x" })).toEqual(["test/eval.test.ts"]);
    expect(testFilesLeftOut({})).toEqual([]);
    expect(testFilesLeftOut({ TEST_DATABASE_URL: "" })).toEqual([]);
    expect(leftOutLine("test/eval.test.ts")).toBe(
      "Left out on a real server: test/eval.test.ts, because it makes its own in-process databases and never asks the server, and it still runs in npm run check.",
    );
  });

  it("is what vitest itself lists, with the line printed once, and the plain run lists the file", () => {
    const vitest = join(APP, "node_modules/vitest/vitest.mjs");
    const list = (env: Record<string, string>) =>
      spawnSync(process.execPath, [vitest, "list", "--filesOnly"], {
        cwd: APP,
        // A server that is not there: listing files opens no connection.
        env: { ...process.env, TEST_DATABASE_URL: "", ...env },
        encoding: "utf8",
        timeout: 120_000,
      });
    const onServer = list({ TEST_DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" });
    expect(onServer.status).toBe(0);
    expect(onServer.stdout).not.toMatch(/eval\.test\.ts$/m);
    expect(onServer.stdout.split(leftOutLine("test/eval.test.ts"))).toHaveLength(2);
    const plain = list({});
    expect(plain.status).toBe(0);
    expect(plain.stdout).toMatch(/eval\.test\.ts$/m);
    expect(plain.stdout).not.toContain("Left out on a real server");
  }, 240_000);

  it("is made by npm run test:postgres through the same config", () => {
    const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> })
      .scripts;
    expect(scripts["test:postgres"]).toBe("node tools/local-postgres/run.mjs");
    const runner = read("tools/local-postgres/run.mjs");
    expect(runner).toContain('["--no", "--", "vitest", "run"]');
    expect(runner).toContain("TEST_DATABASE_URL: url");
    expect(runner).not.toMatch(/--config|--exclude/);
    // And the config is the one that reads the list.
    const config = read("vitest.config.ts");
    expect(config).toContain('from "./test/left-out.js"');
    expect(config).toContain("exclude: [...configDefaults.exclude, ...leftOut]");
  });

  it("is made by both server jobs of the workflow through the same config, and not by the plain check", () => {
    const workflow = readFileSync(join(APP, "../.github/workflows/checks.yml"), "utf8");
    for (const name of ["postgres", "hosted"]) {
      const steps = job(workflow, name);
      expect(steps, name).toMatch(
        /run: npx --no -- vitest run --maxWorkers=4\n\s+env:\n\s+TEST_DATABASE_URL:/,
      );
      expect(steps, name).not.toMatch(/--config|--exclude|--dir|eval/);
    }
    const check = job(workflow, "check");
    expect(check).toContain("run: npm run check");
    expect(check).not.toContain("TEST_DATABASE_URL");
  });
});
