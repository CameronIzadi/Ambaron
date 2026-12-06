// The check eval's guards on spending and its runs (scripts/eval-check.ts). A real run is played
// against a fetch of the test's own, through the eval's meter: nothing here reaches the network.

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { type CheckEvalDeps, ENDPOINT, runCheckEval } from "../scripts/eval-check.js";
import type { RepairReading } from "../src/check/types.js";

let escaped: MockInstance<typeof fetch>;
beforeEach(() => {
  escaped = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("a request went out by the runtime's own fetch");
  });
});
afterEach(() => {
  expect(escaped).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

const KEY = "sk-test-CHECKEVALKEY0123456789";
const TINY = join(process.cwd(), "test", "check-eval-tiny-case.json");

/** A cases folder holding the tiny case, with its picture when asked, and a reports folder. */
function setUp(withPicture: boolean) {
  const root = mkdtempSync(join(tmpdir(), "check-eval-run-"));
  const cases = join(root, "cases");
  mkdirSync(join(cases, "tiny-repair"), { recursive: true });
  copyFileSync(TINY, join(cases, "tiny-repair", "case.json"));
  if (withPicture) {
    writeFileSync(join(cases, "tiny-repair", "page-1.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  }
  return { cases, reports: join(root, "reports") };
}

function depsFor(
  folders: { cases: string; reports: string },
  extra: Partial<CheckEvalDeps> = {},
): CheckEvalDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    env: {},
    log: (line) => lines.push(line),
    appRoot: process.cwd(),
    casesDir: folders.cases,
    reportsDir: folders.reports,
    envFile: null,
    lines,
    ...extra,
  };
}

/** The model's answer for the tiny case: its key, as the reader's answer shape holds it. */
function answerText(): string {
  const key = JSON.parse(readFileSync(TINY, "utf8")).expected.reading as RepairReading;
  const {
    documentType,
    pagesReceived: _,
    legibility,
    wholeDocument,
    textAddressedToReader,
    ...lines
  } = key;
  return JSON.stringify({
    documentType,
    legibility,
    wholeDocument,
    textAddressedToReader,
    carQuote: null,
    repair: lines,
  });
}

/** A stand-in for the API that answers every read with the tiny case's own key. */
function stubApi() {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(init.body as string) });
    return new Response(
      JSON.stringify({
        status: "completed",
        error: null,
        incomplete_details: null,
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: answerText() }],
          },
        ],
        usage: {
          input_tokens: 4_000,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 2_000,
        },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { fn, requests };
}

describe("the guards on spending", () => {
  it("refuses a real run without the go-ahead, a budget, a cap on calls, or a key", async () => {
    const folders = setUp(true);
    const api = stubApi();
    const cases: [string[], NodeJS.ProcessEnv, RegExp][] = [
      [["--budget", "1", "--max-calls", "5"], { OPENAI_API_KEY: KEY }, /EVAL_ALLOW_SPEND=yes/],
      [["--max-calls", "5"], { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY }, /needs --budget/],
      [["--budget", "1"], { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY }, /needs --max-calls/],
      [["--budget", "1", "--max-calls", "5"], { EVAL_ALLOW_SPEND: "yes" }, /OPENAI_API_KEY/],
      [
        ["--budget", "11", "--max-calls", "5"],
        { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY },
        /at most 10/,
      ],
      [
        ["--budget", "1", "--max-calls", "0"],
        { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY },
        /max-calls/,
      ],
      [["--cases", ""], {}, /no value/],
      [["--dry-run", "--repeat", "11"], {}, /--repeat/],
      [["--dry-run", "--detail", "low"], {}, /--detail/],
      [["--dry-run", "--whatever"], {}, /not understood/],
    ];
    for (const [argv, env, message] of cases) {
      const deps = depsFor(folders, { env, fetch: api.fn });
      const outcome = await runCheckEval(argv, deps);
      expect(outcome.exitCode, argv.join(" ")).toBe(2);
      expect(deps.lines.join("\n")).toMatch(message);
      expect(deps.lines.join("\n")).not.toContain(KEY);
    }
    expect(api.requests).toHaveLength(0);
  });

  it("refuses a real run while any picture is missing, and names it", async () => {
    const api = stubApi();
    const deps = depsFor(setUp(false), {
      env: { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY },
      fetch: api.fn,
    });
    const outcome = await runCheckEval(["--budget", "1", "--max-calls", "5"], deps);
    expect(outcome.exitCode).toBe(2);
    expect(deps.lines.join("\n")).toContain("tiny-repair/page-1.jpg");
    expect(api.requests).toHaveLength(0);
  });
});

describe("a dry run", () => {
  it("names the missing pictures, reads with the scripted reader and writes its report", async () => {
    const deps = depsFor(setUp(false));
    const outcome = await runCheckEval(["--dry-run", "--repeat", "2"], deps);
    expect(outcome.exitCode).toBe(0);
    const text = deps.lines.join("\n");
    expect(text).toContain("tiny-repair/page-1.jpg");
    expect(text).toContain("Nothing was spent");
    expect(text).toContain("INVENTED: 0");
    expect(outcome.runs).toHaveLength(2);
    expect(outcome.runs?.every((run) => run.ok && run.tally?.wrong === 0)).toBe(true);
    const report = JSON.parse(readFileSync(outcome.reportPath as string, "utf8"));
    expect(report.dryRun).toBe(true);
    expect(report.missingFiles).toEqual(["tiny-repair/page-1.jpg"]);
    expect(report.summary).toMatchObject({ reads: 2, failed: 0, fields: { invented: 0 } });
    expect(report.fields.total).toEqual({ right: 2, wrong: 0, wrongly_unreadable: 0, invented: 0 });
  });

  it("refuses an empty cases folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "check-eval-empty-"));
    const deps = depsFor({ cases: root, reports: join(root, "reports") });
    expect((await runCheckEval(["--dry-run"], deps)).exitCode).toBe(2);
    expect(deps.lines.join("\n")).toMatch(/no cases/);
  });
});

describe("a real run, against a stand-in API", () => {
  it("sends every read through the meter to the one address and grades it", async () => {
    const api = stubApi();
    const deps = depsFor(setUp(true), {
      env: { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY },
      fetch: api.fn,
    });
    const outcome = await runCheckEval(
      ["--budget", "1", "--max-calls", "5", "--repeat", "2", "--effort", "low"],
      deps,
    );
    expect(outcome.exitCode).toBe(0);
    expect(api.requests).toHaveLength(2);
    for (const request of api.requests) {
      expect(request.url).toBe(ENDPOINT);
      expect(request.body).toMatchObject({
        model: "gpt-6.1-terra",
        store: false,
        reasoning: { effort: "low" },
      });
      expect(request.body).not.toHaveProperty("tools");
    }
    expect(outcome.runs?.map((run) => run.tally?.invented)).toEqual([0, 0]);
    expect(outcome.runs?.map((run) => run.costMicros)).toEqual([14_000, 14_000]);
    // The meter's own count, at Terra's prices: 4,000 in and 2,000 out.
    expect(outcome.spentDollars).toBeCloseTo(0.028, 6);
    expect(deps.lines.join("\n")).not.toContain(KEY);
  });

  it("stops at the cap on calls, with what it had", async () => {
    const api = stubApi();
    const deps = depsFor(setUp(true), {
      env: { EVAL_ALLOW_SPEND: "yes", OPENAI_API_KEY: KEY },
      fetch: api.fn,
    });
    const outcome = await runCheckEval(
      ["--budget", "1", "--max-calls", "2", "--repeat", "4", "--concurrency", "1"],
      deps,
    );
    expect(outcome.exitCode).toBe(3);
    expect(api.requests).toHaveLength(2);
    expect(outcome.stopped).toMatch(/cap of 2 model calls/);
    expect(outcome.runs?.map((run) => run.ok)).toEqual([true, true, false]);
    const report = JSON.parse(readFileSync(outcome.reportPath as string, "utf8"));
    expect(report.stopped).toMatch(/cap of 2/);
  });
});
